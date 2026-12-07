import { beforeEach, describe, expect, inject, it, vi } from 'vitest'
import { applyD1Migrations, env, createExecutionContext } from 'cloudflare:test'
import { Hono } from 'hono'
import worker from '../../src/index'
import type { Env, Variables } from '../../src/index'
import * as database from '../../src/db/client'
import { exec, query } from '../../src/db/client'
import { zoneManifest } from '../../src/modules/zone/manifest'
import { workersDomainManifest } from '../../src/modules/workers-domain/manifest'
import { createZoneSync } from '../../src/modules/zone/sync'
import { createWorkerDomainSync } from '../../src/modules/workers-domain/sync'
import { createModuleSyncDeps } from '../../src/services/module-deps'
import { encryptToken } from '../../src/crypto/token'
import { runSync } from '../../src/sync/runner'
import { Budget } from '../../src/services/budget'
import { getSessionSecret } from '../../src/services/secrets'
import { issueSession } from '../../src/auth/session'
import { seedSetup, clearMeta } from '../helpers/seed'
import { interceptD1Reads } from '../helpers/d1-interleave'

const migrations = inject('migrations')
const passphrase = 'test-passphrase-for-cf-hub-vitest-suite'
let cookie: string
let capturedDeps: Record<string, unknown> | undefined
const definition = {
  manifest: { id: '__fixture__', prefix: '/fixture-injected', routes: [{ method: 'GET' as const, path: '/' }, { method: 'POST' as const, path: '/' }], requiresScopes: [], auditEvents: [] },
  createRoutes(deps: unknown) {
    capturedDeps = deps as Record<string, unknown>
    const app = new Hono<{ Bindings: Env; Variables: Variables }>()
    app.get('/', c => c.text('fixture-get'))
    app.post('/', c => c.text('fixture-post'))
    return app
  },
  createSync(_deps: unknown) {
    return { taskId: 'fixture-sync', createCursor: async () => ({ version: 1 as const, accounts: [], accountIndex: 0, page: 1 }), runPage: async () => ({ status: 'complete' as const, statements: [], seenIds: [], nextPage: null }) }
  },
}
type InjectableFetch = (request: Request, bindings: Env, ctx: ExecutionContext, modules: readonly typeof definition[]) => Promise<Response>
const fetchWith = worker.fetch as unknown as InjectableFetch

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  for (const table of ['sessions', 'zones', 'worker_domains', 'accounts', 'audit', 'sync_runs', 'sync_locks']) await exec(env.DB, `DELETE FROM ${table}`)
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: 'admin', password: 'correct horse battery staple', passphrase })
  ;(env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE = passphrase
  cookie = (await issueSession(env.DB, 'admin', await getSessionSecret(env.DB))).cookie.split(';')[0]!
  capturedDeps = undefined
})

function request(path: string, method = 'GET', authenticated = true) {
  return new Request(`https://x${path}`, { method, headers: { origin: 'https://x', ...(authenticated ? { cookie } : {}) } })
}

