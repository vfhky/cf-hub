import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import { applyD1Migrations, env } from 'cloudflare:test'
import { Hono } from 'hono'
import { exec, query } from '../../src/db/client'
import { Budget } from '../../src/services/budget'
import { withD1Budget } from '../../src/services/d1-budget'
import { createModuleSyncDeps, createModuleRouteDeps } from '../../src/services/module-deps'
import { legacySyncDefinition } from '../helpers/legacy-sync'
import { runScheduled } from '../../src/index'
import { SYNC_LIMITS } from '../../src/config'
import { encryptToken } from '../../src/crypto/token'
import { getEncKey } from '../../src/services/secrets'
import { clearMeta, seedSetup } from '../helpers/seed'
import { createSyncCursor } from '../../src/sync/cursor'
import { encodeSyncScope, type SyncScope } from '../../src/sync/scope'
import { runSync } from '../../src/sync/runner'
import { createZoneSync } from '../../src/modules/zone/sync'
import type { ModuleDefinition, ModuleSyncDeps, SyncTaskDef, SyncPageResult } from '../../src/modules/types'

const migrations = inject('migrations')
const passphrase = 'fixture-passphrase-for-scheduler-suite'
const ctx = { waitUntil: () => {} }
const clock = '2026-12-05T12:00:00.000Z'
let key: CryptoKey

async function scheduler() {
  const api = await import('../../src/sync/scheduler').catch(() => null)
  expect(api?.runScheduledTasks, '公平调度尚未实现').toBeTypeOf('function')
  if (!api) throw new Error('公平调度尚未实现')
  return api.runScheduledTasks
}
async function seedRun(task: string, scope: SyncScope, options: { id?: string; next?: string; last?: string; page?: number } = {}) {
  const cursor = { ...createSyncCursor([scope.accountId ?? 'a']), page: options.page ?? 1 }
  await exec(env.DB, `INSERT INTO sync_runs (id, task, scope_key, status, cursor, started_at, last_attempt_at, next_attempt_at)
    VALUES (?, ?, ?, 'partial', ?, ?, ?, ?)`, options.id ?? `${task}-${scope.zoneId ?? scope.accountId ?? 'global'}`,
    task, encodeSyncScope(scope), JSON.stringify(cursor), options.last ?? '2026-12-01T00:00:00.000Z', options.last ?? null, options.next ?? null)
}
async function seen() {
  return query<{ action: string; target: string | null }>(env.DB, 'SELECT action, target FROM audit ORDER BY rowid')
}
async function qualify(zone: string, module = 'fixture-dns') {
  await exec(env.DB, `INSERT INTO operation_state (module, account_id, scope_id, zone_id, operation, result, checked_at)
    VALUES (?, 'a', ?, ?, 'read', 'ok', ?)`, module, zone, zone, clock)
}

