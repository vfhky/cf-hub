/** 有界只读工作台模型；所有外部筛选值绑定，不能选择SQL表、列或排序表达式。 */
import { query, type ReadPrepareDb, type SqlValue } from '../db/client'
import { WORKSPACE_PAGE_SIZE } from '../config'
import type { AccountRow, ZoneRow, WorkerDomainRow, DnsRecordRow } from './cache-types'
import type { OperationState } from './operation-state'

export interface Page<T> { rows: T[]; total: number; page: number; pageSize: typeof WORKSPACE_PAGE_SIZE }
export interface ResourceFilters { accountId?: string; q?: string; status?: string; page?: number }
export interface SyncFilters { accountId?: string; task?: string; status?: string; page?: number }
export interface AuditFilters { accountId?: string; action?: string; result?: string; page?: number }
export interface AccountOverview extends AccountRow { zoneCount: number; workerDomainCount: number; dnsRecordCount: number }
export interface WorkspaceSyncRun {
  id: string; task: string; scope_key: string; status: string; cursor: string | null;
  started_at: string | null; finished_at: string | null; last_attempt_at: string | null; next_attempt_at: string | null
}
export interface AuditRow { row_id: number; ts: string; account: string | null; action: string; target: string | null; result: string; request_id: string | null }
type Db = D1Database | ReadPrepareDb
export class WorkspaceContextError extends Error {
  constructor() { super('目标不存在或归属不符'); this.name = 'WorkspaceContextError' }
}
const ACCOUNT_FIELDS = 'accounts.id, accounts.name, accounts.cf_account_id, accounts.scopes, accounts.scopes_probed_at'
const ACCOUNT_COUNTS = `(SELECT COUNT(*) FROM zones WHERE account_id = accounts.id) AS zoneCount,
  (SELECT COUNT(*) FROM worker_domains WHERE account_id = accounts.id) AS workerDomainCount,
  (SELECT COUNT(*) FROM dns_records WHERE account_id = accounts.id) AS dnsRecordCount`

