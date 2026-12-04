/** D1 原子累计失败；KV 只缓存已确认的封禁截止时间，不缓存允许结论。 */
import { exec, query } from '../db/client'

export const RATE_LIMIT_MAX_FAILURES = 5
export const RATE_LIMIT_BASE_BACKOFF_SECONDS = 60
export const RATE_LIMIT_MAX_BACKOFF_SECONDS = 3600
export const RATE_LIMIT_HISTORY_SECONDS = 24 * 3600
const PRUNE_LIMIT = 100
const MAX_BACKOFF_EXPONENT = Math.ceil(Math.log2(
  RATE_LIMIT_MAX_BACKOFF_SECONDS / RATE_LIMIT_BASE_BACKOFF_SECONDS,
))

export async function rateLimitKey(ip: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip)))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return `rl:${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`
}

export async function isLoginBlocked(
  db: D1Database, kv: KVNamespace, key: string, now: number,
): Promise<boolean> {
  try {
    const until = Number(await kv.get(key))
    if (Number.isSafeInteger(until) && until > now) return true
  } catch {
    // 缓存不可用仍查权威状态，不能让 KV 故障变成绕过或 500。
  }
  const rows = await query<{ blocked_until: number }>(db,
    'SELECT blocked_until FROM login_failures WHERE key = ?', key)
  return (rows[0]?.blocked_until ?? 0) > now
}

export async function recordLoginFailure(
  db: D1Database, kv: KVNamespace, key: string, now: number,
): Promise<void> {
  const cutoff = now - RATE_LIMIT_HISTORY_SECONDS
  const result = await db.prepare(`
    INSERT INTO login_failures (key, failures, window_started_at, blocked_until) VALUES (?, 1, ?, 0)
    ON CONFLICT(key) DO UPDATE SET
      failures = CASE WHEN window_started_at <= ? THEN 1 ELSE failures + 1 END,
      window_started_at = CASE WHEN window_started_at <= ? THEN ? ELSE window_started_at END,
      blocked_until = CASE WHEN window_started_at <= ? OR failures + 1 < ? THEN 0
        ELSE ? + min(?, ? * (1 << min(failures + 1 - ?, ?))) END
    WHERE blocked_until <= ?
    RETURNING blocked_until
  `).bind(key, now, cutoff, cutoff, now, cutoff, RATE_LIMIT_MAX_FAILURES, now,
    RATE_LIMIT_MAX_BACKOFF_SECONDS, RATE_LIMIT_BASE_BACKOFF_SECONDS,
    RATE_LIMIT_MAX_FAILURES, MAX_BACKOFF_EXPONENT, now).all<{ blocked_until: number }>()
  // 已进入封禁的并发校验结果不再累计或延长；只有新封禁转换会返回截止时间。
  const until = result.results[0]?.blocked_until ?? 0
  if (until <= now) return
  try {
    await kv.put(key, String(until), {
      expirationTtl: Math.max(RATE_LIMIT_BASE_BACKOFF_SECONDS, until - now),
    })
  } catch {
    // D1 已提交封禁，缓存尽力写入，错误不含 key 或请求内容。
  }
}

export async function clearLoginFailures(db: D1Database, kv: KVNamespace, key: string): Promise<void> {
  await exec(db, 'DELETE FROM login_failures WHERE key = ?', key)
  try { await kv.delete(key) } catch { /* D1 已清理，KV 故障不能阻止签发会话。 */ }
}

/** 仅在 Cron 清理，每次至多100行，不在普通登录请求中增加清理写入。 */
export async function pruneLoginFailures(db: D1Database, now: number): Promise<void> {
  await exec(db, `DELETE FROM login_failures WHERE key IN (
    SELECT key FROM login_failures WHERE window_started_at <= ? AND blocked_until <= ?
    ORDER BY window_started_at LIMIT ?
  )`, now - RATE_LIMIT_HISTORY_SECONDS, now, PRUNE_LIMIT)
}
