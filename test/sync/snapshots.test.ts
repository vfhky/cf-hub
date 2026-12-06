import { beforeEach, afterEach, describe, expect, inject, it, vi } from 'vitest'
import { env, applyD1Migrations } from 'cloudflare:test'
import { exec, query } from '../../src/db/client'
import { clearMeta, seedSetup } from '../helpers/seed'
import { encryptToken } from '../../src/crypto/token'
import { getEncKey } from '../../src/services/secrets'
import { Budget } from '../../src/services/budget'
import { runSync } from '../../src/sync/runner'
import { acquireLock, releaseLock } from '../../src/sync/lock'
import { createZoneSync } from '../../src/modules/zone/sync'
import { createWorkerDomainSync } from '../../src/modules/workers-domain/sync'
import { createModuleSyncDeps } from '../../src/services/module-deps'
import { LEGACY_SYNC_MODULES } from '../helpers/legacy-sync'
import { runScheduled } from '../../src/index'
import { runMutation } from '../../src/services/mutation'
import { SYNC_LIMITS } from '../../src/config'
import { getCacheVersion, type CacheScope } from '../../src/services/cache-identity'

const migrations = inject('migrations')
const passphrase = 'test-passphrase-for-cf-hub-vitest-suite'
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
let key: CryptoKey
let fetcher: ReturnType<typeof vi.fn>

async function account(id: string): Promise<void> {
  const sealed = await encryptToken(key, id, 'test-only-token')
  await exec(env.DB, 'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)', id, id, `cf-${id}`, sealed.cipher, sealed.nonce)
}
async function row(runId = 'snapshot'): Promise<{ status: string; cursor: string | null }> {
  return (await query<{ status: string; cursor: string | null }>(env.DB, 'SELECT status, cursor FROM sync_runs WHERE id = ?', runId))[0]!
}
async function zones(accountId = 'a'): Promise<string[]> {
  return (await query<{ zone_id: string }>(env.DB, 'SELECT zone_id FROM zones WHERE account_id = ? ORDER BY zone_id', accountId)).map(r => r.zone_id)
}
function response(result: unknown, resultInfo?: unknown, status = 200): Response {
  return Response.json({ success: status === 200, result, result_info: resultInfo, errors: status === 403 ? [{ code: 9109 }] : [] }, { status })
}
const firstPageIds = Array.from({ length: 50 }, (_, i) => `fresh-${String(i + 1).padStart(2, '0')}`)
const completeIds = [...firstPageIds, 'fresh-last']
function page(number: number): Response {
  const ids = number === 1 ? firstPageIds : ['fresh-last']
  return response(ids.map(id => ({ id, name: `${id}.example.test`, status: 'active', paused: false })),
    { page: number, per_page: 50, count: ids.length, total_count: 51, total_pages: 2 })
}

// 每次执行绑定该次数据库与密钥，不共享可变运行时。
async function run(factory = createZoneSync, budget = 10, db = env.DB, runId = 'snapshot') {
  const task = factory(createModuleSyncDeps(db, key))
  return runSync(db, ctx, { task, runId, budget: new Budget(budget) })
}

