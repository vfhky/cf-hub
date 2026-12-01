/**
 * CSRF 防护：变更请求的 Origin 校验 + 双提交 token（spec §7.5、§9；plan Task 14）。
 *
 * 两道防线，缺一不可（spec §7.5"校验 Origin 与 CSRF token（双提交）"）：
 *
 * 1. **Origin 校验**：所有变更（POST/PUT/PATCH/DELETE）请求必须带 `Origin`，且必须
 *    与本 Worker 同源。缺失即拒——fail-closed，绝不"没有 Origin 就放行"（`curl`
 *    与老客户端没有 Origin，但本控制台只有浏览器表单一个客户端，宁可拒）。
 *    比较用 `origin === new URL(request.url).origin`：字符串全等，不做前缀/后缀匹配，
 *    故 `https://cf-hub.test.evil.example` 这类伪装必然不等。
 *
 * 2. **双提交 token**：期望值在 HttpOnly Cookie 里（`cfhub-confirm`），表单回传值必须
 *    与之一致（`services/mutation.ts` 的 `runMutation` 做常量时间比较）。跨站伪造的
 *    表单带不出 Cookie，故双提交成立。本模块只提供读 Cookie 的公用实现，比对仍由
 *    管线负责——写操作只有一条验证路径（A3）。
 *
 * 中间件挂在 `index.ts`、**注册在鉴权中间件之前，故 csrf 先跑**：未登录的跨站写请求
 * 拿到 403 而不是 302 `/login`——跨站请求本就不该被引导去登录，403 也顺带不泄露
 * "该路径是受保护资源"以外的信息。
 *
 * 不变量：
 * - 403 响应体是固定串：不含 Origin 原文、不含任何请求内容（防回显）。
 * - 本模块不读 env、不写 D1、不打 CF：拒绝发生在任何路由之前。
 */

import { createMiddleware } from 'hono/factory'
import type { Env, Variables } from '../index'

/** 建/删表单二次确认 token 的 Cookie 名（HttpOnly，双提交的"期望值"侧）。 */
export const CONFIRM_COOKIE_NAME = 'cfhub-confirm'

/** 跨站变更请求。固定串，不含 Origin 原文（防回显）。 */
const CSRF_REJECTED_BODY = '403 拒绝跨站请求'

/** 需要 Origin 校验的方法（变更请求）。GET/HEAD/OPTIONS 是只读/预检，不校验。 */
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** 403 响应：固定体 + 不缓存，不签发/改动任何 Cookie。 */
function csrfRejectedResponse(): Response {
  return new Response(CSRF_REJECTED_BODY, {
    status: 403,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** 取请求的 `Origin` 头（缺失返回 undefined）。 */
export function readOrigin(req: { header(name: string): string | undefined }): string | undefined {
  const origin = req.header('origin')
  return origin === undefined || origin === '' ? undefined : origin
}

/**
 * 请求是否同源。
 *
 * `expectedOrigin` 由调用方从 `new URL(request.url).origin` 取（`index.ts` 传入）：
 * 本函数不做任何前缀/后缀/正则匹配，只比字符串全等。
 */
export function isSameOrigin(origin: string | undefined, expectedOrigin: string): boolean {
  if (origin === undefined) return false
  return origin === expectedOrigin
}

/**
 * 从 `Cookie` 头里取双提交的期望值 token（无则 undefined → 管线 fail-closed 拒绝）。
 *
 * 各模块路由共用这一份实现：比对逻辑只在 `runMutation` 里（A3），这里只负责取值。
 */
export function readConfirmCookie(
  c: { req: { header(name: string): string | undefined } },
): string | undefined {
  const header = c.req.header('cookie')
  if (header === undefined || header === '') return undefined
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    if (trimmed.startsWith(`${CONFIRM_COOKIE_NAME}=`)) {
      return trimmed.slice(CONFIRM_COOKIE_NAME.length + 1)
    }
  }
  return undefined
}

export interface CsrfProtectOptions {
  /**
   * 本 Worker 的源（`https://host`）。
   *
   * 由 `index.ts` 从 `new URL(request.url).origin` 传入：部署者换域名无需改代码，
   * 也不引入"可配置的允许列表"（可配置的白名单就是可被配错的放行口子）。
   */
  expectedOrigin: string
}

/**
 * 构造 CSRF 中间件：变更请求校验 Origin，不匹配/缺失即 403。
 *
 * 只读方法直接放行（页面 GET 不受影响）。
 */
export function csrfProtect(options: CsrfProtectOptions) {
  const { expectedOrigin } = options
  return createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
    if (!MUTATING_METHODS.has(c.req.method)) return next()
    if (!isSameOrigin(readOrigin(c.req), expectedOrigin)) return csrfRejectedResponse()
    return next()
  })
}