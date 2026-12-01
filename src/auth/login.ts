/**
 * 登录路由 + 限流（spec §7.4、§11、§12；plan Task 7）。
 *
 * 登录模式：用户名 + 密码。用户名与 meta 里的 `adminUsername` 常数时间比较，密码走
 * `verifyPassword`（PBKDF2-SHA256，Task 5）。两者任一不过一律 401，响应体
 * 完全相同——不泄露"用户名是否存在"（防 A2 用户名枚举）。
 *
 * 限流（A2 防线）：按 IP 维度（单主体下用户名维度无意义，spec §7.4），KV 计数，
 * 指数退避。KV 只承载可丢的计数（最终一致无妨，spec §11）。
 *   - 每个 IP 一个计数器，值为连续失败次数；TTL 即退避窗口。
 *   - 第 `RATE_LIMIT_MAX_FAILURES` 次失败起，计数器进入"退避态"：TTL 拉长到
 *     `base * 2^(fails - MAX)`（封顶 `RATE_LIMIT_MAX_BACKOFF_SECONDS`）。
 *   - 退避态内（计数器仍在）的请求**先于密码校验**直接 429——连正确密码也拒，
 *     真正"退避"而非仅计数。
 *   - 成功登录删除计数器（清零失败）。
 *
 * 不变量：
 * - 明文密码只在 `verifyPassword` 调用期间存在，不落盘、不进日志、不回显、不进错误链。
 * - 限流 key 是 `rl:<base64url(sha256(ip))>`，不含 IP/用户名原文（KV 里只有前缀与摘要）。
 * - 429/401 响应体是固定串，不含密码/用户名/hash/secret/IP。
 * - fail-closed：secret 由 `index.ts` 从已校验的 `Config` 传入，本模块不读 env。
 */

import { Hono } from 'hono'
import { getConnInfo } from 'hono/cloudflare-workers'
import { verifyPassword } from '../crypto/password'
import { issueSession } from './session'
import { loginPage } from '../views/login'
import type { Env, Variables } from '../index'

/** 连续失败达到该次数即进入指数退避（第 N+1 次请求起 429）。 */
export const RATE_LIMIT_MAX_FAILURES = 5

/** 退避窗口基数（秒）：首次进入退避的封禁时长。KV 要求 `expirationTtl >= 60`，故取 60。 */
export const RATE_LIMIT_BASE_BACKOFF_SECONDS = 60

/** 退避窗口上限（秒）：指数退避封顶，避免窗口无限拉长。 */
export const RATE_LIMIT_MAX_BACKOFF_SECONDS = 60 * 60

/** 限流 key 前缀。 */
const RATE_LIMIT_KEY_PREFIX = 'rl:'

/** 用户名或密码错误。固定串，不含任何用户输入。 */
const LOGIN_FAILED_BODY = '用户名或密码错误'

/** 被限流。固定串，不含 IP/用户名。 */
const RATE_LIMITED_BODY = '请求过于频繁，请稍后再试'

/** 从请求取客户端 IP：优先 `CF-Connecting-IP`（Cloudflare 边缘注入）。 */
function clientIp(c: { req: { header(name: string): string | undefined } }): string {
  const direct = c.req.header('CF-Connecting-IP')
  if (direct !== undefined && direct !== '') return direct
  // 兜底：部分运行时经 getConnInfo 暴露 remote.address。
  try {
    const info = getConnInfo(c as never) as { remote?: { address?: string } }
    const addr = info?.remote?.address
    if (typeof addr === 'string' && addr !== '') return addr
  } catch {
    // 取不到就落到 'unknown'：所有取不到 IP 的请求共享一个桶（更保守，不会放行）。
  }
  return 'unknown'
}

/** IP → base64url(sha256(ip))。限流 key 用摘要，KV 里不出现 IP 原文。 */
async function ipDigest(ip: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip)),
  )
  let binary = ''
  for (let i = 0; i < digest.length; i++) binary += String.fromCharCode(digest[i])
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** 限流 key：`rl:<sha256(ip)>`。导出供测试断言"不含 IP/用户名原文"。 */
export async function rateLimitKey(ip: string): Promise<string> {
  return `${RATE_LIMIT_KEY_PREFIX}${await ipDigest(ip)}`
}

/** 指数退避窗口（秒）：`base * 2^(fails - MAX)`，封顶 MAX。 */
function backoffSeconds(fails: number): number {
  const exp = Math.max(0, fails - RATE_LIMIT_MAX_FAILURES)
  // 2^exp 可能溢出，先封顶指数再算。
  const cappedExp = Math.min(exp, 30)
  const window = RATE_LIMIT_BASE_BACKOFF_SECONDS * 2 ** cappedExp
  return Math.min(window, RATE_LIMIT_MAX_BACKOFF_SECONDS)
}

