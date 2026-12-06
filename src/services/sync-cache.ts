import type { SyncCursor, SnapshotProgress } from '../sync/cursor'
import { compileStatement, query } from '../db/client'
import { commitWithLock } from '../sync/lock'
import type { SyncPageResult } from '../modules/types'
import { CACHE_TARGETS, cacheScopeId, getCacheVersion, cacheVersionGuard, incrementCacheVersion,
  CacheChangedError, type SyncCacheTarget } from './cache-identity'
export type { SyncCacheTarget } from './cache-identity'

export class SnapshotError extends Error {
  constructor() { super('同步快照不完整或已变动') }
}

/** 页写入、已见集合、完整性守卫及游标推进在同一租约事务内提交。 */
export async function commitSyncPage(
  db: D1Database,
  runId: string,
  accountRowId: string,
  result: SyncPageResult,
  nextCursor: SyncCursor,
  owner: string,
  cache?: SyncCacheTarget,
  snapshot?: SnapshotProgress,
  zoneId?: string,
  attempt?: { attemptedAt: string; nextAttemptAt: string | null },
): Promise<void> {
  const successfulPage = result.status === 'page' || result.status === 'complete'
  if (cache !== undefined) cacheScopeId({ target: cache, accountId: accountRowId, zoneId })
  const scope = cache === undefined ? undefined : { target: cache, accountId: accountRowId, zoneId }
  if (successfulPage && scope !== undefined) {
    if (snapshot?.version === undefined || await getCacheVersion(db, scope) !== snapshot.version) throw new CacheChangedError()
  }
  if (successfulPage && cache !== undefined && (result.proof === undefined || snapshot === undefined)) throw new SnapshotError()
  if (successfulPage && result.proof !== undefined) {
    if (!snapshot || result.proof.received !== result.seenIds.length
      || result.proof.nextPage !== result.nextPage
      || (result.status === 'complete' && (result.nextPage !== null || (snapshot.total !== undefined && snapshot.received !== snapshot.total)))) throw new SnapshotError()
    // 前置读用于分类；最终 batch 再检验，不能只相信该次读取。
    const rows = await query<{ seen_count: number }>(db, `SELECT COUNT(*) AS seen_count FROM (
      SELECT resource_id FROM sync_seen WHERE run_id = ? AND account_id = ?
      UNION SELECT value FROM json_each(?)
    )`, runId, accountRowId, JSON.stringify(result.seenIds))
    if (rows[0]?.seen_count !== snapshot.received) throw new SnapshotError()
  }
  const statements = [
    ...(successfulPage && scope !== undefined ? [compileStatement(db, cacheVersionGuard(scope, snapshot!.version!))] : []),
    ...result.statements.map(value => compileStatement(db, value)),
    ...(result.status === 'complete' ? (result.completeStatements ?? []).map(value => compileStatement(db, value)) : []),
  ]
  if (result.status === 'restart') statements.push(db.prepare('DELETE FROM sync_seen WHERE run_id = ? AND account_id = ?').bind(runId, accountRowId))
  if (successfulPage && result.seenIds.length > 0) statements.push(db.prepare(`
    INSERT INTO sync_seen (run_id, account_id, resource_id)
    SELECT ?, ?, value FROM json_each(?) WHERE 1 ON CONFLICT DO NOTHING
  `).bind(runId, accountRowId, JSON.stringify(result.seenIds)))
  if (successfulPage && result.proof !== undefined) statements.push(db.prepare(`SELECT CASE WHEN (
    SELECT COUNT(*) FROM sync_seen WHERE run_id = ? AND account_id = ?
  ) = ? THEN 1 ELSE json('invalid sync snapshot') END`).bind(runId, accountRowId, snapshot!.received))
  if (result.status === 'complete' && cache !== undefined) {
    const target = CACHE_TARGETS[cache]
    if (cache === 'zone') {
      // 列表只证明凭据当前能看到的集合，不证明未见 Zone 已删除。
      statements.push(db.prepare(`UPDATE zones SET visibility = CASE WHEN EXISTS (
        SELECT 1 FROM sync_seen WHERE run_id = ? AND account_id = ? AND resource_id = zones.zone_id
      ) THEN 'seen' ELSE 'unseen' END WHERE account_id = ?`).bind(runId, accountRowId, accountRowId))
    } else {
      statements.push(db.prepare(`DELETE FROM ${target.table} WHERE account_id = ? ${zoneId === undefined ? '' : 'AND zone_id = ?'} AND NOT EXISTS (
        SELECT 1 FROM sync_seen WHERE run_id = ? AND account_id = ? AND resource_id = ${target.table}.${target.id}
      )`).bind(accountRowId, ...(zoneId === undefined ? [] : [zoneId]), runId, accountRowId))
    }
  }
  if (result.status === 'complete' && scope !== undefined) statements.push(compileStatement(db, incrementCacheVersion(scope)))
  statements.push(attempt === undefined
    ? db.prepare('UPDATE sync_runs SET cursor = ? WHERE id = ? AND status = ?').bind(JSON.stringify(nextCursor), runId, 'running')
    : db.prepare('UPDATE sync_runs SET cursor = ?, last_attempt_at = ?, next_attempt_at = ? WHERE id = ? AND status = ?')
      .bind(JSON.stringify(nextCursor), attempt.attemptedAt, attempt.nextAttemptAt, runId, 'running'))
  await commitWithLock(db, owner, statements)
}

/** 历史终态已见集合分批回收；partial/running 的集合仍是恢复所需事实。 */
export function pruneSyncSeenStatement(db: D1Database): D1PreparedStatement {
  return db.prepare(`DELETE FROM sync_seen WHERE rowid IN (
    SELECT sync_seen.rowid FROM sync_seen JOIN sync_runs ON sync_runs.id = sync_seen.run_id
    WHERE sync_runs.status IN ('ok', 'failed') LIMIT 500
  )`)
}
