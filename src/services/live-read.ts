/** 账号身份与本次读取结果；不读取资源副本或持久化读取状态。 */
import { query, type ReadPrepareDb } from '../db/client'
import { CfError } from '../integrations/cf/errors'
import { CfReadTimeoutError } from '../integrations/cf/read'
import { PaginationError } from '../integrations/cf/pagination'
import type { CfAccount } from '../modules/types'
import { WorkspaceContextError } from './workspace'

export type LiveFailureKind = 'unauthorized' | 'missing_scope' | 'rate_limited' | 'timeout' | 'network' | 'validation' | 'upstream'
export type LiveResult<T> = { status: 'ok'; data: T; queriedAt: string; source: 'live' }
  | { status: 'error'; error: { kind: LiveFailureKind; httpStatus: number | null }; queriedAt: string; source: 'live' }

export async function loadLiveAccount(db: D1Database | ReadPrepareDb, rowId: string | undefined): Promise<CfAccount> {
  if (rowId === undefined || rowId.trim() === '') throw new WorkspaceContextError()
  const row = (await query<{ cf_account_id: string }>(db, 'SELECT cf_account_id FROM accounts WHERE id = ?', rowId))[0]
  if (!row || typeof row.cf_account_id !== 'string' || row.cf_account_id.trim() === '') throw new WorkspaceContextError()
  return { rowId, accountId: row.cf_account_id }
}

/** 仅明确且未被q=0禁用的JSON媒体项启用渐进增强表示。 */
export function acceptsLiveJson(accept?: string): boolean {
  return accept?.split(',').some(item => {
    const [media, ...parameters] = item.split(';').map(value => value.trim().toLowerCase())
    if (media !== 'application/json') return false
    const weights = parameters.filter(value => value.startsWith('q='))
    return weights.length === 0 || (weights.length === 1 && /^q=(?:0(?:\.[0-9]{1,3})?|1(?:\.0{1,3})?)$/.test(weights[0]!) && Number(weights[0]!.slice(2)) > 0)
  }) ?? false
}

export async function captureLive<T>(read: () => Promise<T>): Promise<LiveResult<T>> {
  try {
    const data = await read()
    return { status: 'ok', data, queriedAt: new Date().toISOString(), source: 'live' }
  } catch (error) {
    let kind: LiveFailureKind
    let httpStatus: number | null = null
    if (error instanceof CfReadTimeoutError) kind = 'timeout'
    else if (error instanceof PaginationError) kind = 'validation'
    else if (error instanceof CfError) {
      httpStatus = error.status
      kind = error.status === 401 ? 'unauthorized'
        : error.kind === 'missing_scope' ? 'missing_scope'
        : error.kind === 'rate_limited' ? 'rate_limited'
        : error.status === null ? 'network'
        : error.status >= 200 && error.status < 300 ? 'validation' : 'upstream'
    } else throw error
    return { status: 'error', error: { kind, httpStatus }, queriedAt: new Date().toISOString(), source: 'live' }
  }
}