/** 夹具只定义任务结果；作用域选择、进度、预算和审计均走生产服务与真D1。 */
function definition(id: string, mode: 'account' | 'zone', statuses: Record<string, SyncPageResult['status']> = {}): ModuleDefinition & { createSync: NonNullable<ModuleDefinition['createSync']> } {
  return {
    manifest: { id, prefix: `/${id}`, requiresScopes: [], routes: [], auditEvents: [id], sync: { taskId: id, scope: mode } },
    createRoutes: () => new Hono(),
    createSync: (deps: ModuleSyncDeps, scope: SyncScope = {}): SyncTaskDef => {
      if (mode === 'zone' && (!scope.accountId || !scope.zoneId)) throw new Error('夹具DNS需要Zone')
      return {
        taskId: id, scope, minimumCfCalls: mode === 'zone' ? 2 : 1,
        createCursor: async () => createSyncCursor([scope.accountId ?? 'a']),
        runPage: async (_account, page, budget) => {
          budget.consume(mode === 'zone' ? 2 : 1)
          const status = statuses[scope.zoneId ?? 'global'] ?? 'complete'
          return { status, seenIds: [], nextPage: status === 'page' ? page + 1 : null,
            statements: [deps.db.prepare(`INSERT INTO audit (ts, action, target, result) VALUES (?, ?, ?, ?)`)
              .bind(clock, id, scope.zoneId ?? 'global', status === 'retry' ? 'failed' : 'ok')] }
        },
      }
    },
  }
}
async function tick(definitions: ModuleDefinition[], cfLimit = 20, d1Limit = 50) {
  const run = await scheduler()
  const budget = new Budget(cfLimit)
  const d1Budget = new Budget(d1Limit)
  const db = withD1Budget(env.DB, d1Budget)
  await run(db, ctx, definitions, createModuleSyncDeps(db, key), budget, d1Budget)
  return { cfUsed: cfLimit - budget.remaining, d1Used: d1Limit - d1Budget.remaining }
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(clock))
  await applyD1Migrations(env.DB, migrations)
  for (const table of ['accounts', 'sync_runs', 'sync_locks', 'audit']) await exec(env.DB, `DELETE FROM ${table}`)
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: 'fixture', password: 'fixture-password-for-scheduler-suite', passphrase })
  key = await getEncKey(env.DB, passphrase)
  for (const id of ['a', 'b']) {
    const sealed = await encryptToken(key, id, 'fixture-only-token')
    await exec(env.DB, 'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)', id, id, `cf-${id}`, sealed.cipher, sealed.nonce)
  }
  for (const zone of ['x', 'y', 'z']) await exec(env.DB, `INSERT INTO zones (account_id, zone_id, name, status)
    VALUES ('a', ?, ?, 'active')`, zone, `${zone}.example.test`)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, result: [] })))
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('作用域与退避', () => {
  it('same_task_different_scope_not_resumed：同任务不续跑另一个账号', async () => {
    await seedRun('syncZones', { accountId: 'a' }, { id: 'old-a' })
    const task = createZoneSync(createModuleSyncDeps(env.DB, key), { accountId: 'b' })
    expect((await runSync(env.DB, ctx, { task, runId: 'new-b', budget: new Budget(1) })).status).toBe('ok')
    expect(await query(env.DB, 'SELECT id, status, scope_key FROM sync_runs ORDER BY id')).toEqual([
      { id: 'new-b', status: 'ok', scope_key: encodeSyncScope({ accountId: 'b' }) },
      { id: 'old-a', status: 'partial', scope_key: encodeSyncScope({ accountId: 'a' }) },
    ])
    const fetcher = vi.mocked(fetch)
    expect(new URL(String(fetcher.mock.calls[0]?.[0])).searchParams.get('account.id')).toBe('cf-b')
  })
  it('no_duplicate_run_during_backoff：等待期间显式新ID也不能绕过同scope', async () => {
    const scope = { accountId: 'a', zoneId: 'x' }
    await seedRun('fixture-dns', scope, { id: 'waiting', next: '2026-12-05T12:01:00.000Z' })
    const task = definition('fixture-dns', 'zone').createSync(createModuleSyncDeps(env.DB, key), scope)
    expect((await runSync(env.DB, ctx, { task, runId: 'bypass', budget: new Budget(10) })).status).toBe('deferred')
    expect(await query(env.DB, 'SELECT id FROM sync_runs')).toEqual([{ id: 'waiting' }])
    expect(await seen()).toHaveLength(0)
  })
  it('预算不足最低两次CF调用时不执行DNS页或记上游失败', async () => {
    const scope = { accountId: 'a', zoneId: 'x' }
    const deps = createModuleSyncDeps(env.DB, key)
    const task: SyncTaskDef = { ...definition('fixture-dns', 'zone').createSync(deps, scope), runPage: async (rowId, _page, budget) => {
      await deps.cfRequest({ rowId, accountId: 'cf-a' }, '/fixture/first', budget)
      await deps.cfRequest({ rowId, accountId: 'cf-a' }, '/fixture/second', budget)
      return { status: 'complete', statements: [], seenIds: [], nextPage: null }
    } }
    expect((await runSync(env.DB, ctx, { task, budget: new Budget(1) })).processed).toBe(0)
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(await seen()).toHaveLength(0)
  })
})

