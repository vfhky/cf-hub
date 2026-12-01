/**
 * Token 加解密（spec §6、§7.2；plan Task 4）。
 *
 * 核心不变量：AAD 绑定账号行 ID —— A 行密文粘到 B 行必须解密失败并抛
 * `DecryptError`（阻断"换行复用密文"篡改）。明文只在加解密调用期间存在，
 * 不落盘、不进日志、不进错误链。
 *
 * 测试跑在真实 workerd 里（WebCrypto 原生可用）。
 */
import { describe, it, expect } from 'vitest'
import { importKey, encryptToken, decryptToken, DecryptError } from '../../src/crypto/token'

describe('token: AES-256-GCM + AAD', () => {
  it('AAD 绑定账号行 ID：A 的密文粘到 B 行解密失败', async () => {
    const key = await importKey('k'.repeat(32))
    const { cipher, nonce } = await encryptToken(key, 'A', 'secret')
    await expect(decryptToken(key, 'B', cipher, nonce)).rejects.toThrow(DecryptError)
  })

  it('同账号行加解密往返成功', async () => {
    const key = await importKey('k'.repeat(32))
    const { cipher, nonce } = await encryptToken(key, 'A', 'secret')
    expect(await decryptToken(key, 'A', cipher, nonce)).toBe('secret')
  })

  it('每次加密用独立随机 nonce（同明文同账号两行密文不同）', async () => {
    const key = await importKey('k'.repeat(32))
    const a = await encryptToken(key, 'A', 'secret')
    const b = await encryptToken(key, 'A', 'secret')
    expect(a.nonce).not.toBe(b.nonce)
    expect(a.cipher).not.toBe(b.cipher)
  })

  it('空明文也能往返（不抛、不误判）', async () => {
    const key = await importKey('k'.repeat(32))
    const { cipher, nonce } = await encryptToken(key, 'A', '')
    expect(await decryptToken(key, 'A', cipher, nonce)).toBe('')
  })

  it('密文被篡改（换行/改字节）解密失败，不降级', async () => {
    const key = await importKey('k'.repeat(32))
    const { cipher, nonce } = await encryptToken(key, 'A', 'secret')
    // 翻转 base64 里的一个字节，GCM 标签校验必须失败。
    const tampered = (cipher[0] === 'A' ? 'B' : 'A') + cipher.slice(1)
    await expect(decryptToken(key, 'A', tampered, nonce)).rejects.toThrow(DecryptError)
  })

  it('错误信息不含明文/密文/密钥（不进错误链）', async () => {
    const key = await importKey('k'.repeat(32))
    const { cipher, nonce } = await encryptToken(key, 'A', 'top-secret-plaintext')
    try {
      await decryptToken(key, 'B', cipher, nonce)
      throw new Error('应当抛 DecryptError')
    } catch (err) {
      expect(err).toBeInstanceOf(DecryptError)
      const msg = (err as Error).message
      expect(msg).not.toContain('top-secret-plaintext')
      expect(msg).not.toContain(cipher)
      expect(msg).not.toContain('k'.repeat(32))
    }
  })
})