/** 读当前失败计数；无 key / 坏值一律 0（fail-closed：坏值当"未计数"，不放大也不放行）。 */
async function readFails(kv: KVNamespace, key: string): Promise<number> {
  const raw = await kv.get(key)
  if (raw === null) return 0
  const n = Number.parseInt(raw, 10)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

/** 记一次失败：计数 +1，并按退避窗口设 TTL（KV 计数可丢，最终一致无妨）。 */
async function recordFailure(kv: KVNamespace, key: string, fails: number): Promise<void> {
  const next = fails + 1
  const ttl = next >= RATE_LIMIT_MAX_FAILURES ? backoffSeconds(next) : RATE_LIMIT_BASE_BACKOFF_SECONDS
  await kv.put(key, String(next), { expirationTtl: ttl })
}

/** 429 响应：固定体 + 安全头，不签发 Cookie。 */
function rateLimitedResponse(): Response {
  return new Response(RATE_LIMITED_BODY, {
    status: 429,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'retry-after': String(RATE_LIMIT_BASE_BACKOFF_SECONDS),
      'cache-control': 'no-store',
    },
  })
}

/** 401 响应：固定体，不签发 Cookie。 */
function loginFailedResponse(): Response {
  return new Response(LOGIN_FAILED_BODY, {
    status: 401,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  })
}

export interface LoginRouteOptions {
  /** KV 绑定（限流计数）。 */
  kv: KVNamespace
  /** 从 meta 读出的管理员用户名（`/setup` 写入）。 */
  adminUsername: string
  /** 从 meta 读出的管理员口令 hash（`/setup` 写入）。 */
  adminPasswordHash: string
  /** 从 meta 读出的会话签名密钥（`getSessionSecret`）。 */
  sessionSecret: string
  /** D1 绑定。 */
  db: D1Database
  /**
   * 首次运行是否已完成（spec §7.2）。
   *
   * 未完成时 `GET /login` 302 到 `/setup`：管理员尚不存在，登录页无意义，
   * 把用户引向向导（否则首次部署锁死在登录页）。
   */
  isSetupComplete: () => Promise<boolean>
}

/**
 * 构造登录路由（GET 渲染登录页，POST 校验 + 限流 + 签发会话）。
 *
 * 依赖经参数注入（不读 env）：fail-closed 由 `index.ts` 的 `loadConfig` 保证。
 */
export function loginRoute(options: LoginRouteOptions): Hono<{ Bindings: Env; Variables: Variables }> {
  const { kv, adminUsername, adminPasswordHash, sessionSecret, db, isSetupComplete } = options
  const app = new Hono<{ Bindings: Env; Variables: Variables }>()

  app.get('/login', async (c) => {
    // 未完成首次运行：管理员尚不存在，登录页无意义，引向 /setup（否则首次部署锁死）。
    if (!(await isSetupComplete())) return c.redirect('/setup')
    return c.html(loginPage())
  })

  app.post('/login', async (c) => {
    const ip = clientIp(c)
    const key = await rateLimitKey(ip)

    // 限流先于密码校验：退避态内连正确密码也拒（真正的指数退避）。
    const fails = await readFails(kv, key)
    if (fails >= RATE_LIMIT_MAX_FAILURES) return rateLimitedResponse()

    // 只取 form 字段；缺字段按空串处理（空用户名/空密码都会校验失败）。
    const form = await c.req.formData().catch(() => null)
    const username = form?.get('username')
    const password = form?.get('password')
    const user = typeof username === 'string' ? username : ''
    const pass = typeof password === 'string' ? password : ''

    // 用户名常数时间比较：逐字符异或，不短路（长度不同也走完）。
    const userOk = constantTimeEquals(user, adminUsername)
    // 密码走 PBKDF2；无论用户名是否匹配都执行（避免"用户名错就跳过 PBKDF2"的时间侧信道）。
    const passOk = await verifyPassword(adminPasswordHash, pass)

    if (!userOk || !passOk) {
      await recordFailure(kv, key, fails)
      return loginFailedResponse()
    }

    // 成功：清零失败计数，签发会话（先签后写库，secret 不可用抛 SessionError）。
    await kv.delete(key)
    const { cookie } = await issueSession(db, adminUsername, sessionSecret)
    return new Response(null, {
      status: 302,
      headers: { 'set-cookie': cookie, location: '/', 'cache-control': 'no-store' },
    })
  })

  return app
}

/**
 * 常数时间比较两个字符串。
 *
 * 逐字符异或，不短路：长度不同也照样把较长的一份走完，最后统一返回，
 * 避免"长度不同就立刻返回"泄露长度侧信道。
 */
export function constantTimeEquals(a: string, b: string): boolean {
  const max = Math.max(a.length, b.length)
  let diff = a.length ^ b.length // 长度不同 → 非零
  for (let i = 0; i < max; i++) {
    // 越界侧取 0；不用 `||`（charCodeAt 可能为 0，会短路成 0 而漏比）。
    const x = i < a.length ? a.charCodeAt(i) : 0
    const y = i < b.length ? b.charCodeAt(i) : 0
    diff |= x ^ y
  }
  return diff === 0
}