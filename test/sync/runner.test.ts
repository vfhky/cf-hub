/**
 * Subrequest 预算 + 同步任务载体 + 互斥锁（spec §10、§10.1、C1；plan Task 10）。
 *
 * 核心不变量：
 * - 预算是**显式受控资源**：`Budget` 从配置值（`Config.SUBREQUEST_BUDGET`）初始化，
 *   `consume(n)` 逐次扣减，`exhausted` 只在额度用尽（remaining === 0）时为真。
 *   额度耗尽必须**中断**同步，把任务标 `partial` 并记下已处理游标，下轮续跑。
 * - 档位来自配置不来自代码：`Budget` 不写死 50，也不按档位分叉。
 * - 同步任务互斥：`sync_runs` 的 `running` 行就是互斥锁。已有 running 时
 *   `acquireLock` 返回 false，绝不排第二个任务（防并发同步撞 CF 侧 rate limit）。
 * - 锁必须可释放：任务结束（ok/partial/failed）后 `running` 行消失，下轮可再排。
 * - Cron 入口 `scheduled` 读同一份游标续跑：构造 `partial` 状态后触发，从游标继续。
 * - fail-closed：缺必需 secret 时 `scheduled` 直接返回，不跑同步、不读 D1、不打 CF。
 *
 * 测试跑在真实 workerd 里（真 D1），`scheduled` 直接调用 Worker 默认导出的
 * handler（`SELF.scheduled` 经 RPC 传 `ScheduledController` 会 DataCloneError，
 * 故不用它）；`env` 与 Worker 同 isolate，测试侧 `env.DB` 与服务端读同一个库。
 */
import { describe, it, expect, beforeEach, inject } from 'vitest'
import { env, applyD1Migrations } from 'cloudflare:test'
import worker from '../../src/index'
import { exec, query } from '../../src/db/client'
import { Budget } from '../../src/services/budget'
import { acquireLock, releaseLock, lockRowId } from '../../src/sync/lock'
import { runSync, type SyncWork } from '../../src/sync/runner'
import type { TestMigration } from '../global-setup'

const migrations = inject('migrations')

/** 测试用假 secret（非真实密钥），只在运行时塞进 env 以通过 fail-closed 校验。 */
const SECRETS: Record<string, string> = {
  SESSION_SECRET: 'test-session-secret-32-bytes-long',
  TOKEN_ENC_KEY: 'test-token-enc-key-32-bytes-placeholder',
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD_HASH: 'test-hash-placeholder',
}

/** 构造一个最小的 ExecutionContext（只用到 waitUntil）。 */
function fakeCtx(): ExecutionContext {
  return { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
}

/** 直接调用 Worker 的 scheduled handler（绕过 fail-closed 的 fetch 路径）。 */
async function triggerScheduled(): Promise<void> {
  const controller = { scheduledTime: Date.now(), cron: '17 * * * *', noRetry: () => {} }
  await worker.scheduled!(controller as unknown as ScheduledController, env, fakeCtx())
}

interface SyncRunRow {
  id: string
  task: string
  status: string
  cursor: string | null
  started_at: string | null
  finished_at: string | null
}

async function runRow(id: string): Promise<SyncRunRow | undefined> {
  const rows = await query<SyncRunRow>(
    env.DB,
    'SELECT id, task, status, cursor, started_at, finished_at FROM sync_runs WHERE id = ?',
    id,
  )
  return rows[0]
}

/** 清空 sync_runs（用例间隔离）。 */
async function clearRuns(): Promise<void> {
  await exec(env.DB, 'DELETE FROM sync_runs')
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  await clearRuns()
  // 注入假 secret：让 index.ts 的 fail-closed 校验通过（default project 默认无 secret）。
  for (const [k, v] of Object.entries(SECRETS)) {
    ;(env as unknown as Record<string, unknown>)[k] = v
  }
})

describe('Budget：显式受控的 subrequest 额度（spec §10、C1）', () => {
  it('初始 remaining 等于档位，exhausted 为 false', () => {
    const budget = new Budget(50)
    expect(budget.remaining).toBe(50)
    expect(budget.exhausted).toBe(false)
  })

  it('consume 逐次扣减，remaining 跟着减', () => {
    const budget = new Budget(3)
    budget.consume(1)
    expect(budget.remaining).toBe(2)
    budget.consume(1)
    expect(budget.remaining).toBe(1)
    expect(budget.exhausted).toBe(false)
  })

  it('额度用尽：exhausted 为 true，remaining 为 0', () => {
    const budget = new Budget(2)
    budget.consume(2)
    expect(budget.remaining).toBe(0)
    expect(budget.exhausted).toBe(true)
  })

  it('单次 consume 超过额度：remaining 夹到 0（不出现负数）', () => {
    const budget = new Budget(2)
    budget.consume(5)
    expect(budget.remaining).toBe(0)
    expect(budget.exhausted).toBe(true)
  })

  it('档位来自配置不来自代码：不同档位各自成立（无写死的 50）', () => {
    expect(new Budget(1000).remaining).toBe(1000)
    expect(new Budget(7).remaining).toBe(7)
  })

  it('非法档位 fail-closed：非正整数一律抛，不静默兜底', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new Budget(bad), String(bad)).toThrow()
    }
  })

  it('非法 consume 量 fail-closed：负数/非整数/NaN 抛，不静默放行', () => {
    for (const bad of [-1, 1.5, Number.NaN]) {
      expect(() => new Budget(10).consume(bad), String(bad)).toThrow()
    }
  })
})

