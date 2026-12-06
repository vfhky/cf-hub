/** 相同task/scope活动轮次的唯一查找契约；历史终态不充当互斥锁。 */
import { query, type ReadPrepareDb } from '../db/client'
import { encodeSyncScope, type SyncScope } from './scope'

export interface SyncRunRow {
  id: string
  task: string
  scope_key: string
  status: string
  cursor: string | null
  next_attempt_at: string | null
}

export async function readActiveSyncRun(db: D1Database | ReadPrepareDb, taskId: string, scope: SyncScope = {}): Promise<SyncRunRow | undefined> {
  return (await query<SyncRunRow>(db, `SELECT id, task, scope_key, status, cursor, next_attempt_at FROM sync_runs
    WHERE task = ? AND scope_key = ? AND status IN ('partial', 'running') ORDER BY started_at, id LIMIT 1`,
    taskId, encodeSyncScope(scope)))[0]
}
