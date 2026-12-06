/** 本地真实 D1 验证预算、拥有者互斥与持久页游标；Cron 使用生产同一派发路径。 */
import { describe, it, expect, beforeEach, inject } from 'vitest'
import { env, applyD1Migrations } from 'cloudflare:test'
import worker, { runScheduled } from '../../src/index'
import { exec, query } from '../../src/db/client'
import { Budget } from '../../src/services/budget'
import { seedSetup, clearMeta } from '../helpers/seed'
import { acquireLock, releaseLock, GLOBAL_LOCK_ROW_ID, LOCK_STALE_AFTER_SECONDS } from '../../src/sync/lock'
import { runSync } from '../../src/sync/runner'
import { Hono } from 'hono'
import type { ModuleDefinition, SyncTaskDef } from '../../src/modules/types'

const migrations = inject('migrations')
const TOKEN_PASSPHRASE = 'test-passphrase-for-cf-hub-vitest-suite'
const FIXTURE_TASK_ID = '__fixture_sync__'
function fakeCtx(): ExecutionContext {
  return { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
}
async function runRow(id: string) {
  return (await query<{ id: string; task: string; status: string; cursor: string | null; finished_at: string | null }>(env.DB,
    'SELECT id, task, status, cursor, finished_at FROM sync_runs WHERE id = ?', id))[0]
}
async function lockRow() {
  return (await query<{ owner: string; expires_at: number }>(env.DB, 'SELECT owner, expires_at FROM sync_locks WHERE name = ?', GLOBAL_LOCK_ROW_ID))[0]
}
function task(keys: string[], run: (id: string, budget: Budget) => Promise<void> = async () => {}): SyncTaskDef {
  return {
    taskId: FIXTURE_TASK_ID,
    createCursor: async () => ({ version: 1, accounts: keys, accountIndex: 0, page: 1 }),
    runPage: async (id, _page, budget) => {
      await run(id, budget)
      return { status: 'complete', statements: [], seenIds: [], nextPage: null }
    },
  }
}
function fixture(sync: SyncTaskDef): ModuleDefinition {
  return {
    manifest: { id: '__fixture__', prefix: '/fixture', requiresScopes: [], routes: [], auditEvents: [] },
    createRoutes: () => new Hono(),
    createSync: () => sync,
  }
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  await exec(env.DB, 'DELETE FROM sync_locks')
  await exec(env.DB, 'DELETE FROM sync_runs')
  await exec(env.DB, 'DELETE FROM accounts')
  ;(env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE = TOKEN_PASSPHRASE
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: 'admin', password: 'correct horse battery staple', passphrase: TOKEN_PASSPHRASE })
})

describe('Budget：显式受控额度', () => {
  it('初始 remaining 等于配置，exhausted 为 false', () => {
    expect(new Budget(50).remaining).toBe(50)
    expect(new Budget(50).exhausted).toBe(false)
  })
  it('consume 逐次扣减', () => {
    const budget = new Budget(3)
    budget.consume(1)
    expect(budget.remaining).toBe(2)
    budget.consume(1)
    expect(budget.remaining).toBe(1)
    expect(budget.exhausted).toBe(false)
  })
  it('额度用尽后 exhausted 为 true', () => {
    const budget = new Budget(2)
    budget.consume(2)
    expect(budget.remaining).toBe(0)
    expect(budget.exhausted).toBe(true)
  })
  it('超额拒绝且 remaining 不变', () => {
    const budget = new Budget(2)
    expect(() => budget.consume(5)).toThrow()
    expect(budget.remaining).toBe(2)
    expect(budget.exhausted).toBe(false)
  })
  it('不同配置额度有效，不写死档位', () => {
    expect(new Budget(1000).remaining).toBe(1000)
    expect(new Budget(7).remaining).toBe(7)
  })
  it('非法初始额度 fail-closed', () => {
    for (const value of [0, -1, 1.5, NaN, Infinity]) expect(() => new Budget(value)).toThrow()
  })
  it('非法 consume fail-closed', () => {
    for (const value of [-1, 1.5, NaN]) expect(() => new Budget(10).consume(value)).toThrow()
  })
})

