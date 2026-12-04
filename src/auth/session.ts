/**
 * 会话签发/校验/吊销/滑动续期（spec §7.3、§11；plan Task 6）。
 *
 * 会话存 D1 不存 KV：KV 最终一致且同 key 有写冷却，滑动续期的写会被丢，
 * "立即吊销"会出现窗口；D1 强一致，精确吊销与续期都可靠。
 *
 * Cookie 形态：`__Host-<name>=<payloadB64>.<sigB64>`，属性
 * `HttpOnly; Secure; SameSite=Strict; Path=/`（`__Host-` 前缀强制 Secure +
 * Path=/ + 无 Domain）。载荷 `{sub, exp, iat, jti, ver}`，签名 HMAC-SHA256，
 * 覆盖 base64 载荷串本身。有效期 8 小时，`exp` 前 2 小时内滑动续期。
 *
 * 不变量：
 * - `ver` 单调递增：续期 `ver+1`；旧载荷或竞争失败明确拒绝。
 * - 续期在原行上条件迁移为新 `jti`，旧 Cookie 立即失效且最多产生一个后继。
 * - 校验三重：签名 → D1 行（`revoked=0`、`ver` 相符、未过期）→ 载荷自洽
 *   （`iat`/`exp`/`sub`/`jti`）。任一条不过一律 `null`，不抛。
 * - secret 只在 HMAC 调用期间存在；错误消息是固定串，绝不含载荷/签名/secret。
 */

import { exec, query } from '../db/client'

/** Cookie 名。`__Host-` 前缀：Secure + Path=/ + 无 Domain，防子域注入。 */
export const SESSION_COOKIE_NAME = '__Host-cfhub'

/** Cookie 属性。顺序固定，便于测试与审计比对。 */
export const SESSION_COOKIE_ATTRS = 'HttpOnly; Secure; SameSite=Strict; Path=/'

/** 有效期：8 小时（spec §7.3）。 */
export const SESSION_TTL_SECONDS = 8 * 60 * 60

/** 滑动续期窗口：`exp` 前 2 小时内刷新（spec §7.3）。 */
export const REFRESH_LEEWAY_SECONDS = 2 * 60 * 60

/** 会话载荷。`jti` 对应 sessions 行，`ver` 单调递增。 */
export interface SessionPayload {
  sub: string
  /** 过期时间（Unix 秒）。 */
  exp: number
  /** 签发时间（Unix 秒）。 */
  iat: number
  jti: string
  ver: number
}

/** sessions 表的一行（时间列是 ISO-8601 UTC 字符串）。 */
interface SessionRow {
  jti: string
  sub: string
  issued_at: string
  expires_at: string
  revoked: number
  ver: number
}

/** 会话处理失败的统一错误。消息是固定串，不含任何载荷内容（防 A1 泄露）。 */
export class SessionError extends Error {
  constructor() {
    super('会话处理失败')
    this.name = 'SessionError'
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

/** 随机 jti：16 字节（128 bit）base64，足够不可猜。 */
function newJti(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(16)))
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * 常数时间比较两个等长字节串。
 *
 * 刻意不短路：长度不同也照样把较长的一份走完，最后统一返回，避免
 * "长度不同就立刻返回"泄露长度侧信道。
 */
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  const max = Math.max(a.length, b.length)
  let diff = a.length ^ b.length // 长度不同 → 非零
  for (let i = 0; i < max; i++) {
    diff |= (i < a.length ? a[i] : 0) ^ (i < b.length ? b[i] : 0)
  }
  return diff === 0
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
}

