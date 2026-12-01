/**
 * 同步任务载体（spec §10、§10.1、C1；plan Task 10）。
 *
 * Worker 没有后台作业运行时，故同步任务只有两个载体：
 * - 手动"同步"按钮 → `ctx.waitUntil(runSync(...))`，立即返回"已排队"页面；
 * - Cron Trigger → `scheduled` 入口，读同一份游标续跑。
 *
 * 两者共用本文件的 `runSync`，故预算、互斥、游标语义完全一致，不分叉。
 *
 * 行布局（`sync_runs`）：
 * - 锁行：`id = GLOBAL_LOCK_ROW_ID`（全局唯一），`status = 'running'`，`task` 记持锁人；
 * - 审计行：`id = runId`，`status` 取 ok/partial/failed，`cursor` 记已处理项数。
 * 两者并存：结束时只删锁行，审计行保留（spec §10.1 要页面展示 sync_runs 状态）。
 *
 * **审计行用 UPSERT**：续跑时 `runId` 往往就是上一轮 `partial` 行的 id（Cron 扫
 * partial 行后原 id 续跑）。若用裸 INSERT 会撞主键 → 被 catch 吞成 `failed` →
 * 该行不再是 partial → Cron 永远扫不到 → 任务被永久卡死。故这里 `INSERT ... ON
 * CONFLICT(id) DO UPDATE`，把已存在的行重置为 running 再跑。
 *
 * 不变量：
 * - 开头 `acquireLock`：已有 running → 返回 `busy`，不覆盖在跑的任务、不写审计行。
 * - 每项工作前检查 `budget.exhausted`：耗尽即中断，标 `partial` 并记已处理游标，
 *   下轮从游标续跑（已处理项不丢、不重复）。
 * - 工作项抛错 → 标 `failed`，游标停在最后一个成功项（失败项不推进游标）。
 * - 全部完成 → 标 `ok`，游标清空（NULL）。
 * - **所有出口都释放锁**（ok/partial/failed），否则锁行卡到陈旧阈值才自愈。
 * - `work` 是**完整列表**，游标是"已处理项数"（从 0 起），runner 从 `work[cursor]`
 *   开始迭代——调用方不得再自行切片（否则双重跳过）。
 */

import { Budget } from '../services/budget'
import { acquireLock, releaseLock } from './lock'
import { exec } from '../db/client'
import type { SyncWorkItem } from '../modules/types'

/** 一个同步工作项：`key` 只用于诊断/游标可读性，`run` 是实际执行体。 */
export type SyncWork = SyncWorkItem

/** 同步任务终态。`busy` 表示没抢到锁（已有任务在跑）。 */
export type SyncStatus = 'ok' | 'partial' | 'failed' | 'busy'

export interface SyncResult {
  status: SyncStatus
  /** 本轮实际处理的工作项数。 */
  processed: number
}

export interface RunSyncOptions {
  /** 对应 `sync_runs.task`（同时是锁行的 `task`）。 */
  taskId: string
  /**
   * 本轮 run id（审计行 `sync_runs.id`）。
   *
   * 续跑时**可以**等于上一轮 partial 行的 id：审计行用 UPSERT 写入，已存在则
   * 重置为 running，不会撞主键。
   */
  runId: string
  /** 本轮预算，来自配置（`Config.SUBREQUEST_BUDGET`）。 */
  budget: Budget
  /**
   * **完整**工作列表（不是从游标切片后的子列表）。
   * runner 从 `work[cursor]` 开始迭代，调用方不得再自行切片。
   */
  work: SyncWork[]
  /** 起始游标（已处理项数）；缺省 0。 */
  cursor?: number
  /** 当前时间（ISO-8601）；缺省 `new Date().toISOString()`。 */
  now?: () => string
  /**
   * **调用方已经持有全局锁**（`acquireLock` 已返回 `true`）。
   *
   * 手动同步路径需要"抢锁"与"跑任务"分离：路由里同步调一次 `acquireLock`（单条
   * D1 语句、无 CF 调用、不花 subrequest 预算）即可判定 busy，然后把**已持有的锁**
   * 交给 `ctx.waitUntil(runSync(...))` 立即返回"已排队"。若 runner 再抢一次，锁是
   * 全局单行主键，第二次必然撞主键 → 返回 `busy` → 任务永远跑不起来。
   *
   * 置 `true` 时 runner **跳过 `acquireLock`**，但 `finally` 里的 `releaseLock`
   * 照常执行——锁的释放责任仍在本函数，所有终态（ok/partial/failed）都释放。
   *
   * 缺省 `false`（Cron 路径）：runner 自己抢锁，行为与既有语义完全一致。
   */
  lockOwned?: boolean
}

