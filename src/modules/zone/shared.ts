/**
 * Zone 模块共享原语（spec §8、§11；plan Task 12）。
 *
 * 两处用得到，故单独成文件而不是各写一份：
 * - **能力推断记账**（spec §8）：403/9109 → `missing_scope` 记到 `accounts` 并缓存
 *   （`scopes` 存 `missing:<权限>` 列表 + `scopes_probed_at` 记探测时间）；首次成功
 *   调用清除标记。UI 据此显示"该账号 Token 缺 X，已跳过"；`scopes_probed_at` 为空
 *   的账号显示"权限未验证"（冷启动盲区可见，spec §8）。
 * - **CF 响应体解析**：只在本文件读一次，解析结果不外传响应体原文（A1）。
 *
 * 约定：本文件**只读 accounts / zones**（`query` / `exec`），写操作一律经
 * `runMutation`（spec §9、A3）。这里的 `exec` 只用于同步任务的记账（同步不是用户
 * 变更，无二次确认可走，且必须与 CF 调用同一步完成）；变更路径用
 * `scopeUpdateStatement` 产出语句交给管线事务。
 */

import type { CfErrorKind } from '../../integrations/cf/errors'

/** 本模块声明需要的 CF 权限（与 manifest 的 `requiresScopes` 一致）。 */
export const REQUIRED_SCOPES = ['Zone:Write'] as const

/** `accounts.scopes` 里"缺权限"条目的前缀。 */
export const MISSING_SCOPE_PREFIX = 'missing:'

/** 一条缺权限记账：`missing:Zone:Write`。 */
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
 * 只动本模块声明的权限的标记：别的模块（Task 13）记的 missing 不归本模块管。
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
 * 变更路径（建/暂停/删）必须走 `runMutation`：本函数只 SELECT 当前值（读，允许）
 * 并返回一条待执行的 UPDATE，调用方把它放进 `MutationOutcome.statements`，于是
 * 记账与变更、审计在**同一个 D1 事务**里提交（A3：模块不自行写 D1）。若 CF 成功
 * 但事务回滚，这条记账也一并回滚——不会出现"变更没落地但标记被改了"。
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
 * 同一步完成。变更路径（建/暂停/删）改用 `scopeUpdateStatement`，把语句交给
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

/** CF 响应里本模块关心的一个 zone。 */
export interface CfZone {
  id: string
  name: string
  status: string
  name_servers?: string[]
  ns_delegation?: string
  expires_at?: string
}

/** 把一条 CF zone 记录（`result` 的元素）转成本模块的 `CfZone`；形状不符返回 null。 */
function toZone(item: unknown): CfZone | null {
  if (typeof item !== 'object' || item === null) return null
  const r = item as Record<string, unknown>
  if (typeof r.id !== 'string' || typeof r.name !== 'string') return null
  const zone: CfZone = {
    id: r.id,
    name: r.name,
    status: typeof r.status === 'string' ? r.status : 'unknown',
  }
  if (Array.isArray(r.name_servers)) {
    zone.name_servers = r.name_servers.filter((ns): ns is string => typeof ns === 'string')
  }
  if (typeof r.ns_delegation === 'string') zone.ns_delegation = r.ns_delegation
  if (typeof r.expires_at === 'string') zone.expires_at = r.expires_at
  return zone
}

/**
 * 从 CF 响应体里取 zone 列表。
 *
 * CF 建 Zone（`POST /zones`）返回**对象**（`result: {...}`），列表（`GET /zones`）
 * 返回**数组**（`result: [...]`）。两种形状都在这里归一成数组，故 NS 解析只有
 * `toZone` 一份实现，不会两处走偏。
 *
 * 解析失败（HTML 错误页、空体、`result` 不是对象/数组）**不抛**：返回空数组。
 * 同步任务不该因为"响应体不是 JSON"而崩掉（失败路径已由状态码分类处理）。
 */
export function parseZones(body: string): CfZone[] {
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== 'object' || parsed === null) return []
    const result = (parsed as { result?: unknown }).result
    const items = Array.isArray(result) ? result : [result]
    const out: CfZone[] = []
    for (const item of items) {
      const zone = toZone(item)
      if (zone !== null) out.push(zone)
    }
    return out
  } catch {
    return []
  }
}

/** `name_servers` 数组 → D1 存的逗号分隔串（空数组 → NULL）。 */
export function joinNs(nameServers: string[] | undefined): string | null {
  if (nameServers === undefined || nameServers.length === 0) return null
  return nameServers.join(',')
}

/** 页面展示用的账号能力提示（spec §8 的 UI 落点）。 */
export function capabilityNote(scopes: string | null, probedAt: string | null): string {
  if (probedAt === null || probedAt === '') return '权限未验证'
  const missing = parseScopes(scopes).filter((s) => s.startsWith(MISSING_SCOPE_PREFIX))
  if (missing.length === 0) return '权限正常'
  return `该账号 Token 缺 ${missing.map((s) => s.slice(MISSING_SCOPE_PREFIX.length)).join('、')}，已跳过`
}