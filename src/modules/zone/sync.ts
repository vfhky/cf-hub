/** Zone 页只构造待提交语句；完整快照与持久游标由同步服务原子提交。 */
import { parseCfEnvelope } from '../../integrations/cf/response'
import { CfError, cfErrorFromResponse } from '../../integrations/cf/errors'
import { parseOffsetPage, PaginationError } from '../../integrations/cf/pagination'
import { query } from '../../db/client'
import { auditInsertStatement } from '../../services/audit'
import { operationStateStatement, type OperationResult } from '../../services/operation-state'
import { createSyncCursor } from '../../sync/cursor'
import { encodeSyncScope, type SyncScope } from '../../sync/scope'
import type { SyncTaskDef, SyncPageResult, ModuleSyncDeps } from '../types'
import { ZONE_SYNC_TASK_ID, ZONE_SYNC_FAILED_EVENT, ZONE_SYNC_MISSING_SCOPE_EVENT, zoneManifest } from './manifest'
import { joinNs, parseZoneResult, assertZoneAccount, scopeUpdateStatement } from './shared'

const ZONES_PER_PAGE = 50

export function createZoneSync({ db, cfRequest }: ModuleSyncDeps, scope: SyncScope = {}): SyncTaskDef {
  encodeSyncScope(scope)
  if (scope.zoneId !== undefined) throw new Error('Zone列表同步仅支持账号作用域')
  if (!db || typeof db.read !== 'function' || typeof db.prepare !== 'function' || typeof cfRequest !== 'function') throw new Error('同步依赖不可用')
  return {
  taskId: ZONE_SYNC_TASK_ID,
  cache: 'zone',
  scope,
  minimumCfCalls: 1,
  createCursor: async () => {
    if (scope.accountId !== undefined) return createSyncCursor([scope.accountId])
    const accounts = await query<{ id: string }>(db, 'SELECT id FROM accounts ORDER BY id')
    return createSyncCursor(accounts.map(row => row.id))
  },
  runPage: async (rowId, page, budget): Promise<SyncPageResult> => {
    const account = (await query<{ cf_account_id: string }>(db, 'SELECT cf_account_id FROM accounts WHERE id = ?', rowId))[0]
    if (!account) return { status: 'skipped', statements: [], seenIds: [], nextPage: null }
    const now = new Date().toISOString()
    let httpStatus: number | null = null
    try {
      const response = await cfRequest({ rowId, accountId: account.cf_account_id },
        `/zones?${new URLSearchParams({ 'account.id': account.cf_account_id, per_page: String(ZONES_PER_PAGE), page: String(page) })}`, budget)
      if (response instanceof CfError) throw response
      httpStatus = response.status
      if (!response.ok) throw await cfErrorFromResponse(response)
      const envelope = parseCfEnvelope(await response.text(), response.status)
      if (!Array.isArray(envelope.result)) throw new CfError('other', response.status)
      const zones = parseZoneResult(envelope.result)
      assertZoneAccount(zones, account.cf_account_id)
      const proof = parseOffsetPage(envelope.result_info, page, ZONES_PER_PAGE, zones.length)
      const statements = zones.map(zone => db.prepare(`
        INSERT INTO zones (account_id, zone_id, name, status, ns_delegation, assigned_ns,
          expires_at, custom_domain_count, synced_at, paused, visibility) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'seen')
        ON CONFLICT(account_id, zone_id) DO UPDATE SET name = excluded.name, status = excluded.status,
          paused = excluded.paused, ns_delegation = excluded.ns_delegation, assigned_ns = excluded.assigned_ns,
          expires_at = excluded.expires_at, synced_at = excluded.synced_at, visibility = 'seen'
      `).bind(rowId, zone.id, zone.name, zone.status, zone.ns_delegation ?? null, joinNs(zone.name_servers),
        zone.expires_at ?? null, 0, now, zone.paused === null ? null : Number(zone.paused)))
      const completeStatements = [await scopeUpdateStatement(db, rowId, 'ok', now, 'read'), operationStateStatement({
        module: zoneManifest.id, accountId: rowId, operation: 'read',
      }, { result: 'ok', httpStatus, checkedAt: now })]
      return { status: proof.nextPage === null ? 'complete' : 'page', statements, completeStatements,
        seenIds: zones.map(zone => zone.id), nextPage: proof.nextPage, proof, httpStatus }
    } catch (error) {
      if (!(error instanceof CfError) && !(error instanceof PaginationError)) throw error
      const failure: OperationResult = { result: 'failed', kind: error instanceof CfError ? error.kind : 'other',
        stage: httpStatus !== null && httpStatus >= 200 && httpStatus < 300 ? 'validation' : 'upstream',
        httpStatus: httpStatus ?? (error instanceof CfError ? error.status : null), checkedAt: now }
      const statements = [await scopeUpdateStatement(db, rowId, failure.kind!, now, 'read'),
        operationStateStatement({ module: zoneManifest.id, accountId: rowId, operation: 'read' }, failure),
        auditInsertStatement(db, { ts: now, jti: null, account: account.cf_account_id,
          action: failure.kind === 'missing_scope' ? ZONE_SYNC_MISSING_SCOPE_EVENT : ZONE_SYNC_FAILED_EVENT,
          target: null, result: 'failed', request_id: null })]
      return { status: failure.kind === 'missing_scope' || failure.httpStatus === 401 ? 'forbidden'
        : failure.stage === 'validation' ? 'restart' : 'retry', statements, seenIds: [], nextPage: null, failure }
    }
  },
  }
}