describe('独立拥有者租约', () => {
  it('首次 acquire 落锁，不写任务审计', async () => {
    expect(await acquireLock(env.DB, 'owner-a')).toBe(true)
    expect((await lockRow())?.owner).toBe('owner-a')
    expect((await lockRow())?.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000))
    expect(await query(env.DB, 'SELECT id FROM sync_runs')).toHaveLength(0)
  })
  it('已有有效锁拒绝新拥有者，且不覆盖身份', async () => {
    await acquireLock(env.DB, 'owner-a')
    expect(await acquireLock(env.DB, 'owner-b')).toBe(false)
    expect((await lockRow())?.owner).toBe('owner-a')
  })
  it('并发原子互斥，恰好一个拥有者成功', async () => {
    const results = await Promise.all([acquireLock(env.DB, 'owner-a'), acquireLock(env.DB, 'owner-b')])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await query(env.DB, 'SELECT name FROM sync_locks')).toHaveLength(1)
  })
  it('正确拥有者释放后可再次 acquire', async () => {
    await acquireLock(env.DB, 'owner-a')
    await releaseLock(env.DB, 'owner-a')
    expect(await lockRow()).toBeUndefined()
    expect(await acquireLock(env.DB, 'owner-b')).toBe(true)
  })
  it.each(['partial', 'running'])('任务审计 $0 不充当锁，不永久阻塞新拥有者', async status => {
    await exec(env.DB, 'INSERT INTO sync_runs (id, task, status, cursor) VALUES (?, ?, ?, ?)', 'crashed', FIXTURE_TASK_ID, status, '0')
    expect(await acquireLock(env.DB, 'new-owner')).toBe(true)
    expect((await runRow('crashed'))?.cursor).toBe('0')
  })
  it('过期锁被接管，旧拥有者不能释放新锁', async () => {
    await acquireLock(env.DB, 'old-owner')
    await exec(env.DB, 'UPDATE sync_locks SET expires_at = 0')
    expect(await acquireLock(env.DB, 'new-owner')).toBe(true)
    await releaseLock(env.DB, 'old-owner')
    expect(await acquireLock(env.DB, 'third-owner')).toBe(false)
  })
  it('15分钟边界：未到期拒绝，已到期允许接管', async () => {
    expect(await acquireLock(env.DB, 'old-owner', 100)).toBe(true)
    expect(await acquireLock(env.DB, 'new-owner', 100 + LOCK_STALE_AFTER_SECONDS - 1)).toBe(false)
    expect(await acquireLock(env.DB, 'new-owner', 100 + LOCK_STALE_AFTER_SECONDS)).toBe(true)
  })
  it('空拥有者 fail-closed', async () => {
    for (const owner of ['', '   ']) await expect(acquireLock(env.DB, owner)).rejects.toThrow()
    expect(await lockRow()).toBeUndefined()
  })
})

