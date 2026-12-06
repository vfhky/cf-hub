/** Workers Domains 依公开 SinglePage 契约读取；响应若显式不完整则不能对账删除。 */
import { parseCfEnvelope } from '../../integrations/cf/response'
import { CfError, cfErrorFromResponse } from '../../integrations/cf/errors'
import { query } from '../../db/client'
import { auditInsertStatement } from '../../services/audit'
import type { SyncTaskDef, SyncPageResult, ModuleSyncDeps } from '../types'
import { WORKER_DOMAIN_SYNC_TASK_ID, WORKER_DOMAIN_SYNC_MISSING_SCOPE_EVENT, WORKER_DOMAIN_SYNC_FAILED_EVENT, workersDomainManifest } from './manifest'
import { operationStateStatement, type OperationResult } from '../../services/operation-state'
import { createSyncCursor } from '../../sync/cursor'
import { encodeSyncScope, type SyncScope } from '../../sync/scope'
import { parseWorkerDomainResult, scopeUpdateStatement } from './shared'

export function createWorkerDomainSync({ db, cfRequest }: ModuleSyncDeps, scope: SyncScope = {}): SyncTaskDef {
  encodeSyncScope(scope)
  if (scope.zoneId !== undefined) throw new Error('Workers域列表同步仅支持账号作用域')
  if (!db || typeof db.read !== 'function' || typeof db.prepare !== 'function' || typeof cfRequest !== 'function') throw new Error('同步依赖不可用')
  return {
  taskId: WORKER_DOMAIN_SYNC_TASK_ID,
  cache: 'workers-domain',
  scope,
  minimumCfCalls: 1,
  createCursor: async () => {
    if (scope.accountId !== undefined) return createSyncCursor([scope.accountId])
    const accounts = await query<{ id: string }>(db, 'SELECT id FROM accounts ORDER BY id')
    return createSyncCursor(accounts.map(row => row.id))
  },
  runPage: async (rowId, _page, budget): Promise<SyncPageResult> => {
    const account = (await query<{ cf_account_id: string }>(db, 'SELECT cf_account_id FROM accounts WHERE id = ?', rowId))[0]
    if (!account) return { status: 'skipped', statements: [], seenIds: [], nextPage: null }
    const now = new Date().toISOString()
    let httpStatus: number | null = null
    try {
      const response = await cfRequest({ rowId, accountId: account.cf_account_id }, `/accounts/${account.cf_account_id}/workers/domains`, budget)
      if (response instanceof CfError) throw response
      httpStatus = response.status
      if (!response.ok) throw await cfErrorFromResponse(response)
      const envelope = parseCfEnvelope(await response.text(), response.status)
      if (!Array.isArray(envelope.result)) throw new CfError('other', response.status)
      const domains = parseWorkerDomainResult(envelope.result)
      if (envelope.result_info !== undefined) {
        if (typeof envelope.result_info !== 'object' || envelope.result_info === null || Array.isArray(envelope.result_info)) throw new CfError('other', response.status)
        const info = envelope.result_info as Record<string, unknown>
        for (const field of ['page', 'count', 'total_count', 'total_pages']) {
          if (info[field] !== undefined && (!Number.isSafeInteger(info[field]) || Number(info[field]) < 0)) throw new CfError('other', response.status)
        }
        if ((info.page !== undefined && info.page !== 1) || Number(info.total_pages ?? 1) > 1
          || Number(info.total_count ?? domains.length) !== domains.length
          || Number(info.count ?? domains.length) !== domains.length) throw new CfError('other', response.status)
      }
      // 单页可能超过 Zone 的50条；JSON集合写入让 batch 语句数固定，不能逐资源自动提交。
      const statements = [db.prepare(`INSERT INTO worker_domains (account_id, domain, worker_name, zone, status, synced_at, domain_id)
        SELECT ?, json_extract(value, '$.name'), json_extract(value, '$.workerName'), json_extract(value, '$.zoneName'),
          json_extract(value, '$.status'), ?, json_extract(value, '$.id') FROM json_each(?) WHERE 1
        ON CONFLICT(account_id, domain) DO UPDATE SET domain_id = excluded.domain_id, worker_name = excluded.worker_name,
          zone = excluded.zone, status = excluded.status, synced_at = excluded.synced_at
      `).bind(rowId, now, JSON.stringify(domains)), await scopeUpdateStatement(db, rowId, 'ok', now, 'read'),
        operationStateStatement({ module: workersDomainManifest.id, accountId: rowId, operation: 'read' },
          { result: 'ok', httpStatus, checkedAt: now })]
      return { status: 'complete', statements, seenIds: domains.map(domain => domain.id), nextPage: null,
        proof: { received: domains.length, total: domains.length, nextPage: null }, httpStatus }
    } catch (error) {
      if (!(error instanceof CfError)) throw error
      const failure: OperationResult = { result: 'failed', kind: error.kind,
        stage: httpStatus !== null && httpStatus >= 200 && httpStatus < 300 ? 'validation' : 'upstream',
        httpStatus: httpStatus ?? error.status, checkedAt: now }
      const statements = [await scopeUpdateStatement(db, rowId, error.kind, now, 'read'),
        operationStateStatement({ module: workersDomainManifest.id, accountId: rowId, operation: 'read' }, failure),
        auditInsertStatement(db, { ts: now, jti: null, account: account.cf_account_id,
          action: error.kind === 'missing_scope' ? WORKER_DOMAIN_SYNC_MISSING_SCOPE_EVENT : WORKER_DOMAIN_SYNC_FAILED_EVENT,
          target: null, result: 'failed', request_id: null })]
      return { status: error.kind === 'missing_scope' || error.status === 401 ? 'forbidden'
        : failure.stage === 'validation' ? 'restart' : 'retry', statements, seenIds: [], nextPage: null, failure }
    }
  },
  }
}