/** 计数或故障注入仍转发真实 D1；batch 的中途 SQL 错误由真实事务回滚。 */
function observeDb(db: D1Database, failCacheBatch = 0, beforeCacheBatch?: (number: number) => Promise<void>) {
  let calls = 0
  let cacheBatches = 0
  const raw = new WeakMap<object, D1PreparedStatement>()
  const sql = new WeakMap<object, string>()
  function wrap(statement: D1PreparedStatement, text: string): D1PreparedStatement {
    const proxy = new Proxy(statement, { get(target, property) {
      if (property === 'bind') return (...values: unknown[]) => wrap(target.bind(...values), text)
      const value = Reflect.get(target, property)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => { calls++; return value.apply(target, args) }
    } })
    raw.set(proxy, statement)
    sql.set(proxy, text)
    return proxy
  }
  const proxy = new Proxy(db, { get(target, property) {
    if (property === 'prepare') return (text: string) => wrap(target.prepare(text), text)
    if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
      calls++
      const list = statements.map(statement => raw.get(statement) ?? statement)
      if (statements.some(statement => sql.get(statement)?.includes('INSERT INTO zones'))) {
        cacheBatches++
        await beforeCacheBatch?.(cacheBatches)
        if (cacheBatches === failCacheBatch) list.push(target.prepare("SELECT json('test transaction failure')"))
      }
      return target.batch(list)
    }
    const value = Reflect.get(target, property)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return { db: proxy, calls: () => calls }
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  for (const table of ['sync_locks', 'sync_runs', 'accounts', 'audit']) await exec(env.DB, `DELETE FROM ${table}`)
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: 'admin', password: 'test-admin-password-for-snapshot-suite', passphrase })
  key = await getEncKey(env.DB, passphrase)
  await account('a')
  await account('b')
  for (const id of ['a', 'b']) await exec(env.DB, 'INSERT INTO zones (account_id, zone_id, name, status) VALUES (?, ?, ?, ?)', id, `old-${id}`, `${id}.example.com`, 'active')
  fetcher = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input))
    return url.pathname.endsWith('/zones') ? page(Number(url.searchParams.get('page'))) : response([])
  })
  vi.stubGlobal('fetch', fetcher)
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('持久完整快照', () => {
  it.each([
    { resultInfo: { page: 1, count: 1, total_pages: 1, total_count: 2 } },
    { resultInfo: { page: 1, per_page: 0, count: 1 } },
    { resultInfo: [] },
  ])('畸形或矛盾分页元数据不确认完整快照：%j', async ({ resultInfo }) => {
    fetcher.mockImplementation(async () => response([{ id: 'fresh', name: 'fresh.example.com' }], resultInfo))
    expect((await run()).status).toBe('partial')
    expect(await zones()).toEqual(['old-a'])
    expect(JSON.parse((await row()).cursor!).page).toBe(1)
  })
  it('两页成功后才标记该账号未见资源，保留其他账号缓存', async () => {
    const result = await run(createZoneSync, 2)
    expect(result.status).toBe('partial')
    expect(await zones()).toEqual([...completeIds, 'old-a'])
    expect(await query(env.DB, "SELECT zone_id FROM zones WHERE account_id = 'a' AND visibility = 'seen' ORDER BY zone_id"))
      .toEqual(completeIds.map(zone_id => ({ zone_id })))
    expect(await query(env.DB, "SELECT visibility FROM zones WHERE account_id = 'a' AND zone_id = 'old-a'"))
      .toEqual([{ visibility: 'unseen' }])
    expect(await zones('b')).toEqual(['old-b'])
    const urls = fetcher.mock.calls.map(call => new URL(String(call[0])))
    expect(urls.map(url => url.searchParams.get('page'))).toEqual(['1', '2'])
    expect(urls.map(url => url.searchParams.get('account.id'))).toEqual(['cf-a', 'cf-a'])
  })
  it('第一页耗尽预算：缓存和带账号快照的页游标同时提交，不提前 prune', async () => {
    expect((await run(createZoneSync, 1)).status).toBe('partial')
    expect(await zones()).toEqual([...firstPageIds, 'old-a'])
    expect(JSON.parse((await row()).cursor!)).toEqual({ version: 2, accounts: ['a', 'b'], accountIndex: 0, page: 2,
      hadFailures: false, snapshot: { received: 50, total: 51, totalPages: 2, version: 0 } })
  })
  it.each([{ status: 429, want: 'partial' }, { status: 403, want: 'failed' }, { status: 200, want: 'partial' }])('第二页失败 $status：保留旧缓存和最后已提交游标', async ({ status, want }) => {
    fetcher.mockImplementation(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.searchParams.get('account.id') === 'cf-b') return response([])
      return url.searchParams.get('page') === '1' ? page(1) : response(status === 200 ? [55] : null, undefined, status)
    })
    expect((await run()).status).toBe(want)
    expect(await zones()).toEqual([...firstPageIds, 'old-a'])
    const saved = JSON.parse((await row()).cursor!)
    expect(saved.page).toBe(status === 429 ? 2 : 1)
    expect(saved.accountIndex).toBe(status === 403 ? 2 : 0)
    expect(saved.hadFailures).toBe(status === 403)
  })
  it('最后页事务失败：seen/cache/cursor 均回滚，等待截止后重放该页完成对账', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const observed = observeDb(env.DB, 2)
    expect((await run(createZoneSync, 10, observed.db)).status).toBe('partial')
    expect(await zones()).toEqual([...firstPageIds, 'old-a'])
    expect(JSON.parse((await row()).cursor!).page).toBe(2)
    expect((await query(env.DB, 'SELECT resource_id FROM sync_seen WHERE resource_id = ?', 'fresh-last'))).toHaveLength(0)
    expect(await query(env.DB, "SELECT result, stage FROM operation_state WHERE module = 'zone' AND account_id = 'a'"))
      .toEqual([{ result: 'failed', stage: 'local' }])
    expect((await run()).status).toBe('deferred')
    vi.setSystemTime(new Date(Date.now() + SYNC_LIMITS.retrySeconds * 1000))
    expect((await run()).status).toBe('ok')
    expect(await zones()).toEqual([...completeIds, 'old-a'])
    expect(await query(env.DB, "SELECT visibility FROM zones WHERE account_id = 'a' AND zone_id = 'old-a'"))
      .toEqual([{ visibility: 'unseen' }])
  })
  it('前置完整性读取后集合变动，最终 batch 守卫回滚资源和游标', async () => {
    const observed = observeDb(env.DB, 0, async number => {
      if (number === 2) await exec(env.DB, `INSERT INTO sync_seen (run_id, account_id, resource_id)
        VALUES ('snapshot', 'a', 'unexpected')`)
    })
    expect((await run(createZoneSync, 2, observed.db)).status).toBe('partial')
    expect(await zones()).toEqual([...firstPageIds, 'old-a'])
    expect(JSON.parse((await row()).cursor!).accountIndex).toBe(0)
    expect(JSON.parse((await row()).cursor!).page).toBe(2)
    expect(await query(env.DB, "SELECT visibility FROM zones WHERE zone_id = 'old-a'"))
      .toEqual([{ visibility: 'unknown' }])
    expect(await query(env.DB, "SELECT resource_id FROM sync_seen WHERE resource_id = 'fresh-last'"))
      .toHaveLength(0)
  })
  it('账号快照稳定：删除已完成账号后仅继续旧快照账号，新账号等下一轮', async () => {
    fetcher.mockImplementation(async () => response([]))
    expect((await run(createZoneSync, 1)).status).toBe('partial')
    await exec(env.DB, 'DELETE FROM accounts WHERE id = ?', 'a')
    await account('c')
    fetcher.mockClear()
    expect((await run()).status).toBe('ok')
    expect(fetcher.mock.calls.map(call => new URL(String(call[0])).searchParams.get('account.id'))).toEqual(['cf-b'])
  })
  it('旧数字游标保守重启第一页，不把数组下标当新分页位置', async () => {
    await exec(env.DB, 'INSERT INTO sync_runs (id, task, status, cursor) VALUES (?, ?, ?, ?)', 'snapshot', 'syncZones', 'partial', '1')
    await run(createZoneSync, 1)
    const url = new URL(String(fetcher.mock.calls[0]?.[0]))
    expect(url.searchParams.get('account.id')).toBe('cf-a')
    expect(url.searchParams.get('page')).toBe('1')
    expect(JSON.parse((await row()).cursor!).page).toBe(2)
  })
  it('Workers SinglePage 显式表明还有页面时不能作为完整快照 prune', async () => {
    await exec(env.DB, 'INSERT INTO worker_domains (account_id, domain, worker_name, status, domain_id) VALUES (?, ?, ?, ?, ?)', 'a', 'old.example.com', 'worker', 'enabled', 'old-domain')
    fetcher.mockImplementation(async () => response([], { page: 1, total_pages: 2 }))
    expect((await run(createWorkerDomainSync)).status).toBe('partial')
    expect(await query(env.DB, 'SELECT domain FROM worker_domains')).toEqual([{ domain: 'old.example.com' }])
  })
})

