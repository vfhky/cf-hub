/**
 * 同步任务互斥锁（spec §10.1；plan Task 10）。
 *
 * `sync_runs` 表里 `status = 'running'` 的行**就是**互斥锁：不需要额外的基础设施
 * （不引 Durable Object、不引 Queues）。已有 running 行时 `acquireLock` 返回
 * `false`，调用方据此返回"同步进行中"，绝不排第二个任务——并发同步会撞 CF 侧
 * 账号 Token 的 rate limit（不是 subrequest 撞墙，是限流先撞）。
 *
 * **原子性靠单行主键**：锁行 id 是**全局常量** `GLOBAL_LOCK_ROW_ID`，故整个系统
 * 最多只有一行锁。并发的两个 `acquireLock`（哪怕 taskId 不同）都插同一主键，
 * 恰好一个成功、另一个撞主键失败 → 返回 false。这是真原子，不是"先 SELECT 再
 * INSERT"的 TOCTOU（后者只在同 taskId 时才靠主键兜底，不同 taskId 会双插成功）。
 *
 * 锁的粒度是**全局**的：任何任务在跑，新任务都排不进去。这是刻意的保守选择：
 * v1 只有两个同步任务，串行化最简单，也不会出现"两个任务同时打 CF"的组合爆炸。
 *
 * **陈旧锁自愈**：`started_at` 早于 `LOCK_STALE_AFTER_SECONDS` 的 running 行视为
 * 过期（isolate 被回收、waitUntil 被丢、进程崩溃等都会留下无人释放的锁），
 * `acquireLock` 会先删掉它再重新加锁。没有这条规则，一次崩溃就会让之后每次点击
 * 永远返回"同步进行中"。
 *
 * 释放：`releaseLock(db)` 删除全局锁行。任务的所有出口（ok/partial/failed）都必须
 * 释放，否则锁行会一直卡到陈旧阈值（而不是永久）。
 */

import { exec, query } from '../db/client'

/**
 * 全局锁行的固定 id。
 *
 * 加 `lock:` 前缀避免与审计行主键（runId）相撞。全局常量而非按 taskId 派生：
 * 主键约束因此覆盖**所有** taskId 的并发，而不只是同一个 task。
 */
export const GLOBAL_LOCK_ROW_ID = 'lock:global'

/** 锁行的状态值。`running` 即"已加锁"。 */
export const LOCK_STATUS = 'running'

/**
 * 陈旧锁阈值（秒）：`started_at` 早于此值的 running 行视为过期，可被覆盖。
 *
 * 取值权衡：要大于"一轮同步的最长合理耗时"（否则正常长任务会被误判过期、被并发
 * 抢走），又要小到"崩溃后不会卡太久"。15 分钟对 v1 的两个小同步任务足够宽裕。
 */
export const LOCK_STALE_AFTER_SECONDS = 15 * 60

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
 * 先清掉陈旧锁（若有），再查有没有 running 行（已加锁 → 返回 false），没有则插入
 * 全局锁行。并发下两个请求可能同时查到空、同时插入，但锁行 id 是全局常量主键，
 * 第二个会撞主键约束而失败——此时返回 false，不会排出第二个任务。
 *
 * @returns 加锁成功 `true`；已有任务在跑 `false`。
 */
export async function acquireLock(db: D1Database, taskId: string): Promise<boolean> {
  assertTaskId(taskId)

  // 自愈：删掉早于阈值的 running 行（崩溃遗留的锁）。用 started_at 字符串比较
  // （ISO-8601 UTC 可字典序排序）；started_at 为 NULL 的行不比价，保守不删。
  await exec(
    db,
    'DELETE FROM sync_runs WHERE id = ? AND status = ? AND started_at IS NOT NULL AND started_at < ?',
    GLOBAL_LOCK_ROW_ID,
    LOCK_STATUS,
    new Date(Date.now() - LOCK_STALE_AFTER_SECONDS * 1000).toISOString(),
  )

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
      GLOBAL_LOCK_ROW_ID,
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

/** 释放锁：删除全局锁行。不存在则不报错（幂等）。 */
export async function releaseLock(db: D1Database): Promise<void> {
  await exec(db, 'DELETE FROM sync_runs WHERE id = ?', GLOBAL_LOCK_ROW_ID)
}