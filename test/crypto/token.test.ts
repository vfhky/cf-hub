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
import {
  encryptToken,
  decryptToken,
  DecryptError,
  deriveKey,
  makeKeyCheck,
  verifyKeyCheck,
  generateEncKeySalt,
  KEY_DERIVATION_ITERATIONS,
  ENC_KEY_SALT_BYTES,
} from '../../src/crypto/token'

describe('token: AES-256-GCM + AAD', () => {
  it('AAD 绑定账号行 ID：A 的密文粘到 B 行解密失败', async () => {
    const key = await deriveKey('correct horse battery staple', generateEncKeySalt())
    const { cipher } = await encryptToken(key, 'A', 'secret')
    await expect(decryptToken(key, 'B', cipher)).rejects.toThrow(DecryptError)
  })

  it('同账号行加解密往返成功', async () => {
    const key = await deriveKey('correct horse battery staple', generateEncKeySalt())
    const { cipher } = await encryptToken(key, 'A', 'secret')
    expect(await decryptToken(key, 'A', cipher)).toBe('secret')
  })

  it('每次加密用独立随机 nonce（同明文同账号两行密文不同）', async () => {
    const key = await deriveKey('correct horse battery staple', generateEncKeySalt())
    const a = await encryptToken(key, 'A', 'secret')
    const b = await encryptToken(key, 'A', 'secret')
    expect(a.nonce).not.toBe(b.nonce)
    expect(a.cipher).not.toBe(b.cipher)
  })

  it('空明文也能往返（不抛、不误判）', async () => {
    const key = await deriveKey('correct horse battery staple', generateEncKeySalt())
    const { cipher } = await encryptToken(key, 'A', '')
    expect(await decryptToken(key, 'A', cipher)).toBe('')
  })

  it('密文被篡改（换行/改字节）解密失败，不降级', async () => {
    const key = await deriveKey('correct horse battery staple', generateEncKeySalt())
    const { cipher } = await encryptToken(key, 'A', 'secret')
    // 翻转 base64 里的一个字节，GCM 标签校验必须失败。
    const tampered = (cipher[0] === 'A' ? 'B' : 'A') + cipher.slice(1)
    await expect(decryptToken(key, 'A', tampered)).rejects.toThrow(DecryptError)
  })

  it('错误信息不含明文/密文/密钥（不进错误链）', async () => {
    const key = await deriveKey('correct horse battery staple', generateEncKeySalt())
    const { cipher } = await encryptToken(key, 'A', 'top-secret-plaintext')
    try {
      await decryptToken(key, 'B', cipher)
      throw new Error('应当抛 DecryptError')
    } catch (err) {
      expect(err).toBeInstanceOf(DecryptError)
      const msg = (err as Error).message
      expect(msg).not.toContain('top-secret-plaintext')
      expect(msg).not.toContain(cipher)
      expect(msg).not.toContain('correct horse battery staple')
    }
  })
})

describe('token: 口令派生密钥 + 密钥校验', () => {
  // 本 describe 的局部常量：原文件用内联字面量（'A'/'secret'），这里几处用例共用同一组值故提出来。
  const PASSPHRASE = 'correct horse battery staple'
  const ROW = 'A'
  const PLAINTEXT = 'secret'

  it('KEY_DERIVATION_ITERATIONS 是导出常量（10k，免费档 CPU 需一处可调）', () => {
    expect(KEY_DERIVATION_ITERATIONS).toBe(10_000)
  })

  it('generateEncKeySalt 产出 16 字节的 base64', () => {
    expect(atob(generateEncKeySalt()).length).toBe(ENC_KEY_SALT_BYTES)
  })

  it('同口令同盐派生出可解密的密钥', async () => {
    const salt = generateEncKeySalt()
    const key = await deriveKey('correct horse battery staple', salt)
    const sealed = await encryptToken(key, ROW, PLAINTEXT)
    expect(await decryptToken(key, ROW, sealed.cipher)).toBe(PLAINTEXT)
  })

  it('换盐后重新派生（缓存键是盐不是口令）', async () => {
    const k1 = await deriveKey(PASSPHRASE, generateEncKeySalt())
    const sealed = await encryptToken(k1, ROW, PLAINTEXT)
    const k2 = await deriveKey(PASSPHRASE, generateEncKeySalt())
    await expect(decryptToken(k2, ROW, sealed.cipher)).rejects.toBeInstanceOf(DecryptError)
  })

  it('低层同盐重新派生，密钥可互相解密但不共享缓存对象', async () => {
    const salt = generateEncKeySalt()
    const first = await deriveKey(PASSPHRASE, salt)
    const second = await deriveKey(PASSPHRASE, salt)
    expect(second).not.toBe(first)
    const sealed = await encryptToken(first, ROW, PLAINTEXT)
    expect(await decryptToken(second, ROW, sealed.cipher)).toBe(PLAINTEXT)
  })

  it('同盐不同口令不能复用正确密钥', async () => {
    const salt = generateEncKeySalt()
    const first = await deriveKey(PASSPHRASE, salt)
    const sealed = await encryptToken(first, ROW, PLAINTEXT)
    const wrong = await deriveKey('wrong', salt)
    await expect(decryptToken(wrong, ROW, sealed.cipher)).rejects.toBeInstanceOf(DecryptError)
  })

  it('同口令同盐但不同迭代数产生不同密钥', async () => {
    const salt = generateEncKeySalt()
    const key = await deriveKey(PASSPHRASE, salt, { algorithm: 'PBKDF2-SHA256', iterations: 10_000 })
    const sealed = await encryptToken(key, ROW, PLAINTEXT)
    const different = await deriveKey(PASSPHRASE, salt, { algorithm: 'PBKDF2-SHA256', iterations: 11_000 })
    await expect(decryptToken(different, ROW, sealed.cipher)).rejects.toBeInstanceOf(DecryptError)
  })

  it('makeKeyCheck / verifyKeyCheck 正确口令通过、错误口令不通过', async () => {
    const salt = generateEncKeySalt()
    const check = await makeKeyCheck(await deriveKey(PASSPHRASE, salt))
    expect(await verifyKeyCheck(await deriveKey(PASSPHRASE, salt), check)).toBe(true)
    expect(await verifyKeyCheck(await deriveKey('wrong', salt), check)).toBe(false)
  })
})