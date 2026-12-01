/**
 * 校验一个**尚未落库**的 CF API Token（spec §7.2）。
 *
 * 与 `client.ts` 的 `cfRequest` 分工不同：那条路径按账号行取密文再解密，要求账号已存在；
 * 本函数用于「添加账号」这一刻——明文 Token 由表单直接给出，还没有行可读。
 *
 * 校验打的是 `GET /zones?per_page=1`（理由见该函数注释）：对用户级与账号级 Token 都适用。
 *
 * 不变量（A1 的落点，spec §7.2）：
 * - 明文只在 `fetch` 的 `Authorization` 头存在的那一瞬；`finally` 里把变量置空（即弃）。
 * - 不缓存、不写日志、不进错误链：抛出的 `TokenVerifyError` 只有固定串 + 状态码，
 *   **不挂 `cause`**——底层 fetch 的错误对象可能带请求头（含明文）。
 * - 任何失败都返回 `ok: false`，绝不"校验不了就当通过"（fail-closed）。
 */

import { CF_API_BASE } from './client'

/** 校验结果。`status` 是 CF 的 HTTP 状态码；网络失败时为 `null`。 */
export interface TokenVerifyResult {
  ok: boolean
  status: number | null
}

/** 校验失败的统一错误。消息是固定串，不含 Token 或其片段。 */
export class TokenVerifyError extends Error {
  constructor() {
    super('Token 校验失败')
    this.name = 'TokenVerifyError'
  }
}

/**
 * 调 CF `GET /zones?per_page=1` 校验 Token 是否可用。
 *
 * **为何不用 `/user/tokens/verify`**：那个接口只认**用户级** API Token，对**账号级
 * Token**（`cfat_` 前缀）一律回 1000 Invalid API Token。`/zones` 两类 Token 都能用，
 * 且验证的正是本控制台实际要用的能力（读 Zone）——顺带能发现「Token 有效但缺
 * Zone:Read」这种问题。
 *
 * 只认 2xx 且响应体 `success` 为真；其余一律 `ok: false`。
 * 网络异常吞掉并返回 `ok: false`（校验不了 = 不放行），不把底层错误往上抛。
 */
export async function verifyToken(token: string): Promise<TokenVerifyResult> {
  let plaintext: string | null = token
  try {
    const res = await fetch(`${CF_API_BASE}/zones?per_page=1`, {
      headers: { authorization: `Bearer ${plaintext}` },
    })
    if (!res.ok) {
      // 状态码只进服务端日志（操作员可见），不进响应体、不含 Token 的任何片段。
      console.warn(`token_verify_fail status=${res.status}`)
      return { ok: false, status: res.status }
    }
    const body = (await res.json().catch(() => null)) as { success?: boolean } | null
    if (body?.success !== true) {
      console.warn('token_verify_fail status=200 success!=true')
    }
    return { ok: body?.success === true, status: res.status }
  } catch {
    // 网络层失败：校验不了即不放行（fail-closed）；底层错误不进错误链。
    console.warn('token_verify_fail status=network_error')
    return { ok: false, status: null }
  } finally {
    // 即弃：明文只在本函数内存活，出作用域前抹掉引用。
    plaintext = null
  }
}