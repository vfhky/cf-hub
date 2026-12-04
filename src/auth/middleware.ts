/**
 * 鉴权中间件（spec §7.3、§7.4；plan Task 7）。
 *
 * 无有效会话 → 302 `/login`；有效会话 → 放行（并可滑动续期）。
 *
 * 校验委托 `verifySession`（Task 6）：签名 → D1 行（`revoked=0`、`ver`/`sub` 相符、
 * 未过期）→ 载荷自洽。任一条不过一律 `null`（不抛），本中间件据此跳登录。
 *
 * 滑动续期：命中续期窗口（`exp` 前 2 小时内）时 `maybeRefresh` 会换新 `jti`、
 * `ver+1`，此时把新 Cookie 重设回响应（旧 Cookie 立即失效）。是否变化以 `jti`
 * 判定（续期必换 `jti`）。
 *
 * 不变量：
 * - 本模块不读 env；会话签名密钥由 `index.ts` 从 meta 取出（`getSessionSecret`）传入。
 * - 跳转用 302 + `location: /login`，不含任何会话内容。
 * - 放行分支在 `await next()` 之后重设 Cookie（若续期），不影响下游响应。
 * - 校验过的载荷（含 `jti`）写进上下文变量 `session`：下游路由（审计 `jti`、
 *   登出吊销）从这里取，不各自重解 Cookie。
 */

import { createMiddleware } from 'hono/factory'
import {
  verifySession,
  maybeRefresh,
  SESSION_COOKIE_NAME,
  SESSION_COOKIE_ATTRS,
  signSession,
  type SessionPayload,
} from './session'
import type { Env, Variables } from '../app-types'

/** 从 `Cookie` 头里取出会话 Cookie 的 `name=value` 段（无则 null）。 */
export function readSessionCookie(cookieHeader: string | undefined): string | null {
  if (cookieHeader === undefined || cookieHeader === '') return null
  // Cookie 头形如 "a=1; __Host-cfhub=xxx; b=2"。
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim()
    const eq = trimmed.indexOf('=')
    if (eq < 0) continue
    const name = trimmed.slice(0, eq)
    if (name === SESSION_COOKIE_NAME) return trimmed
  }
  return null
}

export interface AuthMiddlewareOptions {
  /** D1 绑定。 */
  db: D1Database
  /** 从 meta 取出的会话签名密钥（`getSessionSecret`）。 */
  sessionSecret: string
}

/**
 * 构造鉴权中间件。
 *
 * 依赖经参数注入（不读 env）：fail-closed 由 `index.ts` 的 `loadConfig` 保证。
 */
export function authMiddleware(options: AuthMiddlewareOptions) {
  const { db, sessionSecret } = options
  return createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
    const cookie = readSessionCookie(c.req.header('cookie'))
    if (cookie === null) return c.redirect('/login')

    const payload = await verifySession(db, cookie, sessionSecret)
    if (payload === null) return c.redirect('/login')

    // 命中续期窗口时 maybeRefresh 换新 jti/ver；变化则以新 Cookie 覆盖。
    const result = await maybeRefresh(db, payload, sessionSecret)
    if (result.status === 'invalid') return c.redirect('/login')
    const refreshed = result.payload
    // 下游（审计 jti、登出吊销）用续期后的载荷：续期必换 jti，旧 jti 已失效。
    c.set('session', refreshed)
    await next()

    if (result.status === 'refreshed') {
      const signed = await signSession(refreshed, sessionSecret)
      c.res.headers.append(
        'set-cookie',
        `${SESSION_COOKIE_NAME}=${signed}; ${SESSION_COOKIE_ATTRS}`,
      )
    }
  })
}

/** 取当前请求已校验的会话（未挂鉴权中间件的路由上恒为 undefined）。 */
export function currentSession(
  c: { get(key: 'session'): SessionPayload | undefined },
): SessionPayload | undefined {
  return c.get('session')
}
