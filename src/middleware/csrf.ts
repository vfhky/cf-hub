/**
 * CSRF 防护：变更请求的 Origin 校验 + 双提交 token（spec §7.5、§9；plan Task 14）。
 *
 * 两道防线，缺一不可（spec §7.5"校验 Origin 与 CSRF token（双提交）"）：
 *
 * 1. **Origin 校验**：所有变更（POST/PUT/PATCH/DELETE）请求必须带 `Origin` 且与本 Worker
 *    同源（归一化后比较，见 `normalizeOrigin`）。缺失/不匹配时再给浏览器一次自证机会：
 *    `Sec-Fetch-Site: same-origin`（禁止头，脚本无法伪造）。两者都不成立即拒——fail-closed，
 *    绝不"没有 Origin 就放行"（`curl` 与老客户端没有这两个头，但本控制台只有浏览器一个客户端，
 *    宁可拒）。比较不做前缀/后缀匹配，故 `https://cf-hub.test.evil.example` 这类伪装必然不等。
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
import { errorPage } from '../views/error'
import type { Env, Variables } from '../index'

/** 建/删表单二次确认 token 的 Cookie 名（HttpOnly，双提交的"期望值"侧）。 */
export const CONFIRM_COOKIE_NAME = 'cfhub-confirm'

/** 跨站变更请求。固定串，不含 Origin 原文（防回显）。 */
const CSRF_REJECTED_BODY = '403 拒绝跨站请求'

/** 需要 Origin 校验的方法（变更请求）。GET/HEAD/OPTIONS 是只读/预检，不校验。 */
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** 403 响应：卡片页 + 不缓存，不签发/改动任何 Cookie。文案固定，不含 Origin 原文。 */
function csrfRejectedResponse(): Response {
  return new Response(
    errorPage({
      title: '请求被拒绝',
      message: CSRF_REJECTED_BODY,
      hint: '如果是你刚在本控制台点了按钮，请刷新页面后重试。',
    }),
    {
      status: 403,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      },
    },
  )
}

/** 取请求的 `Origin` 头（缺失返回 undefined）。 */
export function readOrigin(req: { header(name: string): string | undefined }): string | undefined {
  const origin = req.header('origin')
  return origin === undefined || origin === '' ? undefined : origin
}

/**
 * 归一化 origin 字符串：`协议//小写主机名[:端口]`，去掉 FQDN 尾点、去掉默认端口。
 *
 * 存在的意义：生产环境里 `new URL(request.url).origin` 与浏览器 `Origin` 头可能因为
 * **主机名大小写、尾点（`host.` 与 `host` 等价）、显式默认端口（`:443`）** 而字符串不等，
 * 逐字比较会把同源请求误判成跨站。归一化只消除这些等价写法，**不做任何前缀/后缀匹配**，
 * 故 `https://cf-hub.test.evil.example` 归一化后仍不等于 `https://cf-hub.test`。
 * 无法解析（含 `Origin: null`）返回 null。
 */
export function normalizeOrigin(value: string): string | null {
  try {
    const u = new URL(value)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    const host = u.hostname.toLowerCase().replace(/\.+$/, '')
    const isDefaultPort =
      u.port === '' || (u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')
    return `${u.protocol}//${host}${isDefaultPort ? '' : `:${u.port}`}`
  } catch {
    return null
  }
}

/**
 * 请求是否同源。
 *
 * 两侧都先 `normalizeOrigin` 再比（见该函数的说明）；任一侧无法解析即判不同源。
 * `expectedOrigin` 由调用方从 `new URL(request.url).origin` 取（`index.ts` 传入）。
 */
export function isSameOrigin(origin: string | undefined, expectedOrigin: string): boolean {
  if (origin === undefined) return false
  const actual = normalizeOrigin(origin)
  if (actual === null) return false
  return actual === normalizeOrigin(expectedOrigin)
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
 * 可接受的期望源列表：
 * 1. `request.url` 的源；
 * 2. **Host 头**拼出的源（协议取自 `request.url`）；
 * 3. **Host + `X-Forwarded-Proto`** 拼出的源（若两者都在）。
 *
 * 2 针对 `request.url` 主机名被部署环境改写的情况；3 针对**自定义域名 + 非严格 TLS**
 * （如 Flexible SSL：边缘到 Worker 走 http，浏览器到边缘走 https）——此时 `request.url`
 * 是 `http://…` 而浏览器 `Origin` 是 `https://…`，逐字比较必然不等。
 * `Host` 与 `X-Forwarded-Proto` 都由 Cloudflare 边缘按真实请求填、客户端无法伪造
 * （Host 是禁止头；`X-Forwarded-Proto` 由边缘覆写），故不构成放行口子。
 */
export function acceptableOrigins(
  expectedOrigin: string,
  host: string | undefined,
  forwardedProto?: string,
): string[] {
  const sep = expectedOrigin.indexOf('://')
  const protocol = sep === -1 ? '' : expectedOrigin.slice(0, sep + 3)
  const origins = [expectedOrigin]
  if (host !== undefined && protocol !== '') origins.push(`${protocol}${host}`)
  if (host !== undefined && forwardedProto !== undefined && forwardedProto !== '') {
    origins.push(`${forwardedProto}://${host}`)
  }
  return origins
}

/**
 * 构造 CSRF 中间件：变更请求校验 Origin，不匹配/缺失即 403。
 *
 * 放行条件（任一成立）：
 * 1. `Origin` 归一化后命中 `acceptableOrigins`（`request.url` 的源 + Host 头兜底）；
 * 2. **`Sec-Fetch-Site: same-origin`**——浏览器在发起同源请求时自填的禁止头
 *    （`Sec-Fetch-*` 属于 forbidden header names，页面脚本无法设置或伪造）。
 *    这一条兜住两类现实情况：某些浏览器/代理不发 `Origin`；以及 `request.url`
 *    的主机名被部署环境改写、与浏览器实际访问的主机名不一致。
 *    注意只认 `same-origin`：`same-site` 是「同一注册域但不同源」，仍属跨源，必须拒。
 *
 * 只读方法直接放行（页面 GET 不受影响）。
 */
export function csrfProtect(options: CsrfProtectOptions) {
  const { expectedOrigin } = options
  return createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
    if (!MUTATING_METHODS.has(c.req.method)) return next()
    const origin = readOrigin(c.req)
    const accepted = acceptableOrigins(
      expectedOrigin,
      c.req.header('host'),
      c.req.header('x-forwarded-proto'),
    )
    if (accepted.some((expected) => isSameOrigin(origin, expected))) return next()
    // 浏览器自证同源（禁止头，脚本伪造不了）。
    if (c.req.header('sec-fetch-site') === 'same-origin') return next()

    // 拒绝原因只进服务端日志（操作员可见），**不进响应体**：响应体是固定串，不含
    // Origin 原文（防回显）。日志里也只有原因分类与路径，不打印 Origin/Host 的值。
    const reason = origin === undefined ? 'origin_missing' : 'origin_mismatch'
    console.warn(`csrf_reject reason=${reason} method=${c.req.method} path=${c.req.path}`)
    return csrfRejectedResponse()
  })
}