describe('同步与 MutationService 缓存版本竞争', () => {
  function gate() {
    let entered!: () => void
    let release!: () => void
    return { started: new Promise<void>(resolve => { entered = resolve }),
      waiting: new Promise<void>(resolve => { release = resolve }), entered: () => entered(), release: () => release() }
  }
  async function mutate(sql: string, scope: CacheScope) {
    const token = 'fixture-confirm-for-cache-race'
    return runMutation({ db: env.DB, confirmToken: token, expectedConfirmToken: token, sessionConfirmToken: token,
      jti: 'fixture-session', account: 'different-audit-identity' }, async () => ({
      statements: [env.DB.prepare(sql)], cacheScopes: [scope],
      audit: { action: 'fixture.cache_change', target: null, result: 'ok' }, html: 'ok',
    }))
  }
  it('old_page_cannot_overwrite_edit：旧页不能覆盖已提交的暂停变更', async () => {
    const waiting = gate()
    fetcher.mockImplementation(async () => { waiting.entered(); await waiting.waiting
      return response([{ id: 'old-a', name: 'a.example.com', status: 'active', paused: false }]) })
    const pending = run(createZoneSync, 1)
    await waiting.started
    try {
      expect((await mutate("UPDATE zones SET paused = 1 WHERE account_id = 'a' AND zone_id = 'old-a'",
        { target: 'zone', accountId: 'a' })).status).toBe('ok')
    } finally { waiting.release() }
    expect((await pending).status).toBe('partial')
    expect(await query(env.DB, "SELECT paused FROM zones WHERE account_id = 'a' AND zone_id = 'old-a'"))
      .toEqual([{ paused: 1 }])
    expect(JSON.parse((await row()).cursor!).restartReason).toBe('cache_changed')
  })
  it('cannot_resurrect_delete：旧页不能复活已通过写管线删除的资源', async () => {
    const waiting = gate()
    fetcher.mockImplementation(async () => { waiting.entered(); await waiting.waiting
      return response([{ id: 'old-a', name: 'a.example.com', status: 'active', paused: false }]) })
    const pending = run(createZoneSync, 1)
    await waiting.started
    try { await mutate("DELETE FROM zones WHERE account_id = 'a' AND zone_id = 'old-a'", { target: 'zone', accountId: 'a' }) }
    finally { waiting.release() }
    await pending
    expect(await query(env.DB, "SELECT zone_id FROM zones WHERE account_id = 'a'"))
      .toHaveLength(0)
  })
  it('cannot_prune_new_record：Workers 旧空快照不能删除刚创建的缓存', async () => {
    const waiting = gate()
    fetcher.mockImplementation(async () => { waiting.entered(); await waiting.waiting; return response([]) })
    const pending = run(createWorkerDomainSync, 1)
    await waiting.started
    try { await mutate(`INSERT INTO worker_domains (account_id, domain, domain_id, worker_name, status)
      VALUES ('a', 'new.example.test', 'new-domain', 'fixture-worker', 'enabled')`, { target: 'workers-domain', accountId: 'a' }) }
    finally { waiting.release() }
    await pending
    expect(await query(env.DB, "SELECT domain_id FROM worker_domains WHERE account_id = 'a'"))
      .toEqual([{ domain_id: 'new-domain' }])
  })
  it('前置版本读取后发生写入，最终版本守卫回滚整页', async () => {
    fetcher.mockImplementation(async () => response([{ id: 'old-a', name: 'a.example.com', status: 'active', paused: false }]))
    const observed = observeDb(env.DB, 0, async number => {
      if (number === 1) await mutate("UPDATE zones SET paused = 1 WHERE account_id = 'a' AND zone_id = 'old-a'",
        { target: 'zone', accountId: 'a' })
    })
    expect((await run(createZoneSync, 1, observed.db)).status).toBe('partial')
    expect(await query(env.DB, "SELECT paused FROM zones WHERE zone_id = 'old-a'"))
      .toEqual([{ paused: 1 }])
    expect(await getCacheVersion(env.DB, { target: 'zone', accountId: 'a' })).toBe(1)
    expect(await query(env.DB, "SELECT resource_id FROM sync_seen WHERE run_id = 'snapshot'"))
      .toHaveLength(0)
  })
  it('new_complete_snapshot_invalidates_older_run：新完整快照阻止旧轮次恢复覆盖', async () => {
    expect((await run(createZoneSync, 1, env.DB, 'older')).status).toBe('partial')
    fetcher.mockImplementation(async () => response([]))
    const accountSync: typeof createZoneSync = deps => createZoneSync(deps, { accountId: 'a' })
    expect((await run(accountSync, 1, env.DB, 'newer')).status).toBe('ok')
    fetcher.mockImplementation(async () => page(2))
    expect((await run(createZoneSync, 1, env.DB, 'older')).status).toBe('partial')
    expect(await query(env.DB, "SELECT zone_id FROM zones WHERE account_id = 'a' AND visibility = 'seen'"))
      .toHaveLength(0)
    expect(await getCacheVersion(env.DB, { target: 'zone', accountId: 'a' })).toBe(1)
    expect(JSON.parse((await row('older')).cursor!).page).toBe(1)
  })
})