describe('持久页执行器', () => {
  it('手动锁已取得但启动额度不足，也必须按拥有者释放', async () => {
    await acquireLock(env.DB, 'manual-owner')
    expect((await runSync(env.DB, fakeCtx(), { task: task(['a']), budget: new Budget(1), d1Budget: new Budget(1), lockOwner: 'manual-owner' })).status).toBe('partial')
    expect(await acquireLock(env.DB, 'next-owner')).toBe(true)
  })
  it('预算耗尽 partial，记录稳定账号游标并释放锁', async () => {
    const result = await runSync(env.DB, fakeCtx(), { task: task(['a', 'b'], async (_id, budget) => { budget.consume(1) }), runId: 'budget', budget: new Budget(1) })
    expect(result).toEqual({ status: 'partial', processed: 1 })
    const row = (await runRow('budget'))!
    expect(row.status).toBe('partial')
    expect(JSON.parse(row.cursor!)).toEqual({ version: 2, accounts: ['a', 'b'], accountIndex: 1, page: 1,
      hadFailures: false, snapshot: { received: 0 } })
    expect(row.finished_at).not.toBeNull()
    expect(await acquireLock(env.DB, 'next-owner')).toBe(true)
  })
  it('预算耗尽不处理剩余项', async () => {
    const processed: string[] = []
    await runSync(env.DB, fakeCtx(), { task: task(['a', 'b', 'c'], async (id, budget) => { processed.push(id); budget.consume(1) }), budget: new Budget(2) })
    expect(processed).toEqual(['a', 'b'])
  })
  it('全部完成 ok，清空游标', async () => {
    expect(await runSync(env.DB, fakeCtx(), { task: task(['a', 'b']), runId: 'ok-run', budget: new Budget(50) })).toEqual({ status: 'ok', processed: 2 })
    expect((await runRow('ok-run'))?.cursor).toBeNull()
  })
  it('有效锁 busy，不执行页、不覆盖任务', async () => {
    await acquireLock(env.DB, 'other-owner')
    let processed = false
    expect((await runSync(env.DB, fakeCtx(), { task: task(['a'], async () => { processed = true }), runId: 'busy-run', budget: new Budget(50) })).status).toBe('busy')
    expect(processed).toBe(false)
    expect((await lockRow())?.owner).toBe('other-owner')
    expect(await runRow('busy-run')).toBeUndefined()
  })
  it('页异常保留最后成功项的游标为 partial，可恢复并释放锁', async () => {
    const sync = task(['a', 'b', 'c'], async id => { if (id === 'b') throw new Error('test failure') })
    expect((await runSync(env.DB, fakeCtx(), { task: sync, runId: 'failed-page', budget: new Budget(50) })).status).toBe('partial')
    expect(JSON.parse((await runRow('failed-page'))!.cursor!).accountIndex).toBe(1)
    expect(await acquireLock(env.DB, 'next-owner')).toBe(true)
  })
})

describe('Cron 生产派发路径', () => {
  it('partial JSON 从持久位置续跑，并保留轮次ID', async () => {
    await exec(env.DB, 'INSERT INTO sync_runs (id, task, status, cursor) VALUES (?, ?, ?, ?)', 'resume', FIXTURE_TASK_ID, 'partial', '{"version":1,"accounts":["w0","w1","w2","w3"],"accountIndex":2,"page":1}')
    const processed: string[] = []
    await runScheduled(env, fakeCtx(), [fixture(task(['w0', 'w1', 'w2', 'w3'], async id => { processed.push(id) }))])
    expect(processed).toEqual(['w2', 'w3'])
    expect((await runRow('resume'))?.status).toBe('ok')
    expect((await runRow('resume'))?.cursor).toBeNull()
    expect(await lockRow()).toBeUndefined()
  })
  it('真实 handler 空账号也保留两个模块成功保鲜轮次，无CF调用', async () => {
    const controller = { scheduledTime: Date.now(), cron: '17 * * * *', noRetry: () => {} }
    await worker.scheduled!(controller as unknown as ScheduledController, env, fakeCtx())
    expect((await query<{ status: string }>(env.DB, 'SELECT status FROM sync_runs')).map(row => row.status)).toEqual(['ok', 'ok'])
  })
  it('无 partial 也创建新保鲜轮次', async () => {
    await runScheduled(env, fakeCtx(), [fixture(task([]))])
    expect((await query<{ status: string }>(env.DB, 'SELECT status FROM sync_runs')).map(row => row.status)).toEqual(['ok'])
  })
  it('缺必需 secret 不跑同步、不改进度', async () => {
    delete (env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE
    await exec(env.DB, 'INSERT INTO sync_runs (id, task, status, cursor) VALUES (?, ?, ?, ?)', 'pending', FIXTURE_TASK_ID, 'partial', '0')
    let processed = false
    await runScheduled(env, fakeCtx(), [fixture(task(['a'], async () => { processed = true }))])
    expect(processed).toBe(false)
    expect((await runRow('pending'))?.status).toBe('partial')
  })
  it('未注册任务不阻塞注册任务，残留进度不被改写', async () => {
    await exec(env.DB, 'INSERT INTO sync_runs (id, task, status, cursor) VALUES (?, ?, ?, ?)', 'orphan', 'unknown', 'partial', '0')
    await runScheduled(env, fakeCtx(), [fixture(task([]))])
    expect((await runRow('orphan'))?.status).toBe('partial')
    expect(await query(env.DB, "SELECT id FROM sync_runs WHERE status = 'ok'")).toHaveLength(1)
  })
})
