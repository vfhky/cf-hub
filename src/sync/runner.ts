/** 有限生命周期的同步执行器；恢复依赖 D1 游标，不依赖 waitUntil 或 finally 必定执行。 */
import { Budget } from '../services/budget'
import { acquireLock, releaseLock, commitWithLock } from './lock'
import { query } from '../db/client'
import { readSyncCursor, upgradeSyncCursor, type SnapshotProgress } from './cursor'
import { commitSyncPage, pruneSyncSeenStatement, SnapshotError } from '../services/sync-cache'
import { operationStateStatement } from '../services/operation-state'
import { auditInsertStatement } from '../services/audit'
import { getCacheVersion, CacheChangedError } from '../services/cache-identity'
import { encodeSyncScope, assertSyncScope } from './scope'
import { SYNC_LIMITS } from '../config'
import { readActiveSyncRun, type SyncRunRow } from './run-state'
import type { SyncTaskDef, SyncPageResult } from '../modules/types'

export const SYNC_STATUS = { ok: 'ok', partial: 'partial', failed: 'failed', busy: 'busy', deferred: 'deferred' } as const
export type SyncStatus = typeof SYNC_STATUS[keyof typeof SYNC_STATUS]
export interface SyncResult { status: SyncStatus; processed: number }
export interface RunSyncOptions {
  task: SyncTaskDef
  runId?: string
  budget: Budget
  d1Budget?: Budget
  maxPages?: number
  now?: () => Date
  /** 手动路由已取得的、每调用唯一的拥有者身份；不能用 runId 代替。 */
  lockOwner?: string
}