describe('acquireLock：sync_runs 的 running 行做互斥锁（spec §10.1）', () => {
  it('首次 acquire 成功，落一行 running（task 记持锁人）', async () => {
    expect(await acquireLock(env.DB, 'sync1')).toBe(true)
    const row = await runRow(lockRowId('sync1'))
    expect(row!.status).toBe('running')
    expect(row!.task).toBe('sync1')
  })

  it('已有 running 时 acquireLock 返回 false（不排第二个）', async () => {
    await acquireLock(env.DB, 'sync1')
    expect(await acquireLock(env.DB, 'sync2')).toBe(false)
    // 锁行的 task 没被第二个任务覆盖。
    expect((await runRow(lockRowId('sync1')))!.task).toBe('sync1')
    // 第二个任务没有落任何行。
    const rows = await query<{ n: number }>(env.DB, 'SELECT COUNT(*) AS n FROM sync_runs')
    expect(rows[0]!.n).toBe(1)
  })

  it('释放锁后可再 acquire（锁不是永久的）', async () => {
    await acquireLock(env.DB, 'sync1')
    await releaseLock(env.DB, 'sync1')
    expect(await runRow(lockRowId('sync1'))).toBeUndefined()
    expect(await acquireLock(env.DB, 'sync1')).toBe(true)
  })

  it('非 running 状态（partial）不阻塞新 acquire', async () => {
    await acquireLock(env.DB, 'sync1')
    await exec(env.DB, "UPDATE sync_runs SET status = 'partial', cursor = '3' WHERE id = ?", lockRowId('sync1'))
    expect(await acquireLock(env.DB, 'sync2')).toBe(true)
  })

  it('task 为空 fail-closed：抛错而非落一行空任务', async () => {
    for (const bad of ['', '   ']) {
      await expect(acquireLock(env.DB, bad), JSON.stringify(bad)).rejects.toThrow()
    }
    const rows = await query<{ n: number }>(env.DB, 'SELECT COUNT(*) AS n FROM sync_runs')
    expect(rows[0]!.n).toBe(0)
  })
})

describe('runSync：预算耗尽标 partial 留游标（spec §10）', () => {
  it('预算耗尽：标 partial，游标记录已处理项，running 锁释放', async () => {
    // 2 个工作项，预算 1：每项 consume(1)，第 1 项后耗尽 → partial，游标停在 1。
    const budget = new Budget(1)
    const work: SyncWork[] = [
      { key: 'a', run: async () => { budget.consume(1) } },
      { key: 'b', run: async () => { budget.consume(1) } },
    ]
    const result = await runSync(env.DB, fakeCtx(), {
      taskId: 'syncZones',
      runId: 'run_budget',
      budget,
      work,
    })

    expect(result.status).toBe('partial')
    expect(result.processed).toBe(1)
    const row = await runRow('run_budget')
    expect(row!.status).toBe('partial')
    expect(row!.cursor).toBe('1')
    expect(row!.finished_at).not.toBeNull()
    // 锁已释放：可以再起一轮。
    expect(await acquireLock(env.DB, 'syncZones')).toBe(true)
  })

  it('耗尽时不处理剩余项（已处理项不被重复消费）', async () => {
    const processed: string[] = []
    const budget = new Budget(2)
    const work: SyncWork[] = ['a', 'b', 'c'].map((k) => ({
      key: k,
      run: async () => {
        processed.push(k)
        budget.consume(1)
      },
    }))
    const result = await runSync(env.DB, fakeCtx(), {
      taskId: 'syncZones',
      runId: 'run_budget2',
      budget,
      work,
    })

    expect(result.status).toBe('partial')
    expect(processed).toEqual(['a', 'b'])
  })

  it('预算充足：全部处理完标 ok，游标清空', async () => {
    const work: SyncWork[] = [
      { key: 'a', run: async () => {} },
      { key: 'b', run: async () => {} },
    ]
    const result = await runSync(env.DB, fakeCtx(), {
      taskId: 'syncZones',
      runId: 'run_ok',
      budget: new Budget(50),
      work,
    })

    expect(result.status).toBe('ok')
    expect(result.processed).toBe(2)
    const row = await runRow('run_ok')
    expect(row!.status).toBe('ok')
    expect(row!.cursor).toBeNull()
  })

  it('已有 running 时不启动：返回 busy，不覆盖在跑的任务', async () => {
    await acquireLock(env.DB, 'syncZones') // 别人在跑
    const processed: string[] = []
    const work: SyncWork[] = [{ key: 'a', run: async () => { processed.push('a') } }]
    const result = await runSync(env.DB, fakeCtx(), {
      taskId: 'syncZones',
      runId: 'run_busy',
      budget: new Budget(50),
      work,
    })

    expect(result.status).toBe('busy')
    // 关键：一个工作项都没跑（互斥是真互斥，不是只返回 false）。
    expect(processed).toEqual([])
    // 在跑的锁行没被动过（task 仍是 syncZones），busy 的 run 也没落审计行。
    expect((await runRow(lockRowId('syncZones')))!.task).toBe('syncZones')
    expect(await runRow('run_busy')).toBeUndefined()
  })

  it('工作项抛错：标 failed，游标停在最后一个成功项，锁释放', async () => {
    const work: SyncWork[] = [
      { key: 'a', run: async () => {} },
      {
        key: 'b',
        run: async () => {
          throw new Error('boom')
        },
      },
      { key: 'c', run: async () => {} },
    ]
    const result = await runSync(env.DB, fakeCtx(), {
      taskId: 'syncZones',
      runId: 'run_fail',
      budget: new Budget(50),
      work,
    })

    expect(result.status).toBe('failed')
    const row = await runRow('run_fail')
    expect(row!.status).toBe('failed')
    // 游标停在最后一个成功项（a 的下标 0 → 游标 1）；失败项不推进游标。
    expect(row!.cursor).toBe('1')
    expect(await acquireLock(env.DB, 'syncZones')).toBe(true)
  })
})