describe('调度与拥有者边界', () => {
  it('并发调用不能替换在跑任务的 D1 预算与运行时', async () => {
    const first = observeDb(env.DB)
    const second = observeDb(env.DB)
    let entered!: () => void
    let unblock!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { unblock = resolve })
    fetcher.mockImplementation(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.searchParams.get('page') === '1') { entered(); await gate }
      return url.pathname.endsWith('/zones') ? page(Number(url.searchParams.get('page'))) : response([])
    })
    const active = runScheduled({ ...env, DB: first.db, TOKEN_PASSPHRASE: passphrase }, ctx, LEGACY_SYNC_MODULES)
    await started
    await runScheduled({ ...env, DB: second.db, TOKEN_PASSPHRASE: passphrase }, ctx, LEGACY_SYNC_MODULES)
    const calls = second.calls()
    unblock()
    await active
    expect(second.calls()).toBe(calls)
  })
  it('没有 partial 也为真实注册任务启动新保鲜轮次', async () => {
    fetcher.mockImplementation(async () => response([]))
    await runScheduled({ ...env, TOKEN_PASSPHRASE: passphrase, D1_QUERY_BUDGET: '100' }, ctx, LEGACY_SYNC_MODULES)
    expect(fetcher.mock.calls).toHaveLength(4)
    expect((await query<{ status: string }>(env.DB, 'SELECT status FROM sync_runs')).map(r => r.status)).toEqual(['ok', 'ok'])
  })
  it('崩溃 running 可恢复，不被历史状态永久卡住', async () => {
    await exec(env.DB, 'INSERT INTO sync_runs (id, task, status, cursor) VALUES (?, ?, ?, ?)', 'crashed', 'syncZones', 'running', '0')
    await acquireLock(env.DB, 'crashed-owner')
    await exec(env.DB, 'UPDATE sync_locks SET expires_at = 0')
    fetcher.mockImplementation(async () => response([]))
    await runScheduled({ ...env, TOKEN_PASSPHRASE: passphrase, D1_QUERY_BUDGET: '100' }, ctx, LEGACY_SYNC_MODULES)
    expect((await row('crashed')).status).toBe('ok')
    expect(fetcher.mock.calls).toHaveLength(4)
  })
  it('多个模块共享一个 CF 预算，不给每个任务重置', async () => {
    for (const task of ['syncZones', 'syncWorkerDomains']) await exec(env.DB, 'INSERT INTO sync_runs (id, task, status, cursor) VALUES (?, ?, ?, ?)', task, task, 'partial', '0')
    fetcher.mockImplementation(async () => response([]))
    await runScheduled({ ...env, TOKEN_PASSPHRASE: passphrase, SUBREQUEST_BUDGET: '1' }, ctx, LEGACY_SYNC_MODULES)
    expect(fetcher.mock.calls).toHaveLength(1)
    expect((await query<{ status: string }>(env.DB, 'SELECT status FROM sync_runs')).map(r => r.status)).toEqual(['partial', 'partial'])
  })
  it('包含入口成本，D1 调用超过50前留 partial，而非每资源自动提交', async () => {
    for (let i = 0; i < 12; i++) await account(`extra-${i}`)
    await exec(env.DB, 'INSERT INTO sync_runs (id, task, status, cursor) VALUES (?, ?, ?, ?)', 'cost-run', 'syncZones', 'partial', '0')
    fetcher.mockImplementation(async () => response([]))
    const observed = observeDb(env.DB)
    await runScheduled({ ...env, DB: observed.db, TOKEN_PASSPHRASE: passphrase, SUBREQUEST_BUDGET: '1000' }, ctx, LEGACY_SYNC_MODULES)
    expect(observed.calls()).toBeLessThanOrEqual(50)
    expect((await query<{ status: string }>(env.DB, 'SELECT status FROM sync_runs')).some(r => r.status === 'partial')).toBe(true)
  })
  it('请求尚在途时租约被接管，旧调用不能提交资源、进度或释放新锁', async () => {
    let unblock!: () => void
    let entered!: () => void
    const pending = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { unblock = resolve })
    fetcher.mockImplementation(async () => { entered(); await gate; return page(1) })
    const oldRun = run(createZoneSync, 1)
    await pending
    await exec(env.DB, 'UPDATE sync_locks SET expires_at = 0')
    expect(await acquireLock(env.DB, 'new-owner')).toBe(true)
    const before = await row()
    unblock()
    await oldRun.catch(() => undefined)
    expect(await zones()).toEqual(['old-a'])
    expect(await row()).toEqual(before)
    expect(await acquireLock(env.DB, 'third-owner')).toBe(false)
    await releaseLock(env.DB, 'new-owner')
  })
})
