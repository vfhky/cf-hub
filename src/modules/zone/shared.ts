import type { CfErrorKind } from '../../integrations/cf/errors'
import type { ReadPrepareDb, SqlStatement } from '../../db/client'
import { parseCfEnvelope } from '../../integrations/cf/response'
import { parseZoneResult, type CfZone } from '../../integrations/cf/resources'
import { CF_SCOPES, computeScopeResult, prepareScopeResult, type ScopeOperation } from '../../integrations/cf/scopes'
export { MISSING_SCOPE_PREFIX, missingScopeEntry, parseScopes, capabilityNote } from '../../integrations/cf/scopes'
export { parseZoneResult, assertZoneAccount, type CfZone } from '../../integrations/cf/resources'

export const REQUIRED_SCOPES = CF_SCOPES.zone.write

/** 官方 List Zones 支持的生命周期筛选；响应中的其它状态仍按原值显示。 */
export const ZONE_STATUS_FILTERS = [
  { value: '', label: '全部状态' },
  { value: 'initializing', label: '初始化中（initializing）' },
  { value: 'pending', label: '待激活（pending）' },
  { value: 'active', label: '已激活（active）' },
  { value: 'moved', label: '已迁移（moved）' },
] as const

export function computeScopes(current: string | null, kind: CfErrorKind | 'ok', operation: ScopeOperation = 'write'): string | null {
  return computeScopeResult(current, CF_SCOPES.zone[operation], kind)
}

export function scopeUpdateStatement(db: ReadPrepareDb, rowId: string, kind: CfErrorKind | 'ok', at: string, operation: ScopeOperation = 'write'): Promise<SqlStatement> {
  return prepareScopeResult(db, rowId, CF_SCOPES.zone[operation], kind, at)
}

/** 兼容未使用的旧导出，仅构造读能力记账语句，不再自行提交。 */
export function recordScopeResult(db: ReadPrepareDb, rowId: string, kind: CfErrorKind | 'ok', at: string): Promise<SqlStatement> {
  return scopeUpdateStatement(db, rowId, kind, at, 'read')
}

export function parseZones(body: string): CfZone[] {
  return parseZoneResult(parseCfEnvelope(body).result)
}

export function joinNs(nameServers: string[] | undefined): string | null {
  return nameServers === undefined || nameServers.length === 0 ? null : nameServers.join(',')
}