/** 载荷 → base64url（无填充，Cookie 友好）。 */
function encodePayload(payload: SessionPayload): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload))
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodePayload(payloadB64: string): SessionPayload | null {
  try {
    const b64 = payloadB64.replace(/-/g, '+').replace(/_/g, '/')
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    const bytes = fromBase64(padded)
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (typeof value !== 'object' || value === null) return null
    const p = value as Record<string, unknown>
    const { sub, exp, iat, jti, ver } = p
    if (typeof sub !== 'string' || sub === '') return null
    if (typeof exp !== 'number' || !Number.isSafeInteger(exp)) return null
    if (typeof iat !== 'number' || !Number.isSafeInteger(iat)) return null
    if (typeof jti !== 'string' || jti === '') return null
    if (typeof ver !== 'number' || !Number.isSafeInteger(ver)) return null
    return { sub, exp, iat, jti, ver }
  } catch {
    // 畸形载荷（非 base64 / 非 JSON / 字段缺失）：拒绝，不抛。
    return null
  }
}

/**
 * 签出 `<payloadB64>.<sigB64>`（不含 Cookie 名与属性）。
 *
 * 导出仅供测试构造"签名合法但内容受控"的载荷；生产路径用 `issueSession`。
 *
 * `secret` 缺失（空/纯空白）即抛 `SessionError`（fail-closed）：绝不"无密钥也签"，
 * 那等于签发一个谁都验不过、或更糟——可被空密钥伪造的会话。
 */
export async function signSession(payload: SessionPayload, secret: string): Promise<string> {
  if (typeof secret !== 'string' || secret.trim() === '') throw new SessionError()
  const payloadB64 = encodePayload(payload)
  const key = await importHmacKey(secret)
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64)),
  )
  return `${payloadB64}.${toBase64(sig)}`
}

/** 校验签名，返回载荷；任何失败返回 `null`（不抛）。 */
async function unsignSession(cookie: string, secret: string): Promise<SessionPayload | null> {
  const first = cookie.split(';')[0]
  const eq = first.indexOf('=')
  if (eq < 0) return null
  const value = first.slice(eq + 1)
  const dot = value.indexOf('.')
  // 恰好一个 '.'：payload 与 sig 各一段，多余的点说明格式不对。
  if (dot <= 0 || dot !== value.lastIndexOf('.')) return null
  const payloadB64 = value.slice(0, dot)
  const sigB64 = value.slice(dot + 1)
  if (sigB64 === '') return null

  let expected: Uint8Array
  let given: Uint8Array
  try {
    const key = await importHmacKey(secret)
    expected = new Uint8Array(
      await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64)),
    )
    given = fromBase64(sigB64)
  } catch {
    // 密钥不可用 / 签名非 base64：拒绝，不抛。
    return null
  }
  if (!constantTimeEqual(expected, given)) return null

  return decodePayload(payloadB64)
}

/**
 * 签发会话：写 sessions 行 + 返回 `Set-Cookie` 值。
 *
 * `secret` 由调用方（Task 7 登录路由）从已校验的配置传入，本模块不读 env。
 */
export async function issueSession(
  db: D1Database,
  sub: string,
  secret: string,
): Promise<{ cookie: string; jti: string }> {
  // 先签一次：secret 不可用要在写库之前失败，避免留下验不过的孤儿行。
  const iat = nowSeconds()
  const payload: SessionPayload = {
    sub,
    iat,
    exp: iat + SESSION_TTL_SECONDS,
    jti: newJti(),
    ver: 1,
  }
  const signed = await signSession(payload, secret)
  await exec(
    db,
    `INSERT INTO sessions (jti, sub, issued_at, expires_at, revoked, ver)
     VALUES (?, ?, ?, ?, 0, ?)`,
    payload.jti,
    payload.sub,
    new Date(payload.iat * 1000).toISOString(),
    new Date(payload.exp * 1000).toISOString(),
    payload.ver,
  )
  return { cookie: `${SESSION_COOKIE_NAME}=${signed}; ${SESSION_COOKIE_ATTRS}`, jti: payload.jti }
}

/**
 * 校验会话。签名、D1 行、载荷三者全部一致才返回载荷，否则 `null`。
 *
 * D1 是权威：`revoked`、`ver`、`expires_at`、`sub` 任一不符即拒绝。
 */