export async function runSync(
  db: D1Database,
  ctx: { waitUntil: (p: Promise<unknown>) => void },
  options: RunSyncOptions,
): Promise<SyncResult> {
  const now = options.now ?? (() => new Date())
  const minimumCfCalls = options.task.minimumCfCalls ?? 1
  if (!Number.isSafeInteger(minimumCfCalls) || minimumCfCalls < 1
    || (options.maxPages !== undefined && (!Number.isSafeInteger(options.maxPages) || options.maxPages < 1))) throw new Error('无效同步片段限制')
  const scope = options.task.scope ?? {}
  const scopeKey = encodeSyncScope(scope)
  const owner = options.lockOwner ?? crypto.randomUUID()
  if (options.d1Budget && options.d1Budget.remaining < SYNC_LIMITS.startD1) {
    if (options.lockOwner !== undefined && !options.d1Budget.exhausted) await releaseLock(db, owner)
    return { status: 'partial', processed: 0 }
  }
  if (options.lockOwner === undefined && !await acquireLock(db, owner)) return { status: 'busy', processed: 0 }
  let processed = 0
  let status: SyncStatus = 'partial'
  let runId: string | undefined
  let started = false
  try {
    await assertSyncScope(db, scope, options.task.cache === 'dns-records')
    const requested = options.runId === undefined ? undefined : (await query<SyncRunRow>(db,
      'SELECT id, task, scope_key, status, cursor, next_attempt_at FROM sync_runs WHERE id = ?', options.runId))[0]
    if (requested && (requested.task !== options.task.taskId || requested.scope_key !== scopeKey)) return { status: 'failed', processed: 0 }
    const active = await readActiveSyncRun(db, options.task.taskId, scope)
    const previous = active ?? requested
    if (previous && !['partial', 'running'].includes(previous.status)) return { status: previous.status === 'ok' ? 'ok' : 'failed', processed: 0 }
    if (previous?.next_attempt_at && previous.next_attempt_at > now().toISOString()) return { status: 'deferred', processed: 0 }
    runId = previous?.id ?? options.runId ?? crypto.randomUUID()
    const saved = readSyncCursor(previous?.cursor ?? null)
    let cursor = upgradeSyncCursor(saved ?? await options.task.createCursor())
    await commitWithLock(db, owner, [
      db.prepare(`INSERT INTO sync_runs (id, task, scope_key, status, cursor, started_at, finished_at)
        VALUES (?, ?, ?, 'running', ?, ?, NULL) ON CONFLICT(id) DO UPDATE SET
        status = 'running', cursor = excluded.cursor, finished_at = NULL`)
        .bind(runId, options.task.taskId, scopeKey, JSON.stringify(cursor), now().toISOString()),
      ...(saved === null ? [db.prepare('DELETE FROM sync_seen WHERE run_id = ?').bind(runId)]
        : saved.version === 1 && saved.accountIndex < saved.accounts.length
          ? [db.prepare('DELETE FROM sync_seen WHERE run_id = ? AND account_id = ?').bind(runId, saved.accounts[saved.accountIndex]!)] : []),
    ])
    started = true
    let attemptedPages = 0
    while (cursor.accountIndex < cursor.accounts.length) {
      if (options.budget.remaining < minimumCfCalls || (options.maxPages !== undefined && attemptedPages >= options.maxPages)
        || (options.d1Budget && options.d1Budget.remaining < SYNC_LIMITS.pageD1 + SYNC_LIMITS.finishD1 + minimumCfCalls - 1
          + (options.lockOwner === undefined ? 0 : SYNC_LIMITS.manualResponseD1))) break
      attemptedPages++
      const attemptedAt = now().toISOString()
      const retryAt = () => new Date(now().getTime() + SYNC_LIMITS.retrySeconds * 1000).toISOString()
      const accountRowId = cursor.accounts[cursor.accountIndex]!
      let result: SyncPageResult | undefined
      try {
        if (options.task.cache !== undefined) {
          const version = await getCacheVersion(db, { target: options.task.cache, accountId: accountRowId, zoneId: scope.zoneId })
          if ((cursor.snapshot.version === undefined && cursor.page > 1)
            || (cursor.snapshot.version !== undefined && cursor.snapshot.version !== version)) throw new CacheChangedError()
          cursor = { ...cursor, snapshot: { ...cursor.snapshot, version } }
        }
        result = await options.task.runPage(accountRowId, cursor.page, options.budget)
        if (result.status === 'page' && (!Number.isSafeInteger(result.nextPage) || result.nextPage! <= cursor.page)) throw new SnapshotError()
        const snapshot: SnapshotProgress = { ...cursor.snapshot }
        if ((result.status === 'page' || result.status === 'complete') && result.proof !== undefined) {
          if (snapshot.total !== undefined && result.proof.total !== undefined && snapshot.total !== result.proof.total) throw new SnapshotError()
          if (snapshot.totalPages !== undefined && result.proof.totalPages !== undefined && snapshot.totalPages !== result.proof.totalPages) throw new SnapshotError()
          snapshot.totalPages = result.proof.totalPages ?? snapshot.totalPages
          snapshot.received += result.proof.received
          if (!Number.isSafeInteger(snapshot.received)) throw new SnapshotError()
          snapshot.total = result.proof.total ?? snapshot.total
          if (snapshot.total !== undefined && snapshot.received > snapshot.total) throw new SnapshotError()
          // 后页缺省元数据不能丢弃已经冻结的结束声明。
          let complete = result.status === 'complete' || (snapshot.total !== undefined && snapshot.received === snapshot.total)
          if (snapshot.totalPages !== undefined) {
            const emptyFirstPage = snapshot.totalPages === 0 && cursor.page === 1 && snapshot.received === 0
            if (cursor.page > snapshot.totalPages && !emptyFirstPage) throw new SnapshotError()
            complete ||= cursor.page === snapshot.totalPages || emptyFirstPage
            if ((complete && cursor.page < snapshot.totalPages)
              || (cursor.page > 1 && cursor.page === snapshot.totalPages && result.proof.received === 0)) throw new SnapshotError()
          }
          if (complete) result = { ...result, status: 'complete', nextPage: null, proof: { ...result.proof, nextPage: null } }
        }
        const next = result.status === 'page' ? { ...cursor, page: result.nextPage!, snapshot, restartReason: undefined }
          : ['complete', 'forbidden', 'skipped'].includes(result.status)
            ? { ...cursor, accountIndex: cursor.accountIndex + 1, page: 1, restartReason: undefined,
              hadFailures: cursor.hadFailures || result.status === 'forbidden', snapshot: { received: 0 } }
            : result.status === 'restart' ? { ...cursor, page: 1, snapshot: { received: 0 } } : cursor
        await commitSyncPage(db, runId, accountRowId, result, next, owner, options.task.cache, snapshot, scope.zoneId,
          { attemptedAt, nextAttemptAt: result.status === 'retry' || result.status === 'restart' ? retryAt() : null })
        cursor = next
      } catch (error) {
        const invalidSnapshot = error instanceof SnapshotError
        const cacheChanged = error instanceof CacheChangedError
        if (!invalidSnapshot && !cacheChanged && options.task.cache === undefined) throw error
        const checkedAt = now().toISOString()
        const restart: SyncPageResult = { status: invalidSnapshot || cacheChanged ? 'restart' : 'retry', seenIds: [], nextPage: null, statements: [
          ...(options.task.cache === undefined || cacheChanged ? [] : [operationStateStatement({ module: options.task.cache,
            accountId: accountRowId, zoneId: scope.zoneId, operation: 'read' }, { result: 'failed', kind: 'other', stage: invalidSnapshot ? 'validation' : 'local',
            httpStatus: result?.httpStatus ?? null, checkedAt })]),
          auditInsertStatement(db, { ts: checkedAt, jti: null, account: accountRowId,
            action: cacheChanged ? 'sync.cache_changed' : invalidSnapshot ? 'sync.invalid_snapshot' : 'sync.local_failed',
            target: null, result: 'failed', request_id: null }),
        ] }
        const next = invalidSnapshot || cacheChanged ? { ...cursor, page: 1, snapshot: { received: 0 },
          restartReason: cacheChanged ? 'cache_changed' as const : undefined } : cursor
        await commitSyncPage(db, runId, accountRowId, restart, next, owner, options.task.cache, undefined, scope.zoneId,
          { attemptedAt, nextAttemptAt: retryAt() })
        cursor = next
        break
      }
      if (result?.status === 'retry' || result?.status === 'restart') break
      if (result?.status === 'page' || result?.status === 'complete') processed++
    }
    if (cursor.accountIndex === cursor.accounts.length) status = cursor.hadFailures ? 'failed' : 'ok'
  } catch {
    // 上游畸形、网络与本地提交失败均保留最后已提交页；失去租约时终态提交也必须被拒绝。
    status = 'partial'
  } finally {
    try {
      if (started && runId !== undefined) await commitWithLock(db, owner, [
        db.prepare('UPDATE sync_runs SET status = ?, cursor = CASE WHEN ? = \'ok\' THEN NULL ELSE cursor END, finished_at = ? WHERE id = ?')
          .bind(status, status, now().toISOString(), runId),
        pruneSyncSeenStatement(db),
      ])
    } catch { status = 'partial' }
    await releaseLock(db, owner)
  }
  void ctx
  return { status, processed }
}
