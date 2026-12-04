/** Zone 页只构造待提交语句；完整对账与持久游标由同步服务原子提交。 */
import { parseCfEnvelope } from '../../integrations/cf/response'
import { CfError, cfErrorFromResponse } from '../../integrations/cf/errors'
import { query } from '../../db/client'
import { auditInsertStatement } from '../../services/audit'
import type { SyncTaskDef, SyncPageResult, ModuleSyncDeps } from '../types'
import { ZONE_SYNC_TASK_ID } from './manifest'
import { joinNs, parseZoneResult, assertZoneAccount, scopeUpdateStatement } from './shared'

const ZONES_PER_PAGE = 50

export function createZoneSync({ db, cfRequest }: ModuleSyncDeps): SyncTaskDef {
  if (!db || typeof db.read !== 'function' || typeof db.prepare !== 'function' || typeof cfRequest !== 'function') throw new Error('同步依赖不可用')
  return {
  taskId: ZONE_SYNC_TASK_ID,
  cache: 'zone',
  createCursor: async () => {
    const accounts = await query<{ id: string }>(db, 'SELECT id FROM accounts ORDER BY id')
    return { version: 1, accounts: accounts.map(row => row.id), accountIndex: 0, page: 1 }
  },
  runPage: async (rowId, page, budget): Promise<SyncPageResult> => {
    const account = (await query<{ cf_account_id: string }>(db, 'SELECT cf_account_id FROM accounts WHERE id = ?', rowId))[0]
    if (!account) return { status: 'complete', statements: [], seenIds: [], nextPage: null }
    const now = new Date().toISOString()
    try {
      const response = await cfRequest({ rowId, accountId: account.cf_account_id },
        `/zones?${new URLSearchParams({ 'account.id': account.cf_account_id, per_page: String(ZONES_PER_PAGE), page: String(page) })}`, budget)
      if (response instanceof CfError) throw response
      if (!response.ok) throw await cfErrorFromResponse(response)
      const envelope = parseCfEnvelope(await response.text(), response.status)
      if (!Array.isArray(envelope.result)) throw new CfError('other', response.status)
      const zones = parseZoneResult(envelope.result)
      if (zones.length > ZONES_PER_PAGE) throw new CfError('other', response.status)
      assertZoneAccount(zones, account.cf_account_id)
      let nextPage: number | null = zones.length === ZONES_PER_PAGE ? page + 1 : null
      if (envelope.result_info !== undefined) {
        if (typeof envelope.result_info !== 'object' || envelope.result_info === null) throw new CfError('other', response.status)
        const info = envelope.result_info as Record<string, unknown>
        for (const field of ['page', 'per_page', 'count', 'total_count', 'total_pages']) {
          if (info[field] !== undefined && (!Number.isSafeInteger(info[field]) || Number(info[field]) < 0)) throw new CfError('other', response.status)
        }
        if ((info.per_page !== undefined && (Number(info.per_page) < 1 || Number(info.per_page) > ZONES_PER_PAGE))
          || (info.page !== undefined && info.page !== page)
          || (info.count !== undefined && info.count !== zones.length)
          || (info.total_count !== undefined && Number(info.total_count) < zones.length)
          || (info.total_pages !== undefined && Number(info.total_pages) <= 1 && info.total_count !== undefined && info.total_count !== zones.length)) throw new CfError('other', response.status)
        if (info.total_pages !== undefined) nextPage = Number(info.total_pages) > page ? page + 1 : null
        else if (info.total_count !== undefined && Number(info.total_count) > (page - 1) * Number(info.per_page ?? ZONES_PER_PAGE) + zones.length) nextPage = page + 1
      }
      const statements = zones.map(zone => db.prepare(`
        INSERT INTO zones (account_id, zone_id, name, status, ns_delegation, assigned_ns,
          expires_at, custom_domain_count, synced_at, paused) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, zone_id) DO UPDATE SET name = excluded.name, status = excluded.status,
          paused = excluded.paused, ns_delegation = excluded.ns_delegation, assigned_ns = excluded.assigned_ns,
          expires_at = excluded.expires_at, synced_at = excluded.synced_at
      `).bind(rowId, zone.id, zone.name, zone.status, zone.ns_delegation ?? null, joinNs(zone.name_servers),
        zone.expires_at ?? null, 0, now, zone.paused === null ? null : Number(zone.paused)))
      statements.push(await scopeUpdateStatement(db, rowId, 'ok', now, 'read'))
      return { status: nextPage === null ? 'complete' : 'page', statements, seenIds: zones.map(zone => zone.id), nextPage }
    } catch (error) {
      if (!(error instanceof CfError)) throw error
      const statements = [await scopeUpdateStatement(db, rowId, error.kind, now, 'read')]
      if (error.kind === 'missing_scope') statements.push(auditInsertStatement(db, {
        ts: now, jti: null, account: account.cf_account_id, action: 'zone.sync_missing_scope', target: null, result: 'failed', request_id: null,
      }))
      return { status: error.kind === 'missing_scope' || error.status === 401 ? 'forbidden' : 'retry', statements, seenIds: [], nextPage: null }
    }
  },
  }
}
