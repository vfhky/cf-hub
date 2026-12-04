/** 有限生命周期的同步执行器；恢复依赖 D1 游标，不依赖 waitUntil 或 finally 必定执行。 */
import { Budget } from '../services/budget'
import { acquireLock, releaseLock, commitWithLock } from './lock'
import { query } from '../db/client'
import { readSyncCursor } from './cursor'
import { commitSyncPage, pruneSyncSeenStatement } from '../services/sync-cache'
import type { SyncTaskDef } from '../modules/types'

export const SYNC_STATUS = { ok: 'ok', partial: 'partial', failed: 'failed', busy: 'busy' } as const
export type SyncStatus = typeof SYNC_STATUS[keyof typeof SYNC_STATUS]
export interface SyncResult { status: SyncStatus; processed: number }
export interface RunSyncOptions {
  task: SyncTaskDef
  runId?: string
  budget: Budget
  d1Budget?: Budget
  /** 手动路由已取得的、每调用唯一的拥有者身份；不能用 runId 代替。 */
  lockOwner?: string
}

// 查询轮次/建游标/开始事务/终态/释放；每页最多账号、密文、scope读取、提交，额外预留故障出口。
const START_D1_RESERVE = 6
const PAGE_D1_RESERVE = 7

export async function runSync(
  db: D1Database,
  ctx: { waitUntil: (p: Promise<unknown>) => void },
  options: RunSyncOptions,
): Promise<SyncResult> {
  const owner = options.lockOwner ?? crypto.randomUUID()
  if (options.d1Budget && options.d1Budget.remaining < START_D1_RESERVE) {
    if (options.lockOwner !== undefined && !options.d1Budget.exhausted) await releaseLock(db, owner)
    return { status: 'partial', processed: 0 }
  }
  if (options.lockOwner === undefined && !await acquireLock(db, owner)) return { status: 'busy', processed: 0 }
  let processed = 0
  let status: SyncStatus = 'partial'
  let runId: string | undefined
  let started = false
  try {
    const rows = await query<{ id: string; task: string; status: string; cursor: string | null }>(db,
      options.runId === undefined
        ? "SELECT id, task, status, cursor FROM sync_runs WHERE task = ? AND status IN ('partial', 'running') ORDER BY started_at, id LIMIT 1"
        : 'SELECT id, task, status, cursor FROM sync_runs WHERE id = ?',
      options.runId ?? options.task.taskId)
    const previous = rows[0]
    if (previous && previous.task !== options.task.taskId) return { status: 'failed', processed: 0 }
    if (previous && !['partial', 'running'].includes(previous.status)) return { status: previous.status === 'ok' ? 'ok' : 'failed', processed: 0 }
    runId = previous?.id ?? options.runId ?? crypto.randomUUID()
    const saved = readSyncCursor(previous?.cursor ?? null)
    let cursor = saved ?? await options.task.createCursor()
    await commitWithLock(db, owner, [
      db.prepare(`INSERT INTO sync_runs (id, task, status, cursor, started_at, finished_at)
        VALUES (?, ?, 'running', ?, ?, NULL) ON CONFLICT(id) DO UPDATE SET
        status = 'running', cursor = excluded.cursor, finished_at = NULL`)
        .bind(runId, options.task.taskId, JSON.stringify(cursor), new Date().toISOString()),
      ...(saved === null ? [db.prepare('DELETE FROM sync_seen WHERE run_id = ?').bind(runId)] : []),
    ])
    started = true
    while (cursor.accountIndex < cursor.accounts.length) {
      if (options.budget.exhausted || (options.d1Budget && options.d1Budget.remaining < PAGE_D1_RESERVE + (options.lockOwner === undefined ? 0 : 2))) break
      const accountRowId = cursor.accounts[cursor.accountIndex]!
      const result = await options.task.runPage(accountRowId, cursor.page, options.budget)
      const next = result.status === 'page'
        ? { ...cursor, page: result.nextPage! }
        : result.status === 'complete' ? { ...cursor, accountIndex: cursor.accountIndex + 1, page: 1 } : cursor
      if (result.status === 'page' && (!Number.isSafeInteger(result.nextPage) || result.nextPage! <= cursor.page)) throw new Error('无效分页位置')
      await commitSyncPage(db, runId, accountRowId, result, next, owner, options.task.cache)
      cursor = next
      if (result.status === 'retry' || result.status === 'forbidden') {
        status = result.status === 'forbidden' ? 'failed' : 'partial'
        break
      }
      processed++
    }
    if (cursor.accountIndex === cursor.accounts.length) status = 'ok'
  } catch {
    // 上游畸形、网络与本地提交失败均保留最后已提交页；失去租约时终态提交也必须被拒绝。
    status = 'partial'
  } finally {
    try {
      if (started && runId !== undefined) await commitWithLock(db, owner, [
        db.prepare('UPDATE sync_runs SET status = ?, cursor = CASE WHEN ? = \'ok\' THEN NULL ELSE cursor END, finished_at = ? WHERE id = ?')
          .bind(status, status, new Date().toISOString(), runId),
        pruneSyncSeenStatement(db),
      ])
    } catch { status = 'partial' }
    await releaseLock(db, owner)
  }
  void ctx
  return { status, processed }
}
