import type { SyncCursor } from '../sync/cursor'
import { compileStatement } from '../db/client'
import { commitWithLock } from '../sync/lock'
import type { SyncPageResult } from '../modules/types'

export type SyncCacheTarget = 'zone' | 'workers-domain'
const CACHE_TARGETS = {
  zone: { table: 'zones', id: 'zone_id' },
  'workers-domain': { table: 'worker_domains', id: 'domain_id' },
} as const

/** 页写入、已见集合、账号完成对账及游标推进是一个事务，且先验证租约身份。 */
export async function commitSyncPage(
  db: D1Database,
  runId: string,
  accountRowId: string,
  result: SyncPageResult,
  nextCursor: SyncCursor,
  owner: string,
  cache?: SyncCacheTarget,
): Promise<void> {
  const statements = result.statements.map(value => compileStatement(db, value))
  if (result.seenIds.length > 0) statements.push(db.prepare(`
    INSERT INTO sync_seen (run_id, account_id, resource_id)
    SELECT ?, ?, value FROM json_each(?) WHERE 1 ON CONFLICT DO NOTHING
  `).bind(runId, accountRowId, JSON.stringify([...new Set(result.seenIds)])))
  if (result.status === 'complete' && cache !== undefined) {
    const target = CACHE_TARGETS[cache]
    // 表与列只从编译期白名单选择；未知旧 Domain ID 也应在完整快照后被真实结果替换。
    statements.push(db.prepare(`DELETE FROM ${target.table} WHERE account_id = ? AND NOT EXISTS (
      SELECT 1 FROM sync_seen WHERE run_id = ? AND account_id = ? AND resource_id = ${target.table}.${target.id}
    )`).bind(accountRowId, runId, accountRowId))
  }
  statements.push(db.prepare('UPDATE sync_runs SET cursor = ? WHERE id = ? AND status = ?')
    .bind(JSON.stringify(nextCursor), runId, 'running'))
  await commitWithLock(db, owner, statements)
}

/** 历史终态已见集合分批回收；partial/running 的集合仍是恢复所需事实。 */
export function pruneSyncSeenStatement(db: D1Database): D1PreparedStatement {
  return db.prepare(`DELETE FROM sync_seen WHERE rowid IN (
    SELECT sync_seen.rowid FROM sync_seen JOIN sync_runs ON sync_runs.id = sync_seen.run_id
    WHERE sync_runs.status IN ('ok', 'failed') LIMIT 500
  )`)
}
