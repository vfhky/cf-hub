/**
 * 登出路由（spec §7.3「登出/改密可精确吊销」）。
 *
 * `POST /logout`：吊销当前会话的 `jti`（`sessions.revoked = 1`）并清掉会话 Cookie，
 * 然后 302 `/login`。
 *
 * 不变量：
 * - **无会话也返回 302 `/login`**（幂等）：未登录用户点登出不该看到 500。
 * - 吊销用鉴权中间件放进上下文的 `jti`（续期后的那个），不重新解 Cookie：
 *   续期必换 `jti`，用旧值吊销会留下一个仍然有效的会话。
 * - 清 Cookie 用 `Max-Age=0` + 同样的 `__Host-` 属性；响应体是固定串/空，
 *   不含任何会话内容（防 A1 回显）。
 * - 变更请求：由 `index.ts` 的 `csrfProtect` 校验 Origin（缺失即 403）。
 */

import { Hono } from 'hono'
import { deleteCookie } from 'hono/cookie'
import { revokeSession, SESSION_COOKIE_NAME } from './session'
import { currentSession } from './middleware'
import type { Env, Variables } from '../app-types'

export interface LogoutRouteOptions {
  /** D1 绑定。 */
  db: D1Database
}

/**
 * 构造登出路由。依赖经参数注入（不读 env）。
 *
 * 清 Cookie 刻意用 `Max-Age=0; Secure; HttpOnly; SameSite=Strict; Path=/` 手写，
 * 而不是 `hono/cookie` 的 `deleteCookie`：后者对 `__Host-` 前缀的 Cookie 要求
 * 调用方显式传 `secure: true`，否则**抛错**（实测 `__Host- Cookie must have
 * Secure attributes`）→ 登出变 500。这里写全属性，既满足 `__Host-` 的硬性要求，
 * 也不依赖那个易错的前置条件。
 */
export function logoutRoute(options: LogoutRouteOptions): Hono<{ Bindings: Env; Variables: Variables }> {
  const { db } = options
  const app = new Hono<{ Bindings: Env; Variables: Variables }>()

  app.post('/logout', async (c) => {
    const session = currentSession(c)
    if (session !== undefined) await revokeSession(db, session.jti)
    c.res.headers.append(
      'set-cookie',
      `${SESSION_COOKIE_NAME}=; Max-Age=0; Secure; HttpOnly; SameSite=Strict; Path=/`,
    )
    return c.redirect('/login')
  })

  return app
}
