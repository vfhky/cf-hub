/**
 * CF API 错误分类（spec §8；plan Task 11）。
 *
 * **能力探测走推断，不走查询**（spec §8）：`GET /user/tokens/verify` 只返回 status
 * 与 id，不含 scopes；读它还要用户级 `API Tokens Read`，账号级 `Zone:Write` 凭据
 * 拿不到。故这里把 CF 的响应按状态码/错误码归类，调用方（Task 12/13）据此把
 * `missing_scope` 记账到 `accounts` 并在 UI 提示"该账号 Token 缺某权限"。
 *
 * 不变量：
 * - 错误对象**不含响应体、不含 Token 明文、不含请求头**（A1）：消息是固定串 + 状态码。
 * - 响应体只在这里被解析一次，解析结果不往外传（`CfError` 只带 `kind`/`status`）。
 */

/** 错误分类。`missing_scope` 会被调用方记账到 `accounts.scopes`。 */
export type CfErrorKind = 'missing_scope' | 'rate_limited' | 'other'

/** CF 的"无权限访问该资源"错误码（spec §8 点名的 9109）。 */
const CODE_MISSING_SCOPE = 9109

/**
 * 从响应体里取 CF 错误码。
 *
 * CF 的错误码有两种形态：顶层 `{"code":9109}`，或 `errors:[{"code":9109}]`。
 * 解析失败（HTML 错误页、空体）返回 `null`——**不抛**：分类不该因为"响应体不是
 * JSON"而崩掉，403 本身就是权限信号。
 */
function extractCode(body: string): number | null {
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== 'object' || parsed === null) return null
    const record = parsed as { code?: unknown; errors?: unknown }
    if (typeof record.code === 'number') return record.code
    if (Array.isArray(record.errors)) {
      for (const item of record.errors) {
        if (typeof item === 'object' && item !== null) {
          const code = (item as { code?: unknown }).code
          if (typeof code === 'number') return code
        }
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * 按 HTTP 状态与 CF 错误码分类。
 *
 * - 403 一律 `missing_scope`：CF 用 403 表达"Token 无权限"，响应体解析不出来也不
 *   降级成 `other`（降级会让缺权限的账号显示成"未知错误"，最难排查）。
 * - 9109 优先于状态码：该码明确是"无权访问资源"，即使包在 400 里也是缺权限。
 * - 429 是限流，与权限无关，单独归类（调用方可退避重试而不是去改 Token）。
 */
export function classifyError(status: number, body: string): CfErrorKind {
  if (status === 403) return 'missing_scope'
  if (extractCode(body) === CODE_MISSING_SCOPE) return 'missing_scope'
  if (status === 429) return 'rate_limited'
  return 'other'
}

/**
 * CF 调用失败。
 *
 * 消息是固定串 + 状态码，**绝不含响应体、请求头、Token 明文**；`cause` 由调用方
 * 决定是否挂（挂也要保证 cause 链干净，见 `client.ts`）。
 */
export class CfError extends Error {
  /** 错误分类（spec §8）。 */
  readonly kind: CfErrorKind
  /** HTTP 状态码；网络层失败（没拿到响应）时为 `null`。 */
  readonly status: number | null

  constructor(kind: CfErrorKind, status: number | null) {
    super(`CF 请求失败（${status ?? 'no-response'}）: ${kind}`)
    this.name = 'CfError'
    this.kind = kind
    this.status = status
  }
}

/**
 * 把 `cfRequest` 返回的非 2xx `Response` 变成 `CfError`。
 *
 * 响应体在这里读一次用于分类，之后不再外传（`CfError` 不含它）。
 */
export async function cfErrorFromResponse(res: Response): Promise<CfError> {
  let body = ''
  try {
    body = await res.text()
  } catch {
    // 读不出响应体就按空体分类：403 仍是 missing_scope（见 classifyError）。
    body = ''
  }
  return new CfError(classifyError(res.status, body), res.status)
}

/**
 * `cfRequest` 的失败判定：`response.ok` 为假即失败。
 *
 * 单独导出是为了让调用方（Task 12/13）与测试用**同一个**判定，而不是各自写
 * `res.status >= 400`（`ok` 的边界是 200–299，手写比较最容易在 3xx 上分叉）。
 */
export function isCfFailure(res: Response): boolean {
  return !res.ok
}