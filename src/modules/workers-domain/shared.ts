import type { CfErrorKind } from '../../integrations/cf/errors'
import { parseCfEnvelope } from '../../integrations/cf/response'
import { parseWorkerDomainResult, type CfWorkerDomain } from '../../integrations/cf/resources'
import { CF_SCOPES, computeScopeResult, prepareScopeResult, type ScopeOperation } from '../../integrations/cf/scopes'
import { query, type ReadPrepareDb, type SqlStatement } from '../../db/client'
export { MISSING_SCOPE_PREFIX, missingScopeEntry, parseScopes, capabilityNote } from '../../integrations/cf/scopes'
export { parseWorkerDomainResult, type CfWorkerDomain } from '../../integrations/cf/resources'

export const REQUIRED_SCOPES = CF_SCOPES.workersDomain.write

export function computeScopes(current: string | null, kind: CfErrorKind | 'ok', operation: ScopeOperation = 'write'): string | null {
  return computeScopeResult(current, CF_SCOPES.workersDomain[operation], kind)
}

export function scopeUpdateStatement(db: ReadPrepareDb, rowId: string, kind: CfErrorKind | 'ok', at: string, operation: ScopeOperation = 'write'): Promise<SqlStatement> {
  return prepareScopeResult(db, rowId, CF_SCOPES.workersDomain[operation], kind, at)
}

/** 未使用旧导出保留为语句构造入口，实际提交须交由同步服务。 */
export function recordScopeResult(db: ReadPrepareDb, rowId: string, kind: CfErrorKind | 'ok', at: string): Promise<SqlStatement> {
  return scopeUpdateStatement(db, rowId, kind, at, 'read')
}

/** 使用账号和缓存 Zone 名定位真实 Zone ID，不猜测或跨账号回退。 */
export async function zoneIdForAccount(db: ReadPrepareDb, accountId: string, zoneName: string): Promise<string | null> {
  const rows = await query<{ zone_id: string }>(db, 'SELECT zone_id FROM zones WHERE account_id = ? AND name = ?', accountId, zoneName)
  return rows.length === 1 && rows[0].zone_id !== '' ? rows[0].zone_id : null
}

export async function zoneBelongsToAccount(db: ReadPrepareDb, accountId: string, zoneName: string): Promise<boolean> {
  return (await zoneIdForAccount(db, accountId, zoneName)) !== null
}

export function parseWorkerDomains(body: string): CfWorkerDomain[] {
  return parseWorkerDomainResult(parseCfEnvelope(body).result)
}
