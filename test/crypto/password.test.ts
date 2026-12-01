/**
 * 密码校验（spec §7.4；plan Task 5）。
 *
 * 核心不变量：
 * - PBKDF2-SHA256 10k 迭代（免费档 10ms CPU 预算内，前提是口令 ≥32 字符），
 *   盐存 hash 串内（每部署随机）；校验时从串里读迭代数。
 * - 比较走常数时间：长度不同也不提前返回（只返回 false，不抛）。
 * - hash 串是自包含的（算法/迭代/盐/校验值），verifyPassword 不需要额外参数。
 * - 错误密码一律 false，不抛、不降级；错误信息不含密码/hash（防 A1/A2）。
 *
 * 测试跑在真实 workerd 里（WebCrypto 原生可用）。
 */
import { describe, it, expect } from 'vitest'
import {
  hashPassword,
  verifyPassword,
  PBKDF2_ITERATIONS,
  generateSalt,
  SALT_BYTES,
} from '../../src/crypto/password'

describe('password: PBKDF2-SHA256 + 常数时间比较', () => {
  it('正确密码通过', async () => {
    const salt = 's'.repeat(16)
    const hash = await hashPassword('correct', salt)
    expect(await verifyPassword(hash, 'correct')).toBe(true)
  })

  it('错误密码拒绝', async () => {
    const hash = await hashPassword('correct', 's'.repeat(16))
    expect(await verifyPassword(hash, 'wrong')).toBe(false)
  })

  it('PBKDF2_ITERATIONS 是导出常量（10k，免费档 10ms CPU 预算内）', () => {
    expect(PBKDF2_ITERATIONS).toBe(10_000)
  })

  it('hash 串自包含：算法/迭代/盐/校验值，迭代数写进串内', async () => {
    const hash = await hashPassword('pw', 's'.repeat(16))
    // 自包含格式：pbkdf2-sha256$<iterations>$<salt-b64>$<dk-b64>
    const parts = hash.split('$')
    expect(parts[0]).toBe('pbkdf2-sha256')
    expect(Number(parts[1])).toBe(PBKDF2_ITERATIONS)
    expect(parts[2]).toBe('s'.repeat(16)) // 盐原样存串内（base64 文本）
    expect(parts).toHaveLength(4)
  })

  it('同密码不同盐 → 不同 hash（每部署随机盐，盐存串内）', async () => {
    const a = await hashPassword('pw', 'a'.repeat(16))
    const b = await hashPassword('pw', 'b'.repeat(16))
    expect(a).not.toBe(b)
    // 各自的盐都能验回原密码（盐真的进了 hash 串）
    expect(await verifyPassword(a, 'pw')).toBe(true)
    expect(await verifyPassword(b, 'pw')).toBe(true)
  })

  it('空密码也能往返（不抛、不误判）', async () => {
    const hash = await hashPassword('', 's'.repeat(16))
    expect(await verifyPassword(hash, '')).toBe(true)
    expect(await verifyPassword(hash, 'x')).toBe(false)
  })

  it('长度不同的错误密码也返回 false（常数时间比较不因长度短路）', async () => {
    const hash = await hashPassword('pw', 's'.repeat(16))
    expect(await verifyPassword(hash, 'p')).toBe(false)
    expect(await verifyPassword(hash, 'pw-longer-than-dk')).toBe(false)
  })

  it('hash 串被篡改 → false，不抛（fail-closed 但不 500）', async () => {
    const hash = await hashPassword('pw', 's'.repeat(16))
    const tampered = hash.slice(0, -1) + (hash.endsWith('A') ? 'B' : 'A')
    await expect(verifyPassword(tampered, 'pw')).resolves.toBe(false)
  })

  it('畸形/空 hash 串 → false，不抛', async () => {
    await expect(verifyPassword('', 'pw')).resolves.toBe(false)
    await expect(verifyPassword('garbage', 'pw')).resolves.toBe(false)
    await expect(verifyPassword('pbkdf2-sha256$abc$c2FsdA==$ZGs=', 'pw')).resolves.toBe(false)
  })

  it('错误信息不含密码/hash（不进错误链）', async () => {
    const hash = await hashPassword('top-secret-pw', 's'.repeat(16))
    try {
      await verifyPassword('not-a-valid-hash', 'top-secret-pw')
    } catch (err) {
      const msg = (err as Error).message
      expect(msg).not.toContain('top-secret-pw')
      expect(msg).not.toContain(hash)
    }
    // 正常路径也不该把密码/hash 写进返回值之外的地方：这里只断言布尔。
    expect(typeof (await verifyPassword(hash, 'top-secret-pw'))).toBe('boolean')
  })

  it('随机盐：16 字节、base64、每次不同', () => {
    expect(SALT_BYTES).toBe(16)
    const a = generateSalt()
    const b = generateSalt()
    expect(a).toHaveLength(24) // 16 字节 → base64 24 字符
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/)
    expect(a).not.toBe(b)
  })
})