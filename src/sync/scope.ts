/** 作用域编码只定位本地资源，不承担授权；归属由服务端复合查询验证。 */
import { query, type ReadPrepareDb } from '../db/client'

export interface SyncScope {
  accountId?: string
  zoneId?: string
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.trim() === value
}

export function encodeSyncScope(scope: SyncScope = {}): string {
  if (scope.accountId === undefined) {
    if (scope.zoneId !== undefined) throw new Error('无效同步作用域')
    return 'global'
  }
  if (!validId(scope.accountId) || (scope.zoneId !== undefined && !validId(scope.zoneId))) throw new Error('无效同步作用域')
  return JSON.stringify(scope.zoneId === undefined ? [scope.accountId] : [scope.accountId, scope.zoneId])
}

export function decodeSyncScope(key: string): SyncScope {
  if (key === 'global') return {}
  let value: unknown
  try { value = JSON.parse(key) } catch { throw new Error('无效同步作用域') }
  if (!Array.isArray(value) || value.length < 1 || value.length > 2 || !value.every(validId)) throw new Error('无效同步作用域')
  const scope: SyncScope = value.length === 1 ? { accountId: value[0] } : { accountId: value[0], zoneId: value[1] }
  if (encodeSyncScope(scope) !== key) throw new Error('非规范同步作用域')
  return scope
}

/** 定向任务的本地归属必须存在；不从缓存名称或默认第一账号推断目标。 */
export async function assertSyncScope(db: D1Database | ReadPrepareDb, scope: SyncScope = {}, requiresZone = false): Promise<void> {
  encodeSyncScope(scope)
  if (requiresZone && scope.zoneId === undefined) throw new Error('同步需要明确Zone')
  if (scope.accountId === undefined) return
  const rows = scope.zoneId === undefined
    ? await query(db, 'SELECT id FROM accounts WHERE id = ?', scope.accountId)
    : await query(db, `SELECT zones.zone_id FROM zones JOIN accounts ON accounts.id = zones.account_id
      WHERE accounts.id = ? AND zones.zone_id = ?`, scope.accountId, scope.zoneId)
  if (rows.length !== 1) throw new Error('同步目标不存在或归属不符')
}