export function submittedAccountId(submitted: unknown, urlAccount?: string): string | null {
  if (typeof submitted !== 'string' || submitted === '' || (urlAccount !== undefined && urlAccount !== submitted)) return null
  return submitted
}
export function parsePage(value?: string): number {
  const number = Number(value)
  return value !== undefined && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(number) ? number : 1
}
async function pageQuery<T>(db: Db, select: string, from: string, where: string[], args: SqlValue[], order: string, requested = 1): Promise<Page<T>> {
  if (!Number.isSafeInteger(requested) || requested < 1) throw new Error('无效页码')
  const suffix = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`
  const total = (await query<{ total: number }>(db, `SELECT COUNT(*) AS total FROM ${from}${suffix}`, ...args))[0]?.total ?? 0
  const page = Math.min(requested, Math.max(1, Math.ceil(total / WORKSPACE_PAGE_SIZE)))
  const rows = await query<T>(db, `SELECT ${select} FROM ${from}${suffix} ORDER BY ${order} LIMIT ? OFFSET ?`,
    ...args, WORKSPACE_PAGE_SIZE, (page - 1) * WORKSPACE_PAGE_SIZE)
  return { rows, total, page, pageSize: WORKSPACE_PAGE_SIZE }
}
function resourceWhere(filters: ResourceFilters, name: string): { where: string[]; args: SqlValue[] } {
  const where: string[] = [], args: SqlValue[] = []
  if (filters.accountId !== undefined) { where.push('account_id = ?'); args.push(filters.accountId) }
  if (filters.status !== undefined && filters.status !== '') { where.push('status = ?'); args.push(filters.status) }
  if (filters.q !== undefined && filters.q !== '') {
    where.push(`${name} LIKE ? ESCAPE '\\'`)
    args.push(`%${filters.q.replace(/[\\%_]/g, value => `\\${value}`)}%`)
  }
  return { where, args }
}
export function listWorkspaceZones(db: Db, filters: ResourceFilters = {}): Promise<Page<ZoneRow>> {
  const { where, args } = resourceWhere(filters, 'name')
  return pageQuery(db, 'account_id, zone_id, name, status, paused, assigned_ns, visibility', 'zones', where, args,
    'name COLLATE NOCASE, account_id, zone_id', filters.page)
}
export async function loadWorkspaceZone(db: Db, accountId: string | undefined, zoneId: string): Promise<ZoneRow> {
  if (accountId === undefined || accountId === '') throw new WorkspaceContextError()
  const row = (await query<ZoneRow>(db, `SELECT account_id, zone_id, name, status, paused, assigned_ns, visibility
    FROM zones WHERE account_id = ? AND zone_id = ?`, accountId, zoneId))[0]
  if (row === undefined) throw new WorkspaceContextError()
  return row
}
export interface DnsFilters { accountId: string; zoneId: string; q?: string; type?: string; page?: number }
const DNS_FIELDS = 'account_id, zone_id, record_id, type, name, content, ttl, priority, proxied, proxiable, record_json, synced_at'
export function listWorkspaceDnsRecords(db: Db, filters: DnsFilters): Promise<Page<DnsRecordRow>> {
  const where = ['account_id = ?', 'zone_id = ?'], args: SqlValue[] = [filters.accountId, filters.zoneId]
  if (filters.type) { where.push('type = ?'); args.push(filters.type) }
  if (filters.q) { where.push("name LIKE ? ESCAPE '\\'"); args.push(`%${filters.q.replace(/[\\%_]/g, value => `\\${value}`)}%`) }
  return pageQuery(db, DNS_FIELDS, 'dns_records', where, args, 'name COLLATE NOCASE, type, account_id, zone_id, record_id', filters.page)
}
export async function loadWorkspaceDnsRecord(db: Db, accountId: string, zoneId: string, recordId: string): Promise<DnsRecordRow> {
  const row = (await query<DnsRecordRow>(db, `SELECT ${DNS_FIELDS} FROM dns_records WHERE account_id = ? AND zone_id = ? AND record_id = ?`, accountId, zoneId, recordId))[0]
  if (!row) throw new WorkspaceContextError()
  return row
}
export function listWorkspaceWorkerDomains(db: Db, filters: ResourceFilters = {}): Promise<Page<WorkerDomainRow>> {
  const { where, args } = resourceWhere(filters, 'domain')
  return pageQuery(db, 'account_id, domain, domain_id, worker_name, zone, status', 'worker_domains', where, args,
    'domain COLLATE NOCASE, account_id, domain', filters.page)
}
export function listWorkspaceAccounts(db: Db, page = 1, accountId?: string): Promise<Page<AccountOverview>> {
  return pageQuery(db, `${ACCOUNT_FIELDS}, ${ACCOUNT_COUNTS}`, 'accounts', accountId === undefined ? [] : ['accounts.id = ?'],
    accountId === undefined ? [] : [accountId], 'accounts.name COLLATE NOCASE, accounts.id', page)
}
export interface OverviewTotals { accounts: number; zones: number; workerDomains: number; dnsRecords: number }
export async function loadOverviewTotals(db: Db, accountId?: string): Promise<OverviewTotals> {
  const scope = accountId === undefined ? '' : ' WHERE account_id = ?'
  return (await query<OverviewTotals>(db, `SELECT
    (SELECT COUNT(*) FROM accounts${accountId === undefined ? '' : ' WHERE id = ?'}) AS accounts,
    (SELECT COUNT(*) FROM zones${scope}) AS zones,
    (SELECT COUNT(*) FROM worker_domains${scope}) AS workerDomains,
    (SELECT COUNT(*) FROM dns_records${scope}) AS dnsRecords`, ...(accountId === undefined ? [] : [accountId, accountId, accountId, accountId])))[0]!
}
export async function loadAccountOverview(db: Db, accountId: string): Promise<AccountOverview | undefined> {
  return (await query<AccountOverview>(db, `SELECT ${ACCOUNT_FIELDS}, ${ACCOUNT_COUNTS} FROM accounts WHERE accounts.id = ?`, accountId))[0]
}
/** 一页账号加当前目标/资源页归属账号；一次有界查询保留深链接和资源展示名。 */
export async function loadWorkspaceAccounts(db: Db, selected?: string, resourceAccountIds: readonly string[] = []): Promise<AccountRow[]> {
  if (resourceAccountIds.length > WORKSPACE_PAGE_SIZE) throw new Error('账号上下文超出页大小')
  const targets = [...resourceAccountIds, ...(selected === undefined ? [] : [selected])]
  const rows = await query<AccountRow>(db, `SELECT ${ACCOUNT_FIELDS} FROM accounts
    WHERE accounts.id IN (SELECT id FROM accounts ORDER BY name COLLATE NOCASE, id LIMIT ?)
      OR accounts.id IN (SELECT value FROM json_each(?)) ORDER BY accounts.name COLLATE NOCASE, accounts.id`,
    WORKSPACE_PAGE_SIZE, JSON.stringify(targets))
  if (selected !== undefined && !rows.some(row => row.id === selected)) throw new WorkspaceContextError()
  return rows
}
/** 仅读取当前有界账号页的模块级状态；DNS状态须显式指定一个Zone。 */
export function readWorkspaceOperations(db: Db, accountIds: readonly string[], moduleIds: readonly string[], zoneId?: string): Promise<OperationState[]> {
  return query(db, `SELECT module, account_id, scope_id, zone_id, operation, result, kind, stage, http_status, checked_at
    FROM operation_state WHERE account_id IN (SELECT value FROM json_each(?)) AND module IN (SELECT value FROM json_each(?))
      AND ${zoneId === undefined ? "scope_id = ''" : 'zone_id = ?'} ORDER BY account_id, module, scope_id, operation LIMIT ?`,
    JSON.stringify(accountIds), JSON.stringify(moduleIds), ...(zoneId === undefined ? [] : [zoneId]), accountIds.length * moduleIds.length * 2)
}
export function listSyncRuns(db: Db, filters: SyncFilters = {}): Promise<Page<WorkspaceSyncRun>> {
  const where: string[] = [], args: SqlValue[] = []
  if (filters.accountId !== undefined) {
    where.push("CASE WHEN json_valid(scope_key) THEN json_extract(scope_key, '$[0]') END = ?")
    args.push(filters.accountId)
  }
  if (filters.task !== undefined && filters.task !== '') { where.push('task = ?'); args.push(filters.task) }
  if (filters.status !== undefined && filters.status !== '') { where.push('status = ?'); args.push(filters.status) }
  return pageQuery(db, 'id, task, scope_key, status, cursor, started_at, finished_at, last_attempt_at, next_attempt_at', 'sync_runs', where, args,
    'COALESCE(started_at, \'\') DESC, id', filters.page)
}
export function listAudit(db: Db, filters: AuditFilters = {}): Promise<Page<AuditRow>> {
  const where: string[] = [], args: SqlValue[] = []
  if (filters.accountId !== undefined) {
    // 历史account混用两种身份；只做显式展示筛选，不能据此推导缓存归属。
    where.push('account IN (SELECT id FROM accounts WHERE id = ? UNION SELECT cf_account_id FROM accounts WHERE id = ?)')
    args.push(filters.accountId, filters.accountId)
  }
  if (filters.action !== undefined && filters.action !== '') { where.push('action = ?'); args.push(filters.action) }
  if (filters.result !== undefined && filters.result !== '') { where.push('result = ?'); args.push(filters.result) }
  return pageQuery(db, 'rowid AS row_id, ts, account, action, target, result, request_id', 'audit', where, args, 'ts DESC, rowid DESC', filters.page)
}