/**
 * 跑一轮同步任务。
 *
 * @param db D1 绑定（生产是 `env.DB`）。
 * @param ctx 只需 `waitUntil`（调用方在 waitUntil/Cron 里 await 本函数）。
 */
export async function runSync(
  db: D1Database,
  ctx: { waitUntil: (p: Promise<unknown>) => void },
  options: RunSyncOptions,
): Promise<SyncResult> {
  const now = options.now ?? (() => new Date().toISOString())
  const startCursor = options.cursor ?? 0

  // 1) 互斥：已有 running → 不排第二个（不写审计行、不动别人的锁）。
  //    `lockOwned`（手动同步路径）时调用方已同步抢过锁，这里跳过——否则第二次
  //    acquireLock 必然撞全局锁行的主键，把已经到手的工作伪装成 `busy`。
  //    释放责任不变：`finally` 里的 releaseLock 对所有终态照常执行。
  if (options.lockOwned !== true) {
    const acquired = await acquireLock(db, options.taskId)
    if (!acquired) return { status: 'busy', processed: 0 }
  }

  let processed = 0
  let cursor = startCursor
  let status: SyncStatus = 'ok'

  try {
    // 2) 审计行落 running（与锁行并存，id = runId）。
    //    UPSERT：续跑时 runId 可能已存在（上一轮 partial 行），裸 INSERT 会撞
    //    主键 → 被 catch 吞成 failed → 该行不再是 partial → Cron 永远扫不到。
    await exec(
      db,
      `INSERT INTO sync_runs (id, task, status, cursor, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(id) DO UPDATE SET
         task = excluded.task,
         status = excluded.status,
         cursor = excluded.cursor,
         started_at = excluded.started_at,
         finished_at = NULL`,
      options.runId,
      options.taskId,
      'running',
      String(startCursor),
      now(),
    )

    // 3) 从游标续跑：逐项执行，每项前检查预算。
    for (let i = startCursor; i < options.work.length; i++) {
      if (options.budget.exhausted) {
        // 预算耗尽：中断，游标停在已处理项数（下轮续跑）。
        status = 'partial'
        break
      }
      // 预算传给工作项：C1 要求每项自己 consume（打了几次 CF 就扣几次），
      // runner 不替它扣——不同工作项的 subrequest 数不同，只有工作项自己知道。
      await options.work[i]!.run(options.budget)
      processed += 1
      cursor = i + 1
    }

    // 4) 落终态。
    if (status === 'partial') {
      await exec(
        db,
        'UPDATE sync_runs SET status = ?, cursor = ?, finished_at = ? WHERE id = ?',
        'partial',
        String(cursor),
        now(),
        options.runId,
      )
    } else {
      // ok：游标清空（NULL），表示没有未完成项。
      await exec(
        db,
        'UPDATE sync_runs SET status = ?, cursor = NULL, finished_at = ? WHERE id = ?',
        'ok',
        now(),
        options.runId,
      )
    }
  } catch {
    // 工作项抛错：标 failed，游标停在最后一个成功项（失败项不推进游标）。
    status = 'failed'
    await exec(
      db,
      'UPDATE sync_runs SET status = ?, cursor = ?, finished_at = ? WHERE id = ?',
      'failed',
      String(cursor),
      now(),
      options.runId,
    )
  } finally {
    // 5) 所有出口都释放锁（ok/partial/failed）。
    await releaseLock(db)
  }

  // ctx 只用于满足"同步任务经 waitUntil 承载"的契约；本函数是 async，
  // 调用方 `ctx.waitUntil(runSync(...))` 即把它挂到来源请求的生命周期上。
  void ctx

  return { status, processed }
}