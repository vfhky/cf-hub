/** 单Zone offset快照；归属读取和DNS页共同使用调用级预算。 */
import { query } from '../../db/client'
import { parseCfEnvelope } from '../../integrations/cf/response'
import { parseOffsetPage, PaginationError } from '../../integrations/cf/pagination'
import { CfError, cfErrorFromResponse } from '../../integrations/cf/errors'
import { operationStateStatement, type OperationResult } from '../../services/operation-state'
import { auditInsertStatement } from '../../services/audit'
import { createSyncCursor } from '../../sync/cursor'
import { encodeSyncScope, type SyncScope } from '../../sync/scope'
import type { ModuleSyncDeps, SyncPageResult, SyncTaskDef } from '../types'
import { parseDnsRecord, normalizeDnsName, DnsValidationError } from './schema'
import { dnsRecordStatement } from './cache'
import { assertDnsZoneOwnership, DNS_CF_CALLS } from './client'
import { DNS_SYNC_TASK_ID, DNS_SYNC_FAILED_EVENT, DNS_SYNC_MISSING_SCOPE_EVENT, dnsManifest } from './manifest'

const DNS_PER_PAGE = 50
export function createDnsSync(deps: ModuleSyncDeps, scope: SyncScope = {}): SyncTaskDef {
  encodeSyncScope(scope)
  if (!scope.accountId || !scope.zoneId) throw new Error('DNS同步需要明确账号和Zone')
  const { db, cfRequest } = deps
  const accountId = scope.accountId, zoneId = scope.zoneId
  return {
    taskId: DNS_SYNC_TASK_ID, cache: 'dns-records', scope, minimumCfCalls: DNS_CF_CALLS.sync,
    createCursor: async () => createSyncCursor([accountId]),
    runPage: async (rowId, page, budget): Promise<SyncPageResult> => {
      if (rowId !== accountId) throw new Error('DNS同步游标归属不符')
      const account = (await query<{ cf_account_id: string }>(db, `SELECT accounts.cf_account_id FROM accounts
        JOIN zones ON zones.account_id = accounts.id WHERE accounts.id = ? AND zones.zone_id = ?`, rowId, zoneId))[0]
      if (!account) return { status: 'skipped', statements: [], seenIds: [], nextPage: null }
      const now = new Date().toISOString()
      let httpStatus: number | null = null
      try {
        const ref = { rowId, accountId: account.cf_account_id }
        const zone = await assertDnsZoneOwnership(deps, ref, zoneId, budget)
        const response = await cfRequest(ref, `/zones/${encodeURIComponent(zoneId)}/dns_records?${new URLSearchParams({ page: String(page), per_page: String(DNS_PER_PAGE) })}`, budget)
        if (response instanceof CfError) throw response
        httpStatus = response.status
        if (!response.ok) throw await cfErrorFromResponse(response)
        const envelope = parseCfEnvelope(await response.text(), response.status)
        if (!Array.isArray(envelope.result)) throw new CfError('other', response.status)
        const records = envelope.result.map(parseDnsRecord)
        for (const record of records) normalizeDnsName(`${record.name.replace(/\.$/, '')}.`, zone.name)
        if (new Set(records.map(record => record.id)).size !== records.length) throw new DnsValidationError()
        const proof = parseOffsetPage(envelope.result_info, page, DNS_PER_PAGE, records.length)
        return { status: proof.nextPage === null ? 'complete' : 'page', proof, seenIds: records.map(record => record.id), nextPage: proof.nextPage,
          statements: records.map(record => dnsRecordStatement(db, rowId, zoneId, record, now)),
          completeStatements: [operationStateStatement({ module: dnsManifest.id, accountId: rowId, zoneId, operation: 'read' },
            { result: 'ok', checkedAt: now, httpStatus })], httpStatus }
      } catch (error) {
        if (!(error instanceof CfError) && !(error instanceof PaginationError) && !(error instanceof DnsValidationError)) throw error
        const status = httpStatus ?? (error instanceof CfError ? error.status : null)
        const failure: OperationResult = { result: 'failed', kind: error instanceof CfError ? error.kind : 'other',
          stage: status !== null && status >= 200 && status < 300 ? 'validation' : 'upstream', httpStatus: status, checkedAt: now }
        const statements = [operationStateStatement({ module: dnsManifest.id, accountId: rowId, zoneId, operation: 'read' }, failure),
          auditInsertStatement(db, { ts: now, jti: null, account: account.cf_account_id,
            action: failure.kind === 'missing_scope' ? DNS_SYNC_MISSING_SCOPE_EVENT : DNS_SYNC_FAILED_EVENT,
            target: zoneId, result: 'failed', request_id: null })]
        return { status: failure.kind === 'missing_scope' || failure.httpStatus === 401 ? 'forbidden'
          : failure.stage === 'validation' ? 'restart' : 'retry', statements, seenIds: [], nextPage: null, failure }
      }
    },
  }
}
