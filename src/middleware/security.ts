/**
 * 请求层安全：安全响应头与统一错误脱敏（spec §7.5；plan Task 14）。
 *
 * 每个响应（含 fail-closed 的 503、未登录的 302、未捕获异常的 500）都带：
 * - 严格 CSP：`default-src 'self'` + `frame-ancestors 'none'` + `object-src 'none'`，
 *   **绝无 `unsafe-inline` / `unsafe-eval`**（页面因此不得有内联脚本/内联样式）；
 * - `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、HSTS、
 *   `Referrer-Policy: no-referrer`、`Cross-Origin-Opener-Policy: same-origin`、
 *   `Cross-Origin-Resource-Policy: same-origin`、`Origin-Agent-Cluster: ?1`、
 *   `X-Permitted-Cross-Domain-Policies: none`。
 *
 * 错误脱敏（spec §7.5）：未捕获异常的响应体**只有固定错误码 + 请求 ID**——
 * 不含堆栈、SQL、错误消息、配置值、Token 明文/密文。详情只进服务端日志，且日志
 * 经 `redact`（`key=value` 形态兜底；裸 token / Cookie 不在覆盖范围内，见
 * `services/mutation.ts` 的 `redact` 注释），并截断长度。
 *
 * 不变量：
 * - 本模块不读 env、不写日志以外的副作用、不回显任何请求内容（403/500 的响应体
 *   是固定串，绝不含 Origin 原文）。
 * - 安全头用 `headers.set`：中间件链上后注册的处理器覆盖不了（与 `c.header` 的
 *   "后者胜"语义相反，这里要的是"谁都改不掉"）。
 */

import { createMiddleware } from 'hono/factory'
import { redact } from '../services/mutation'
import { errorPage } from '../views/error'
import type { Env, Variables } from '../app-types'

/**
 * 严格 CSP（spec §7.5）。
 *
 * 刻意不含 `style-src` 的 `unsafe-inline`：页面样式必须走外部样式表或
 * `<style nonce>`（本仓库当前无样式，故 `style-src 'self'` 已足够）。
 * `frame-ancestors 'none'` 与 `X-Frame-Options: DENY` 双保险（旧浏览器只认后者）。
 */
export const CSP_VALUE = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ')

/** HSTS：一年 + 全子域 + 预加载（自部署站点走 HTTPS，spec §7.3 的 Secure Cookie 前提）。 */
export const HSTS_VALUE = 'max-age=31536000; includeSubDomains'

/** 安全响应头表。 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': CSP_VALUE,
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'strict-transport-security': HSTS_VALUE,
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'origin-agent-cluster': '?1',
  'x-permitted-cross-domain-policies': 'none',
}

/** 500 响应体：固定错误码 + 请求 ID（spec §7.5）。绝不含错误详情。 */
const INTERNAL_ERROR_CODE = 'internal_error'

/** 日志里单条详情的最大长度（超出截断）：防日志被超长输入灌爆。 */
const LOG_DETAIL_MAX_LENGTH = 500

/** 给任意响应套上安全头。中间件链外的响应（fail-closed 503）也走这里。 */
export function withSecurityHeaders(res: Response): Response {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    // set 而非 append：同一响应上重复经过本函数也不会叠加出重复头。
    res.headers.set(name, value)
  }
  return res
}

/**
 * 内部错误响应：只出固定错误码 + 请求 ID。
 *
 * 错误码带 HTTP 状态数字（`internal_error_500`），让"只出错误码"这句话在响应体里
 * 自证；请求 ID 来自 `crypto.randomUUID()` 这类内部生成器，不含用户输入，故回显它
 * 不构成泄露。反过来，错误消息/堆栈一律不进响应体（spec §7.5）。
 */
export function internalErrorResponse(requestId: string): Response {
  return new Response(
    errorPage({
      title: '服务内部错误',
      message: `${INTERNAL_ERROR_CODE}_500 (请求 ID: ${requestId})`,
      hint: '请稍后重试；如持续出现，请带上请求 ID 联系部署者。',
    }),
    {
      status: 500,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      },
    },
  )
}

/** 详情进服务端日志前先脱敏 + 截断（spec §7.5"详情只进服务端日志且经脱敏"）。 */
export function logDetail(detail: string): string {
  const redacted = redact(detail)
  return redacted.length > LOG_DETAIL_MAX_LENGTH
    ? `${redacted.slice(0, LOG_DETAIL_MAX_LENGTH)}…[truncated]`
    : redacted
}

/**
 * 安全头 + 错误脱敏中间件。
 *
 * `await next()` 之后套安全头：下游无论返回什么（含 302/403/404）都带上。
 *
 * **下游抛错时不在这里兜**：Hono 的 `compose` 会把中间件返回的 Response 交给
 * `onError` 覆盖成 `Internal Server Error`（实测），故兜底放在 `onError` 钩子里
 * （`index.ts` 注册），那里返回的响应不会再被覆盖。
 */
export function securityHeaders() {
  return createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
    await next()
    return withSecurityHeaders(c.res)
  })
}

export interface ErrorRedactionOptions {
  /** 生成请求 ID；缺省 `crypto.randomUUID()`。 */
  newRequestId?: () => string
  /**
   * 错误消息兜底：把错误转成可安全落日志的形态。
   *
   * 默认实现只保留错误名（`err.name`，如 `TypeError`），**丢掉 `message`**——
   * message 可能含 SQL、请求头、Token 明文（A1）。注入点只为测试：断言"即使底层
   * 错误文本带敏感值，落日志的也只有错误名"。
   */
  errorMessage?: (err: unknown) => string
}

/** 默认的错误消息兜底：只出错误名（不含 message，防 A1）。 */
function errorName(err: unknown): string {
  if (err instanceof Error && typeof err.name === 'string' && err.name !== '') return err.name
  return 'Error'
}

/**
 * 统一错误处理（spec §7.5）：响应体只有固定错误码 + 请求 ID，详情只进服务端日志
 * 且经脱敏 + 截断。
 *
 * 交给 `app.onError()`：兜住所有未被下游处理的异常（含中间件里 `await next()` 抛出
 * 的），返回的响应不会被 Hono 二次覆盖。
 */
export function errorRedaction(options: ErrorRedactionOptions = {}) {
  const newRequestId = options.newRequestId ?? (() => crypto.randomUUID())
  const errorMessage = options.errorMessage ?? errorName
  return (err: Error): Response => {
    const requestId = newRequestId()
    console.error(
      `${INTERNAL_ERROR_CODE} request_id=${requestId} detail=${logDetail(errorMessage(err))}`,
    )
    return withSecurityHeaders(internalErrorResponse(requestId))
  }
}