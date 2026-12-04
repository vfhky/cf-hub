/** 会话绑定、可复用的 CSRF 双提交凭据；不是独立授权或一次性操作口令。 */
import type { SessionPayload } from '../auth/session'

export const CONFIRM_COOKIE_NAME = 'cfhub-confirm'
export const CONFIRM_COOKIE_MAX_AGE_SECONDS = 10 * 60
const LEGACY_COOKIE_PATHS = ['/zones', '/worker-domains'] as const
const CONFIRMATION_PURPOSE = 'cf-hub:confirmation:v1'

export async function confirmationToken(session: SessionPayload, secret: string): Promise<string> {
  if (typeof secret !== 'string' || secret.trim() === '') throw new Error('确认凭据配置不可用')
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const message = JSON.stringify([CONFIRMATION_PURPOSE, session.jti, session.iat])
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** 根 Cookie 先写，旧路径 Cookie 显式清理；不清理或轮换真实会话 Cookie。 */
export function setConfirmationCookies(headers: Headers, token: string): void {
  const attrs = 'HttpOnly; Secure; SameSite=Strict'
  headers.append('set-cookie', `${CONFIRM_COOKIE_NAME}=${token}; ${attrs}; Path=/; Max-Age=${CONFIRM_COOKIE_MAX_AGE_SECONDS}`)
  for (const path of LEGACY_COOKIE_PATHS) headers.append('set-cookie', `${CONFIRM_COOKIE_NAME}=; ${attrs}; Path=${path}; Max-Age=0`)
}

export function compareConfirmToken(given: string | undefined, expected: string | undefined): boolean {
  if (typeof given !== 'string' || typeof expected !== 'string' || given.trim() === '' || expected.trim() === '') return false
  const a = new TextEncoder().encode(given)
  const b = new TextEncoder().encode(expected)
  let difference = a.length ^ b.length
  for (let i = 0; i < Math.max(a.length, b.length); i++) difference |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return difference === 0
}

/** 重复 Cookie 的顺序不可信，只接受等于当前会话服务端期望值的候选。 */
export function readConfirmCookie(
  c: { req: { header(name: string): string | undefined } },
  expected: string | undefined,
): string | undefined {
  const header = c.req.header('cookie')
  if (header === undefined) return undefined
  for (const part of header.split(';')) {
    const value = part.trim()
    if (!value.startsWith(`${CONFIRM_COOKIE_NAME}=`)) continue
    const token = value.slice(CONFIRM_COOKIE_NAME.length + 1)
    if (compareConfirmToken(token, expected)) return token
  }
  return undefined
}
