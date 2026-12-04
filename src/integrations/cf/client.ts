/**
 * CF 集成客户端（spec §7.2、§8；plan Task 11）。
 *
 * 唯一的 CF 出口。形状刻意是"解密 → 请求 → 即弃"：
 *
 *   cfRequest(db, key, account, path, budget, init)
 *     → 读 accounts 行拿密文 → decryptToken 得到明文
 *     → fetch(Authorization: Bearer <明文>)
 *     → finally 把明文变量置空（"即弃"）
 *     → 验证 2xx 的业务 envelope 后返回 Response；非 2xx 分类交给调用方
 *
 * 不变量（A1 的落点，spec §7.2）：
 * - 明文**只在发请求那一瞬间存在**：不缓存到模块层（无 memo、无 map）、不写日志、
 *   不进错误链、不回显。本文件没有 `console.*`；抛出的 `CfError` 消息是固定串 +
 *   状态码，且**不挂 `cause`**——底层 fetch 的错误对象可能带请求头（含明文），
 *   挂上去就等于把明文塞进错误链。
 * - 解密失败**不降级、不跳过**：`DecryptError` 原样往上抛，记一条
 *   `token.decrypt_failed` 审计（可能是密钥轮换或篡改，spec §7.2"高声失败并记审计"）。
 *   审计只含账号 id 与固定动作名，不含密文/明文。
 * - 账号行缺失同样高声失败（`CfError('other', null)`）：静默跳过会让"账号被删了"
 *   伪装成"这个账号没有 zone"。
 * - 非 2xx 不抛：调用方（Task 12/13）要拿 `Response` 判 `classifyError` 并记账。
 */

import { decryptToken } from '../../crypto/token'
import { query } from '../../db/client'
import { writeAudit } from '../../services/audit'
import { CfError } from './errors'
import type { Budget } from '../../services/budget'
import { readCfResult } from './response'

/** CF API 基址。 */
export const CF_API_BASE = 'https://api.cloudflare.com/client/v4'

/** 账号行里本模块要读的列（`accounts`，spec §11）。 */
interface AccountRow {
  token_cipher: string
}

/**
 * 调用方给的账号定位信息。
 *
 * **两种 id 各司其职**（Task 15 修复的缺陷）：`rowId` 是 D1 行 id，取密文与解密 AAD
 * 用它；`accountId` 是 `accounts.cf_account_id`，只用于审计。CF API 路径由调用方拼，
 * 拼的必须是 `accountId`——用 `rowId` 拼会让每个调用都打到不存在的账号。
 */
export interface CfAccountRef {
  /** `accounts.id`（取密文、解密 AAD）。 */
  rowId: string
  /** `accounts.cf_account_id`（CF 路径段、审计 `account` 列）。 */
  accountId: string
}

/** 透传给 `fetch` 的初始化项；`headers` 会被本模块追加认证头。 */
export type CfRequestInit = Omit<RequestInit, 'headers'> & {
  headers?: HeadersInit
}

/**
 * 发一次 CF API 请求。
 *
 * @param db D1 绑定（生产是 `env.DB`）；只读 `accounts`。
 * @param key 由 `TOKEN_PASSPHRASE` 派生的 AES-256-GCM 密钥（`getEncKey`）。
 * @param account 账号定位信息。
 * @param path 以 `/` 开头的 API 路径，可带查询串（如 `/zones?per_page=50`）。
 * @param budget 调用及其后台工作共享的 CF HTTP 请求额度。
 * @param init 透传的 fetch 选项（method / body / 额外 header）。
 * @returns 原始 `Response`；**非 2xx 也返回**，调用方用 `classifyError` 分类。
 * @throws {DecryptError} 解密失败（不降级、不跳过；已记 `token.decrypt_failed` 审计）。
 * @throws {CfError} 账号行不存在、网络失败或 2xx 业务响应无效；无明文或 cause。
 * @throws {BudgetError} 额度不足，网络请求不会发出。
 */
export async function cfRequest(
  db: D1Database,
  key: CryptoKey,
  account: CfAccountRef,
  path: string,
  budget: Budget,
  init: CfRequestInit = {},
): Promise<Response> {
  // 1) 取密文。账号行不存在 = 配置/数据不一致，高声失败（不静默跳过账号）。
  const rows = await query<AccountRow>(
    db,
    'SELECT token_cipher FROM accounts WHERE id = ?',
    account.rowId,
  )
  const row = rows[0]
  if (row === undefined) {
    throw new CfError('other', null)
  }

  // 2) 解密。失败不降级、不跳过：记审计后原样抛 DecryptError（spec §7.2）。
  let plaintext: string
  try {
    plaintext = await decryptToken(key, account.rowId, row.token_cipher)
  } catch (err) {
    // 审计只含账号 id 与固定动作名：不含密文、不含明文、不含底层错误。
    await writeAudit(db, {
      jti: null,
      account: account.accountId,
      action: 'token.decrypt_failed',
      target: null,
      result: 'failed',
      request_id: null,
    })
    throw err
  }

  try {
    return await cfRequestWithToken(plaintext, path, budget, init)
  } finally {
    // 4) 即弃：明文变量出作用域前抹掉引用，不留给调用方、不进模块层缓存。
    plaintext = ''
  }
}

/** 已存账号与尚未落库的 Token 共用出口和调用级额度，不缓存明文。 */
export async function cfRequestWithToken(
  token: string,
  path: string,
  budget: Budget,
  init: CfRequestInit = {},
): Promise<Response> {
  budget.consume(1)
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${token}`)
  headers.set('content-type', 'application/json')
  let response: Response
  try {
    response = await fetch(`${CF_API_BASE}${path}`, { ...init, headers, redirect: 'manual' })
  } catch {
    throw new CfError('other', null)
  }
  if (response.ok) await readCfResult(response.clone(), value => value)
  return response
}

/** 保留可分类的 CF 失败供能力记账；解密/预算错误仍抛出，不降级。 */
export async function cfRequestResult(
  db: D1Database, key: CryptoKey, account: CfAccountRef, path: string, budget: Budget, init: CfRequestInit = {},
): Promise<Response | CfError> {
  try {
    return await cfRequest(db, key, account, path, budget, init)
  } catch (error) {
    if (error instanceof CfError) return error
    throw error
  }
}