describe('手动调度服务与生产Cron', () => {
  it('生产Cron只清理登录失败历史，不查询或改写旧资源、轮次及锁', async () => {
    await seedRun('syncZones', { accountId: 'a' }, { id: 'preserved-partial' })
    await seedRun('syncWorkerDomains', { accountId: 'b' }, { id: 'preserved-running' })
    await exec(env.DB, "UPDATE sync_runs SET status='running' WHERE id='preserved-running'")
    await exec(env.DB, "INSERT INTO sync_locks (name,owner,expires_at) VALUES ('lock:global','old-owner',0)")
    const now = Math.floor(new Date(clock).getTime() / 1000)
    await exec(env.DB, "INSERT INTO login_failures (key,failures,window_started_at,blocked_until) VALUES ('old',1,?,0),('current',1,?,0)", now - 100000, now)
    const tables = ['accounts', 'zones', 'dns_records', 'worker_domains', 'operation_state', 'sync_runs', 'sync_locks', 'audit']
    const before = await Promise.all(tables.map(table => query(env.DB, `SELECT * FROM ${table}`)))
    const blocked: string[] = []
    const db = new Proxy(env.DB, { get(target, property) {
      if (property === 'prepare') return (sql: string) => {
        if (/\b(?:FROM|JOIN)\s+(?:zones|dns_records|worker_domains|operation_state|sync_runs|sync_locks)\b/i.test(sql)) { blocked.push(sql); throw new Error('Cron资源访问被禁止') }
        return target.prepare(sql)
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    } })
    await runScheduled({ ...env, DB: db, TOKEN_PASSPHRASE: passphrase }, { ...ctx, passThroughOnException() {} } as unknown as ExecutionContext)
    expect(blocked).toEqual([])
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(await Promise.all(tables.map(table => query(env.DB, `SELECT * FROM ${table}`)))).toEqual(before)
    expect(await query(env.DB, 'SELECT key FROM login_failures')).toEqual([{ key: 'current' }])
  })
  it('缺活跃sync或工厂的模块不能被调度器自动启动', async () => {
    const factory = vi.fn(() => { throw new Error('停用工厂不得执行') })
    const routes: ModuleDefinition['createRoutes'] = () => new Hono()
    await tick([
      { manifest: { id: 'no-sync', prefix: '/no-sync', requiresScopes: [], routes: [], auditEvents: [] }, createRoutes: routes, createSync: factory },
      { manifest: { id: 'no-factory', prefix: '/no-factory', requiresScopes: [], routes: [], auditEvents: [], sync: { taskId: 'never', scope: 'account' } }, createRoutes: routes },
    ])
    expect(factory).not.toHaveBeenCalled()
    expect(await query(env.DB, 'SELECT * FROM sync_runs')).toEqual([])
  })
  function manual(module: ModuleDefinition, cfLimit = 10, d1Limit = 50) {
    const d1Budget = new Budget(d1Limit)
    const db = withD1Budget(env.DB, d1Budget)
    const deps = createModuleRouteDeps(db, key, new Budget(cfLimit), d1Budget, module)
    if (deps.scheduleSync === undefined) throw new Error('显式同步夹具缺调度能力')
    const pending: Promise<unknown>[] = []
    return { deps: { ...deps, scheduleSync: deps.scheduleSync }, pending, ctx: { waitUntil: (promise: Promise<unknown>) => { pending.push(promise) } }, d1Budget }
  }
  it('手动同步只访问所选账号，不按全局快照隐式选择账号', async () => {
    const selected = manual(legacySyncDefinition('zone'))
    expect(await selected.deps.scheduleSync(selected.ctx, { accountId: 'b' })).toBe('queued')
    await Promise.all(selected.pending)
    expect(await query(env.DB, 'SELECT scope_key, status FROM sync_runs'))
      .toEqual([{ scope_key: encodeSyncScope({ accountId: 'b' }), status: 'ok' }])
    expect(vi.mocked(fetch).mock.calls.map(call => new URL(String(call[0])).searchParams.get('account.id'))).toEqual(['cf-b'])
    expect(await query(env.DB, 'SELECT name FROM sync_locks')).toHaveLength(0)
  })
  it('手动等待返回deferred，不占锁、不排队、不建立绕过run', async () => {
    const scope = { accountId: 'a', zoneId: 'x' }
    await seedRun('fixture-dns', scope, { id: 'waiting', next: '2026-12-05T12:01:00.000Z' })
    const selected = manual(definition('fixture-dns', 'zone'))
    expect(await selected.deps.scheduleSync(selected.ctx, scope)).toBe('deferred')
    expect(selected.pending).toHaveLength(0)
    expect(await query(env.DB, 'SELECT name FROM sync_locks')).toHaveLength(0)
    expect(await query(env.DB, 'SELECT id FROM sync_runs')).toEqual([{ id: 'waiting' }])
  })
  it('Zone归属错误在排队和取得租约前拒绝', async () => {
    await exec(env.DB, "INSERT INTO zones (account_id, zone_id, name, status) VALUES ('b', 'foreign', 'foreign.example.test', 'active')")
    const selected = manual(definition('fixture-dns', 'zone'))
    await expect(selected.deps.scheduleSync(selected.ctx, { accountId: 'a', zoneId: 'foreign' })).rejects.toThrow('同步目标不存在或归属不符')
    expect(selected.pending).toHaveLength(0)
    expect(await query(env.DB, 'SELECT name FROM sync_locks')).toHaveLength(0)
    expect(await query(env.DB, 'SELECT id FROM sync_runs')).toHaveLength(0)
  })
  it('最低CF预算不足不排队，也不产生成功或上游失败', async () => {
    const selected = manual(definition('fixture-dns', 'zone'), 1)
    expect(await selected.deps.scheduleSync(selected.ctx, { accountId: 'a', zoneId: 'x' })).toBe('budget_insufficient')
    expect(selected.pending).toHaveLength(0)
    expect(await query(env.DB, 'SELECT name FROM sync_locks')).toHaveLength(0)
    expect(await seen()).toHaveLength(0)
  })
  it('真实手动D1绑定成本包含响应预留；最低额度可提交完整页和释放锁', async () => {
    const initial = SYNC_LIMITS.startD1 + SYNC_LIMITS.pageD1 + SYNC_LIMITS.finishD1 + SYNC_LIMITS.manualResponseD1
    const selected = manual(legacySyncDefinition('zone'), 1, initial)
    expect(await selected.deps.scheduleSync(selected.ctx, { accountId: 'a' })).toBe('queued')
    await Promise.all(selected.pending)
    expect(await query(env.DB, 'SELECT status FROM sync_runs')).toEqual([{ status: 'ok' }])
    expect(await query(env.DB, 'SELECT name FROM sync_locks')).toHaveLength(0)
    expect(selected.d1Budget.remaining).toBeGreaterThanOrEqual(SYNC_LIMITS.manualResponseD1)
  })
  it('生产Cron不调用无目标DNS工厂，其他已请求Zone仍能越过退避目标', async () => {
    await seedRun('fixture-dns', { accountId: 'a', zoneId: 'x' }, { next: '2026-12-05T12:01:00.000Z' })
    await qualify('y')
    await runScheduled({ ...env, TOKEN_PASSPHRASE: passphrase },
      { ...ctx, passThroughOnException: () => {} } as unknown as ExecutionContext, [definition('fixture-dns', 'zone')])
    expect((await seen()).map(row => row.target)).toEqual(['y'])
  })
})

describe('家族和作用域公平保鲜', () => {
  it('partial_x_allows_y_refresh_and_z_first_run：长期partial不阻塞其他已请求Zone', async () => {
    const dns = definition('fixture-dns', 'zone', { x: 'retry' })
    await seedRun('fixture-dns', { accountId: 'a', zoneId: 'x' }, { last: '2026-01-01T00:00:00.000Z' })
    await qualify('y')
    await seedRun('fixture-dns', { accountId: 'a', zoneId: 'z' }, { last: '2026-02-01T00:00:00.000Z' })
    await tick([dns])
    expect((await seen()).map(row => row.target).sort()).toEqual(['x', 'y', 'z'])
    expect(await query(env.DB, "SELECT status, last_attempt_at, next_attempt_at FROM sync_runs WHERE scope_key = ?", encodeSyncScope({ accountId: 'a', zoneId: 'x' })))
      .toEqual([{ status: 'partial', last_attempt_at: clock, next_attempt_at: '2026-12-05T12:01:00.000Z' }])
  })
  it('backoff_blocks_only_own_scope：退避只阻止自己的作用域，不另建等待run', async () => {
    const dns = definition('fixture-dns', 'zone')
    await seedRun('fixture-dns', { accountId: 'a', zoneId: 'x' }, { id: 'waiting', next: '2026-12-05T12:01:00.000Z' })
    await qualify('y')
    await tick([dns])
    expect((await seen()).map(row => row.target)).toEqual(['y'])
    expect(await query(env.DB, "SELECT id FROM sync_runs WHERE scope_key = ?", encodeSyncScope({ accountId: 'a', zoneId: 'x' })))
      .toEqual([{ id: 'waiting' }])
    vi.setSystemTime(new Date('2026-12-05T12:01:00.000Z'))
    await tick([dns], 2)
    expect((await seen()).map(row => row.target)).toEqual(['y', 'x'])
    expect(await query(env.DB, "SELECT id, status FROM sync_runs WHERE scope_key = ?", encodeSyncScope({ accountId: 'a', zoneId: 'x' })))
      .toEqual([{ id: 'waiting', status: 'ok' }])
  })
  it('family_and_scope_fairness：每个家族先一页，第二片段才继续DNS', async () => {
    const dns = definition('fixture-dns', 'zone', { x: 'page', y: 'page' })
    await qualify('x'); await qualify('y')
    await tick([dns, definition('fixture-zones', 'account'), definition('fixture-workers', 'account')], 6)
    const attempts = await seen()
    expect(new Set(attempts.slice(0, 3).map(row => row.action)))
      .toEqual(new Set(['fixture-dns', 'fixture-zones', 'fixture-workers']))
    expect(attempts.filter(row => row.action === 'fixture-dns').map(row => row.target).sort()).toEqual(['x', 'y'])
  })
  it('budget_is_shared_and_d1_calls_bounded：所有家族共享配置预算', async () => {
    await qualify('x'); await qualify('y')
    const used = await tick([definition('fixture-dns', 'zone'), definition('fixture-zones', 'account')], 3)
    expect(used.cfUsed).toBe(3)
    expect(used.d1Used).toBeLessThanOrEqual(50)
    expect(await seen()).toHaveLength(2)
  })
  it('低CF预算下新DNS目标不能连续抢占另一个任务家族', async () => {
    for (const zone of ['x', 'y', 'z']) await qualify(zone)
    const modules = [definition('fixture-dns', 'zone'), definition('fixture-workers', 'account')]
    await tick(modules, 2)
    await tick(modules, 2)
    expect((await seen()).some(row => row.action === 'fixture-workers')).toBe(true)
  })
  it('DNS历史终态不单独提供保鲜资格，必须有读取状态或首次活动run', async () => {
    await seedRun('fixture-dns', { accountId: 'a', zoneId: 'x' })
    await exec(env.DB, "UPDATE sync_runs SET status = 'failed'")
    await tick([definition('fixture-dns', 'zone')])
    expect(await seen()).toHaveLength(0)
    expect(await query(env.DB, 'SELECT id FROM sync_runs')).toHaveLength(1)
  })
  it('empty_dns_target_does_not_create_success：未请求DNS不能空跑或伪成功', async () => {
    await tick([definition('fixture-dns', 'zone')])
    expect(await query(env.DB, 'SELECT id FROM sync_runs')).toHaveLength(0)
    expect(await seen()).toHaveLength(0)
  })
  it('已删除Zone排除保鲜资格，不打CF也不创建轮次', async () => {
    await seedRun('fixture-dns', { accountId: 'a', zoneId: 'x' })
    await qualify('y')
    await exec(env.DB, "DELETE FROM zones WHERE zone_id IN ('x', 'y')")
    await tick([definition('fixture-dns', 'zone')])
    expect(await seen()).toHaveLength(0)
    expect(await query(env.DB, 'SELECT id FROM sync_runs')).toHaveLength(1)
  })
})
