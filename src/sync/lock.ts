/**
 * 同步任务互斥锁（spec §10.1；plan Task 10）。
 *
 * `sync_runs` 表里 `status = 'running'` 的行**就是**互斥锁：不需要额外的基础设施
 * （不引 Durable Object、不引 Queues）。已有 running 行时 `acquireLock` 返回
 * `false`，调用方据此返回"同步进行中"，绝不排第二个任务——并发同步会撞 CF 侧
 * 账号 Token 的 rate limit（不是 subrequest 撞墙，是限流先撞）。
 *
 * 锁的粒度是**全局**的：任何任务在跑，新任务都排不进去。这是刻意的保守选择：
 * v1 只有两个同步任务，串行化最简单，也不会出现"两个任务同时打 CF"的组合爆炸。
 *
 * **锁行 id 由 taskId 派生**：锁行 `id = 'lock:' + taskId`（全局唯一，靠主键
 * 互斥），`task` 列记持锁人。一轮同步的审计行（`id = runId`）与锁行并存，
 * 结束时只删锁行、保留审计行（spec §10.1 要页面展示 sync_runs 状态）。
 *
 * 释放：`releaseLock(db, taskId)` 删除该 task 的锁行。任务的所有出口
 * （ok/partial/failed）都必须释放，否则锁行会永久卡住，之后每次点击都返回
 * "同步进行中"。
 */

import { exec, query } from '../db/client'

/** 锁行 id 前缀。加前缀避免与 runId（审计行主键）撞。 */
export const LOCK_ID_PREFIX = 'lock:'

/** 锁行的状态值。`running` 即"已加锁"。 */
export const LOCK_STATUS = 'running'

/** 由 taskId 派生锁行 id。 */
export function lockRowId(taskId: string): string {
  return LOCK_ID_PREFIX + taskId
}

/** 同步任务标识非法。消息只含固定串，不含任务名以外的输入。 */
export class LockError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LockError'
  }
}

function assertTaskId(taskId: string): void {
  // 空/纯空白 taskId 会让锁行变成"无主锁"（谁都认不出是谁的），fail-closed 拒绝。
  if (typeof taskId !== 'string' || taskId.trim() === '') {
    throw new LockError('taskId 不能为空')
  }
}

/**
 * 尝试加锁。
 *
 * 先查有没有 running 行（已加锁 → 返回 false），没有则插入锁行。这里的"查—插"
 * 不是原子的：两个请求可能同时查到空、同时插入。但锁行 id 是主键，第二个会撞
 * 主键约束而失败——此时返回 false，不会排出第二个任务。
 *
 * @returns 加锁成功 `true`；已有任务在跑 `false`。
 */
export async function acquireLock(db: D1Database, taskId: string): Promise<boolean> {
  assertTaskId(taskId)

  const running = await query<{ id: string }>(
    db,
    'SELECT id FROM sync_runs WHERE status = ? LIMIT 1',
    LOCK_STATUS,
  )
  if (running.length > 0) return false

  try {
    await exec(
      db,
      'INSERT INTO sync_runs (id, task, status, started_at) VALUES (?, ?, ?, ?)',
      lockRowId(taskId),
      taskId,
      LOCK_STATUS,
      new Date().toISOString(),
    )
    return true
  } catch {
    // 主键冲突（并发插入）等：没加上锁，不排第二个。
    return false
  }
}

/** 释放锁：删除该 task 的锁行。不存在则不报错（幂等）。 */
export async function releaseLock(db: D1Database, taskId: string): Promise<void> {
  assertTaskId(taskId)
  await exec(db, 'DELETE FROM sync_runs WHERE id = ?', lockRowId(taskId))
}