describe('Cron scheduled：读游标续跑（spec §10.1）', () => {
  it('partial 状态触发 scheduled：从游标继续，跑完标 ok', async () => {
    // 构造 partial：上一轮处理了 2 项（游标 2），剩 2 项。
    await exec(
      env.DB,
      `INSERT INTO sync_runs (id, task, status, cursor, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      'syncZones',
      'syncZones',
      'partial',
      '2',
      new Date().toISOString(),
      new Date().toISOString(),
    )

    const processed: string[] = []
    const work: SyncWork[] = ['w0', 'w1', 'w2', 'w3'].map((k) => ({
      key: k,
      run: async () => {
        processed.push(k)
      },
    }))

    // 让 scheduled 用受控的 work：预算 50，足够跑完剩余 2 项。
    // runId 与 partial 行 id 不同：续跑是新的一轮，审计行另起。
    ;(env as unknown as Record<string, unknown>).__cfHubSyncOverride = {
      taskId: 'syncZones',
      runId: 'syncZones_run2',
      budget: 50,
      work,
    }
    try {
      await triggerScheduled()
    } finally {
      delete (env as unknown as Record<string, unknown>).__cfHubSyncOverride
    }

    // 只处理了游标之后的项（从 2 继续），没有重复处理前 2 项。
    expect(processed).toEqual(['w2', 'w3'])
    // 续跑轮的审计行标 ok、游标清空；旧的 partial 行保留为历史。
    const row = await runRow('syncZones_run2')
    expect(row!.status).toBe('ok')
    expect(row!.cursor).toBeNull()
  })

  it('无 partial 任务时 scheduled 空跑：不建行、不报错', async () => {
    await triggerScheduled()
    const rows = await query<{ n: number }>(env.DB, 'SELECT COUNT(*) AS n FROM sync_runs')
    expect(rows[0]!.n).toBe(0)
  })

  it('fail-closed：缺必需 secret 时 scheduled 不跑同步（不读 D1、不建行）', async () => {
    // 清掉一个必需 secret，模拟未配置。
    delete (env as unknown as Record<string, unknown>).SESSION_SECRET
    await exec(
      env.DB,
      `INSERT INTO sync_runs (id, task, status, cursor)
       VALUES (?, ?, ?, ?)`,
      'syncZones',
      'syncZones',
      'partial',
      '0',
    )
    const processed: string[] = []
    ;(env as unknown as Record<string, unknown>).__cfHubSyncOverride = {
      taskId: 'syncZones',
      budget: 50,
      work: [{ key: 'w0', run: async () => { processed.push('w0') } }],
    }
    try {
      await triggerScheduled()
    } finally {
      delete (env as unknown as Record<string, unknown>).__cfHubSyncOverride
    }

    // 没跑任何工作项；partial 行原样保留（没被改成 ok/running）。
    expect(processed).toEqual([])
    expect((await runRow('syncZones'))!.status).toBe('partial')
  })
})