export async function verifySession(
  db: D1Database,
  cookie: string,
  secret: string,
): Promise<SessionPayload | null> {
  const payload = await unsignSession(cookie, secret)
  if (payload === null) return null

  const rows = await query<SessionRow>(
    db,
    'SELECT jti, sub, issued_at, expires_at, revoked, ver FROM sessions WHERE jti = ?',
    payload.jti,
  )
  const row = rows[0]
  if (row === undefined) return null
  if (row.revoked !== 0) return null
  if (row.ver !== payload.ver) return null
  if (row.sub !== payload.sub) return null

  const now = nowSeconds()
  if (payload.exp <= now) return null
  if (Date.parse(row.expires_at) <= now * 1000) return null

  // 载荷自洽：iat 不得晚于 exp，也不得是未来时间（防重放/伪造时间）。
  if (payload.iat > payload.exp) return null
  if (payload.iat > now) return null

  return payload
}

/** 吊销会话：标记 `revoked=1`。幂等；`jti` 不存在也不抛。 */
export async function revokeSession(db: D1Database, jti: string): Promise<void> {
  await exec(db, 'UPDATE sessions SET revoked = 1 WHERE jti = ?', jti)
}

export type SessionRefreshResult =
  | { status: 'unchanged' | 'refreshed'; payload: SessionPayload }
  | { status: 'invalid' }

/**
 * 窗口内通过条件更新迁移旧行，返回唯一后继；资格失效或竞争败者明确拒绝。
 * 不在窗口内的有效会话原样返回，保持八小时有效期及两小时续期窗口。
 */
export async function maybeRefresh(
  db: D1Database,
  payload: SessionPayload,
  secret: string,
): Promise<SessionRefreshResult> {
  const now = nowSeconds()
  if (!Number.isSafeInteger(payload.exp) || !Number.isSafeInteger(payload.iat)
    || !Number.isSafeInteger(payload.ver) || payload.ver < 1
    || payload.exp <= now || payload.iat > now || payload.iat > payload.exp) {
    return { status: 'invalid' }
  }
  const rows = await query<SessionRow>(
    db,
    'SELECT jti, sub, issued_at, expires_at, revoked, ver FROM sessions WHERE jti = ?',
    payload.jti,
  )
  const row = rows[0]
  if (row === undefined || row.revoked !== 0 || row.ver !== payload.ver || row.sub !== payload.sub) {
    return { status: 'invalid' }
  }
  const expiresAt = Date.parse(row.expires_at)
  if (!Number.isFinite(expiresAt) || expiresAt <= now * 1000) return { status: 'invalid' }
  if (payload.exp - now > REFRESH_LEEWAY_SECONDS) return { status: 'unchanged', payload }

  const next: SessionPayload = {
    sub: payload.sub,
    iat: now,
    exp: now + SESSION_TTL_SECONDS,
    jti: newJti(),
    ver: row.ver + 1,
  }
  // 签名失败先于状态迁移，避免使旧会话失效后才发现无法签出新 Cookie。
  await signSession(next, secret)
  const commitTime = nowSeconds()
  const result = await db.prepare(`
    UPDATE sessions SET jti = ?, issued_at = ?, expires_at = ?, ver = ver + 1
    WHERE jti = ? AND sub = ? AND ver = ? AND revoked = 0 AND expires_at > ?
      AND ? > ?
    RETURNING jti
  `).bind(
    next.jti,
    new Date(next.iat * 1000).toISOString(),
    new Date(next.exp * 1000).toISOString(),
    payload.jti, payload.sub, payload.ver,
    new Date(commitTime * 1000).toISOString(), payload.exp, commitTime,
  ).all<{ jti: string }>()
  if (result.results.length !== 1) return { status: 'invalid' }
  return { status: 'refreshed', payload: next }
}