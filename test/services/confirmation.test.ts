import { describe, expect, it } from 'vitest'
import { confirmationToken } from '../../src/services/confirmation'
import { signSession, type SessionPayload } from '../../src/auth/session'

const session: SessionPayload = { jti: 'test-session', sub: 'admin', iat: 100, exp: 200, ver: 1 }
const secret = 'test-only-session-signing-secret'

describe('会话确认 token', () => {
  it('缺签名秘密拒绝生成，不回退到随机未绑定凭据', async () => {
    await expect(Promise.resolve().then(() => confirmationToken(session, ''))).rejects.toThrow()
  })
  it('同一签发身份重复生成稳定，使用完整HMAC-SHA256而非随机短token', async () => {
    const first = await confirmationToken(session, secret)
    expect(await confirmationToken(session, secret)).toBe(first)
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })
  it('确认HMAC用途与会话签名消息隔离，不可互换签名', async () => {
    const signed = await signSession(session, secret)
    const signature = signed.split('.')[1]!.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    expect(await confirmationToken(session, secret)).not.toBe(signature)
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
    const token = await confirmationToken(session, secret)
    const bytes = Uint8Array.from(atob(token.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0))
    expect(await crypto.subtle.verify('HMAC', key, bytes, new TextEncoder().encode(JSON.stringify([session.jti, session.iat])))).toBe(false)
  })
  it('jti、iat、签名秘密变化都改变凭据', async () => {
    const token = await confirmationToken(session, secret)
    expect(await confirmationToken({ ...session, jti: 'new-session' }, secret)).not.toBe(token)
    expect(await confirmationToken({ ...session, iat: 101 }, secret)).not.toBe(token)
    expect(await confirmationToken(session, 'another-test-secret')).not.toBe(token)
  })
})
