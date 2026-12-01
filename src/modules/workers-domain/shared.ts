/**
 * Workers 自定义域模块共享原语（spec §8、§11、C2；plan Task 13）。
 *
 * 能力推断记账与 CF 响应解析与 zone 模块同构（`../zone/shared.ts`），但**权限不同**
 * （本模块声明 `Workers Scripts:Write`），故 `computeScopes` 在这里独立实现、只动
 * 本模块声明的权限的 `missing:` 标记——别的模块记的 missing 不归本模块管。
 *
 * C2 同账号绑定（spec §4）：Workers 自定义域的 Zone 必须与该 Worker 属同一账号，
 * 跨账号绑定平台不允许。`zoneBelongsToAccount` 只读 `zones`（本地 D1，不打 CF）。
 *
 * 约定：本文件**只读 accounts / zones / worker_domains**（`query` / `exec`），写操作
 * 一律经 `runMutation`（spec §9、A3）。这里的 `exec` 只用于同步任务的记账（同步不是
 * 用户变更，无二次确认可走，且必须与 CF 调用同一步完成）；变更路径用
 * `scopeUpdateStatement` 产出语句交给管线事务。
 */

import type { CfErrorKind } from '../../integrations/cf/errors'
import { query } from '../../db/client'

/** 本模块声明需要的 CF 权限（与 manifest 的 `requiresScopes` 一致）。 */
export const REQUIRED_SCOPES = ['Workers Scripts:Write'] as const

/** `accounts.scopes` 里"缺权限"条目的前缀。 */
export const MISSING_SCOPE_PREFIX = 'missing:'

/** 一条缺权限记账：`missing:Workers Scripts:Write`。 */
export function missingScopeEntry(scope: string): string {
  return `${MISSING_SCOPE_PREFIX}${scope}`
}

/** 解析 `accounts.scopes`：逗号分隔的条目数组（空/NULL → 空数组）。 */
export function parseScopes(raw: string | null): string[] {
  if (raw === null || raw.trim() === '') return []
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '')
}

/**
 * 算出记账后的 `scopes` 值（纯函数，便于测试与复用）。
 *
 * - `missing_scope`：把本模块声明的权限并入 `missing:<权限>` 列表（去重）。
 * - 其它失败（`rate_limited` / `other`）：权限标记原样保留（不是权限问题，记成缺
 *   权限会误导用户去改 Token）。
 * - 成功：清除本模块声明的权限的 `missing:` 标记（首次成功即恢复，spec §8）。
 *
 * 只动本模块声明的权限的标记：别的模块记的 missing 不归本模块管。
 */
export function computeScopes(current: string | null, kind: CfErrorKind | 'ok'): string | null {
  const entries = parseScopes(current)
  const mine = new Set(REQUIRED_SCOPES.map((s) => missingScopeEntry(s)))
  let next: string[]
  if (kind === 'missing_scope') {
    next = [...entries.filter((s) => !mine.has(s)), ...mine]
  } else if (kind === 'ok') {
    next = entries.filter((s) => !mine.has(s))
  } else {
    next = entries
  }
  return next.length === 0 ? null : next.join(',')
}

/**
 * 产出 `accounts` 的能力记账 UPDATE 语句（未执行），供**变更管线**用。
 *
 * 变更路径（增/删）必须走 `runMutation`：本函数只 SELECT 当前值（读，允许）并返回
 * 一条待执行的 UPDATE，调用方把它放进 `MutationOutcome.statements`，于是记账与变更、
 * 审计在**同一个 D1 事务**里提交（A3：模块不自行写 D1）。
 *
 * @param probedAt 探测时间（ISO-8601），由调用方给定。
 */
export async function scopeUpdateStatement(
  db: D1Database,
  accountRowId: string,
  kind: CfErrorKind | 'ok',
  probedAt: string,
): Promise<D1PreparedStatement> {
  const rows = await db
    .prepare('SELECT scopes FROM accounts WHERE id = ?')
    .bind(accountRowId)
    .all<{ scopes: string | null }>()
  const next = computeScopes(rows.results[0]?.scopes ?? null, kind)
  return db
    .prepare('UPDATE accounts SET scopes = ?, scopes_probed_at = ? WHERE id = ?')
    .bind(next, probedAt, accountRowId)
}

/**
 * 把一次 CF 调用结果记账到 `accounts`（自动提交）。
 *
 * **只给同步任务用**：同步不是用户变更，没有二次确认可走，记账必须与 CF 调用
 * 同一步完成。变更路径（增/删）改用 `scopeUpdateStatement`，把语句交给
 * `runMutation` 的事务（A3）。
 */
export async function recordScopeResult(
  db: D1Database,
  accountRowId: string,
  kind: CfErrorKind | 'ok',
  probedAt: string,
): Promise<void> {
  const stmt = await scopeUpdateStatement(db, accountRowId, kind, probedAt)
  await stmt.run()
}

/**
 * C2 同账号绑定校验：zone 是否属于该账号（spec §4）。
 *
 * 只读本地 `zones`（页面/同步已缓存，不打 CF）。zone 不存在或属于别的账号都返回
 * `false`——调用方据此拒绝跨账号绑定。
 */
export async function zoneBelongsToAccount(
  db: D1Database,
  accountId: string,
  zoneName: string,
): Promise<boolean> {
  const rows = await query<{ name: string }>(
    db,
    'SELECT name FROM zones WHERE account_id = ? AND name = ?',
    accountId,
    zoneName,
  )
  return rows.length > 0
}

/** CF 响应里本模块关心的一个自定义域。 */
export interface CfWorkerDomain {
  id?: string
  name: string
  zoneName: string | null
  status: string
  workerName: string | null
}

/** 把一条 CF 自定义域记录（`result` 的元素）转成本模块的 `CfWorkerDomain`；无 name 返回 null。 */
function toWorkerDomain(item: unknown): CfWorkerDomain | null {
  if (typeof item !== 'object' || item === null) return null
  const r = item as Record<string, unknown>
  if (typeof r.name !== 'string') return null
  const domain: CfWorkerDomain = {
    name: r.name,
    zoneName: typeof r.zone_name === 'string' ? r.zone_name : null,
    status: typeof r.status === 'string' ? r.status : 'unknown',
    workerName: typeof r.worker_name === 'string' ? r.worker_name : null,
  }
  if (typeof r.id === 'string') domain.id = r.id
  return domain
}

/**
 * 从 CF 响应体里取自定义域列表。
 *
 * CF 的 `result` 通常是数组；个别接口返回对象。两种形状都在这里归一成数组。
 * 解析失败（HTML 错误页、空体）**不抛**：返回空数组（失败路径已由状态码分类处理）。
 */
export function parseWorkerDomains(body: string): CfWorkerDomain[] {
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== 'object' || parsed === null) return []
    const result = (parsed as { result?: unknown }).result
    const items = Array.isArray(result) ? result : [result]
    const out: CfWorkerDomain[] = []
    for (const item of items) {
      const domain = toWorkerDomain(item)
      if (domain !== null) out.push(domain)
    }
    return out
  } catch {
    return []
  }
}

/** 页面展示用的账号能力提示（spec §8 的 UI 落点）。 */
export function capabilityNote(scopes: string | null, probedAt: string | null): string {
  if (probedAt === null || probedAt === '') return '权限未验证'
  const missing = parseScopes(scopes).filter((s) => s.startsWith(MISSING_SCOPE_PREFIX))
  if (missing.length === 0) return '权限正常'
  return `该账号 Token 缺 ${missing.map((s) => s.slice(MISSING_SCOPE_PREFIX.length)).join('、')}，已跳过`
}