describe('统一模块装配与真实能力边界', () => {
  it('没有同步工厂的模块正常挂载且不拿调度能力', async () => {
    const response = await worker.fetch(request('/fixture-injected'), env, createExecutionContext(), [{ manifest: definition.manifest, createRoutes: definition.createRoutes }])
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('fixture-get')
    expect(capturedDeps?.scheduleSync).toBeUndefined()
    const denied = await worker.fetch(request('/fixture-injected', 'GET', false), env, createExecutionContext(), [{ manifest: definition.manifest, createRoutes: definition.createRoutes }])
    expect(denied.status).toBe(302)
    expect(denied.headers.get('location')).toBe('/login')
  })
  it('只有工厂、没有活跃同步元信息时也不装配调度能力', async () => {
    await fetchWith(request('/fixture-injected'), env, createExecutionContext(), [definition])
    expect(capturedDeps?.scheduleSync).toBeUndefined()
  })
  it('纯manifest完整JSON往返，不依赖丢弃函数来伪装纯数据', () => {
    expect(JSON.parse(JSON.stringify(zoneManifest))).toEqual(zoneManifest)
  })
  it('缺同步依赖时工厂立即拒绝，不创建空成功任务', () => {
    expect(() => createZoneSync({} as Parameters<typeof createZoneSync>[0])).toThrow()
  })
  it.each(['GET', 'POST'])('只登记definition一次，%s根路径实际挂载', async method => {
    const result = await fetchWith(request('/fixture-injected', method), env, createExecutionContext(), [definition])
    expect(result.status).toBe(200)
    expect(await result.text()).toBe(method === 'GET' ? 'fixture-get' : 'fixture-post')
  })
  it.each(['/fixture-injected', '/fixture-injected/unknown'])('新模块前缀自动鉴权，未登录%s拒绝', async path => {
    const result = await fetchWith(request(path, 'GET', false), env, createExecutionContext(), [definition])
    expect(result.status).toBe(302)
    expect(result.headers.get('location')).toBe('/login')
  })
  it('模块只拿读/构造能力，读接口不能执行DML，准备语句不能自行run/batch', async () => {
    await fetchWith(request('/fixture-injected'), env, createExecutionContext(), [definition])
    expect(capturedDeps).toBeDefined()
    const db = capturedDeps?.db as { read: (sql: string) => Promise<unknown>; prepare: (sql: string) => { bind: (...args: unknown[]) => object } }
    expect('batch' in db).toBe(false)
    expect('exec' in db).toBe(false)
    const statement = db.prepare('DELETE FROM zones').bind()
    expect('run' in statement).toBe(false)
    expect('all' in statement).toBe(false)
    await expect(db.read('DELETE FROM zones RETURNING zone_id')).rejects.toThrow()
    expect('tokenEncKey' in capturedDeps!).toBe(false)
  })
  it('独立读能力绑定各自真实数据库，构造语句不会自动写库', async () => {
    const factory = (database as unknown as { createReadPrepareDb?: (db: D1Database) => { read<T>(sql: string, ...args: unknown[]): Promise<T[]>; prepare(sql: string): { bind(...args: unknown[]): object } } }).createReadPrepareDb
    expect(typeof factory).toBe('function')
    const reads = factory!(env.DB)
    reads.prepare('INSERT INTO audit (action, result) VALUES (?, ?)').bind('not-executed', 'ok')
    expect(await query(env.DB, 'SELECT action FROM audit')).toEqual([])
    expect(await reads.read<{ value: string }>('SELECT ? AS value', 'first')).toEqual([{ value: 'first' }])
  })
  it.each([
    { factory: createZoneSync, table: 'zones', column: 'zone_id' },
    { factory: createWorkerDomainSync, table: 'worker_domains', column: 'domain_id' },
  ])('$table 两个真实数据库与不同密钥并发执行不互串', async ({ factory, table, column }) => {
    const secondDb = (env as unknown as { MODULE_TEST_DB: D1Database }).MODULE_TEST_DB
    await applyD1Migrations(secondDb, migrations)
    for (const name of ['sync_locks', 'sync_runs', 'accounts', 'audit']) await exec(secondDb, `DELETE FROM ${name}`)
    async function instance(db: D1Database, label: string) {
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) as CryptoKey
      const sealed = await encryptToken(key, 'same-row', `fake-token-${label}`)
      await exec(db, 'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)',
        'same-row', label, `cf-${label}`, sealed.cipher, sealed.nonce)
      return factory(createModuleSyncDeps(db, key))
    }
    const first = await instance(env.DB, 'first')
    const second = await instance(secondDb, 'second')
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      const segments = url.pathname.split('/')
      const accountId = url.searchParams.get('account.id') ?? segments[segments.indexOf('accounts') + 1]
      const label = accountId === 'cf-first' ? 'first' : 'second'
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer fake-token-${label}`)
      const result = table === 'zones'
        ? [{ id: label, name: `${label}.example.com`, account: { id: accountId } }]
        : [{ id: label, hostname: `${label}.example.com`, service: 'worker', enabled: true }]
      return Response.json({ success: true, result })
    })
    try {
      const results = await Promise.all([
        runSync(env.DB, createExecutionContext(), { task: first, budget: new Budget(10) }),
        runSync(secondDb, createExecutionContext(), { task: second, budget: new Budget(10) }),
      ])
      expect(results.map(result => result.status)).toEqual(['ok', 'ok'])
      expect(await query(env.DB, `SELECT ${column} AS resource FROM ${table}`)).toEqual([{ resource: 'first' }])
      expect(await query(secondDb, `SELECT ${column} AS resource FROM ${table}`)).toEqual([{ resource: 'second' }])
    } finally { fetcher.mockRestore() }
  })
  it.each([zoneManifest, workersDomainManifest])('$id 停用POST不续跑，历史页保留实际截止时间', async manifest => {
    const deadline = '2099-01-01T00:00:00Z'
    await exec(env.DB, `INSERT INTO sync_runs (id, task, status, cursor, next_attempt_at)
      VALUES ('waiting', ?, 'partial', '0', ?)`, manifest.syncHistory!.taskId, deadline)
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ success: true, result: [] }))
    try {
      const response = await worker.fetch(request(`${manifest.prefix}/sync`, 'POST'), env, createExecutionContext())
      expect(response.status).toBe(410)
      expect(await response.text()).toContain('同步已停用')
      const html = await (await worker.fetch(request('/sync-runs'), env, createExecutionContext())).text()
      expect(html).toContain('同步历史')
      expect(html).toContain('2099-01-01 08:00:00')
      expect(html).not.toContain(deadline)
      expect(html).not.toContain('已排队')
      expect(fetcher).not.toHaveBeenCalled()
      expect(await query(env.DB, 'SELECT id FROM sync_runs')).toEqual([{ id: 'waiting' }])
      expect(await query(env.DB, 'SELECT name FROM sync_locks')).toHaveLength(0)
    } finally { fetcher.mockRestore() }
  })
  it('dashboard所有读取受同一D1预算约束，不能绕原始env.DB多读一次', async () => {
    let reads = 0
    const observed = interceptD1Reads(env.DB, async () => { reads++ })
    const bindings = { ...env, DB: observed }
    // 先填充密钥缓存，确保测量与有限预算请求使用相同的热缓存路径。
    expect((await worker.fetch(request('/dashboard'), bindings, createExecutionContext())).status).toBe(200)
    reads = 0
    const first = await worker.fetch(request('/dashboard'), bindings, createExecutionContext())
    expect(first.status).toBe(200)
    const needed = reads
    expect(needed).toBeGreaterThan(1)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const bounded = await worker.fetch(request('/dashboard'), { ...bindings, D1_QUERY_BUDGET: String(needed - 1) }, createExecutionContext())
      expect(bounded.status).not.toBe(200)
    } finally { spy.mockRestore() }
  })
})
