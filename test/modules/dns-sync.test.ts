import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import { applyD1Migrations, env } from 'cloudflare:test'
import { exec, query } from '../../src/db/client'
import { Budget } from '../../src/services/budget'
import { createModuleSyncDeps, createModuleRouteDeps } from '../../src/services/module-deps'
import { withD1Budget } from '../../src/services/d1-budget'
import { SYNC_LIMITS } from '../../src/config'
import { dnsManifest } from '../../src/modules/dns/manifest'
import { Hono } from 'hono'
import { runSync } from '../../src/sync/runner'
import { encryptToken } from '../../src/crypto/token'
import { getEncKey } from '../../src/services/secrets'
import { clearMeta, seedSetup } from '../helpers/seed'

const migrations = inject('migrations')
let key: CryptoKey
async function task(scope = { accountId: 'a', zoneId: 'x' }) {
  const api = await import('../../src/modules/dns/sync').catch(() => null)
  expect(api?.createDnsSync, '按Zone的DNS同步尚未实现').toBeTypeOf('function')
  if (!api) throw new Error('DNS同步尚未实现')
  return api.createDnsSync(createModuleSyncDeps(env.DB, key), scope)
}
function cfResponse(result: unknown, info?: Record<string, unknown>) {
  return Response.json({ success: true, result, ...(info === undefined ? {} : { result_info: info }) })
}
function record(id: string, fields: Record<string, unknown> = {}) {
  return { id, type: 'A', name: 'www.x.example.test', content: '192.0.2.1', ttl: 300,
    proxied: false, proxiable: true, meta: {}, ...fields }
}
function upstream(zone: unknown = { id: 'x', name: 'x.example.test', account: { id: 'cf-a' } }, records: unknown = [], info?: Record<string, unknown>) {
  return vi.fn(async (url: unknown) => new URL(String(url)).pathname === '/client/v4/zones/x'
    ? cfResponse(zone) : cfResponse(records, info))
}
async function cache(account: string, zone: string, id = 'old') {
  await exec(env.DB, `INSERT INTO dns_records (account_id, zone_id, record_id, type, name, content, ttl, record_json)
    VALUES (?, ?, ?, 'A', ?, '192.0.2.9', 300, ?)`, account, zone, id, `old.${zone}.example.test`, JSON.stringify(record(id)))
}
beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  for (const table of ['accounts', 'sync_runs', 'sync_locks', 'audit']) await exec(env.DB, `DELETE FROM ${table}`)
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: 'fixture', password: 'fixture-password-for-dns-sync-suite', passphrase: 'fixture-passphrase-for-dns-sync-suite' })
  key = await getEncKey(env.DB, 'fixture-passphrase-for-dns-sync-suite')
  for (const account of ['a', 'b']) {
    const sealed = await encryptToken(key, account, 'fixture-cf-token-not-a-real-credential')
    await exec(env.DB, 'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)', account, account, `cf-${account}`, sealed.cipher, sealed.nonce)
    for (const zone of ['x', 'y']) await exec(env.DB, "INSERT INTO zones (account_id, zone_id, name, status) VALUES (?, ?, ?, 'active')", account, zone, `${zone}.example.test`)
  }
  vi.stubGlobal('fetch', upstream())
})
afterEach(() => vi.unstubAllGlobals())

describe('严格Zone前置归属与共享CF预算', () => {
  it.each([
    { zone: { id: 'x', name: 'x.example.test', account: { id: 'cf-b' } } },
    { zone: { id: 'x', name: 'x.example.test' } },
    { zone: { name: 'x.example.test', account: { id: 'cf-a' } } },
    { zone: { id: 'wrong', name: 'x.example.test', account: { id: 'cf-a' } } },
    { zone: [{ id: 'x', name: 'x.example.test', account: { id: 'cf-a' } }] },
  ])('wrong_cf_owner_fails_closed：%j不读取DNS或改缓存', async ({ zone }) => {
    await cache('a', 'x')
    vi.stubGlobal('fetch', upstream(zone, [record('new')]))
    await runSync(env.DB, { waitUntil: () => {} }, { task: await task(), budget: new Budget(2) })
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
    expect(await query(env.DB, "SELECT record_id FROM dns_records WHERE account_id='a' AND zone_id='x'")).toEqual([{ record_id: 'old' }])
    expect(await query(env.DB, "SELECT module, scope_id, result, stage FROM operation_state WHERE account_id='a'")).toEqual([{ module: 'dns-records', scope_id: 'x', result: 'failed', stage: 'validation' }])
    expect(await query(env.DB, "SELECT action FROM audit WHERE result='ok'")).toHaveLength(0)
  })
  it('minimum_two_calls_reserved：1次预算不得发出第一请求或伪造失败', async () => {
    const result = await runSync(env.DB, { waitUntil: () => {} }, { task: await task(), budget: new Budget(1) })
    expect(result.processed).toBe(0)
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(await query(env.DB, 'SELECT module FROM operation_state')).toHaveLength(0)
  })
  it('真实手动DNS入口在最低可执行D1额度仍保留响应预算并释放锁', async () => {
    const syncApi = await import('../../src/modules/dns/sync')
    const limit = SYNC_LIMITS.startD1 + SYNC_LIMITS.pageD1 + SYNC_LIMITS.finishD1 + SYNC_LIMITS.manualResponseD1
    const d1Budget = new Budget(limit)
    const deps = createModuleRouteDeps(withD1Budget(env.DB, d1Budget), key, new Budget(2), d1Budget,
      { manifest: dnsManifest, createRoutes: () => new Hono(), createSync: syncApi.createDnsSync })
    const pending: Promise<unknown>[] = []
    const state = await deps.scheduleSync({ waitUntil: promise => { pending.push(promise) } }, { accountId: 'a', zoneId: 'x' })
    expect(state).toBe('queued')
    await Promise.all(pending)
    expect(await query(env.DB, 'SELECT status FROM sync_runs')).toEqual([{ status: 'ok' }])
    expect(d1Budget.remaining).toBeGreaterThanOrEqual(SYNC_LIMITS.manualResponseD1)
    expect(await query(env.DB, 'SELECT name FROM sync_locks')).toHaveLength(0)
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
  })
  it('无响应的DNS网络失败保存NULL HTTP状态，不沿用Zone的200', async () => {
    vi.stubGlobal('fetch', vi.fn(async url => {
      if (new URL(String(url)).pathname.endsWith('/zones/x')) return cfResponse({ id: 'x', name: 'x.example.test', account: { id: 'cf-a' } })
      throw new Error('fixture-private-network-detail')
    }))
    await runSync(env.DB, { waitUntil: () => {} }, { task: await task(), budget: new Budget(2) })
    expect(await query(env.DB, 'SELECT stage, http_status FROM operation_state')).toEqual([{ stage: 'upstream', http_status: null }])
    expect(JSON.stringify(await query(env.DB, 'SELECT * FROM audit'))).not.toContain('fixture-private-network-detail')
  })
  it('无Zone或游标账号错配不能调用CF', async () => {
    const api = await import('../../src/modules/dns/sync').catch(() => null)
    expect(api?.createDnsSync).toBeTypeOf('function')
    if (!api) return
    expect(() => api.createDnsSync(createModuleSyncDeps(env.DB, key))).toThrow()
    const sync = await task()
    await expect(sync.runPage('b', 1, new Budget(2))).rejects.toThrow()
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it('本地目标删除后不访问CF也不把其他Zone当成空快照', async () => {
    const sync = await task()
    await exec(env.DB, "DELETE FROM zones WHERE account_id='a' AND zone_id='x'")
    expect((await sync.runPage('a', 1, new Budget(2))).status).toBe('skipped')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
})

describe('真实D1完整快照与状态隔离', () => {
  it('dns_empty_full_snapshot_prunes_only_own_zone：空成功也保留读取证据和保鲜资格', async () => {
    await cache('a', 'x'); await cache('a', 'y'); await cache('b', 'x')
    const result = await runSync(env.DB, { waitUntil: () => {} }, { task: await task(), budget: new Budget(2) })
    expect(result.status).toBe('ok')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
    expect(await query(env.DB, 'SELECT account_id, zone_id FROM dns_records ORDER BY account_id, zone_id')).toEqual([{ account_id: 'a', zone_id: 'y' }, { account_id: 'b', zone_id: 'x' }])
    expect(await query(env.DB, 'SELECT module, scope_id, operation, result FROM operation_state')).toEqual([{ module: 'dns-records', scope_id: 'x', operation: 'read', result: 'ok' }])
    expect(await query(env.DB, 'SELECT target, account_id, scope_id, version FROM cache_versions')).toEqual([{ target: 'dns-records', account_id: 'a', scope_id: 'x', version: 1 }])
    expect(await query(env.DB, 'SELECT scope_key, status FROM sync_runs')).toEqual([{ scope_key: '["a","x"]', status: 'ok' }])
    expect(vi.mocked(fetch).mock.calls.map(call => new URL(String(call[0])).pathname)).toEqual(['/client/v4/zones/x', '/client/v4/zones/x/dns_records'])
    expect(new URL(String(vi.mocked(fetch).mock.calls[1]![0])).searchParams.get('per_page')).toBe('50')
  })
  it('结构化记录缺失content保持NULL；JSON与查询列同批更新', async () => {
    const raw = record('srv', { type: 'SRV', content: undefined, data: { service: '_fixture', target: 'srv.x.example.test', port: 443 }, settings: { ipv4_only: false }, comment: 'fixture', tags: ['fixture:tag'] })
    vi.stubGlobal('fetch', upstream(undefined, [raw]))
    expect((await runSync(env.DB, { waitUntil: () => {} }, { task: await task(), budget: new Budget(2) })).status).toBe('ok')
    const rows = await query<{ content: string | null; record_json: string }>(env.DB, 'SELECT content, record_json FROM dns_records')
    expect(rows[0]?.content).toBeNull()
    expect(JSON.parse(rows[0]!.record_json)).toEqual(JSON.parse(JSON.stringify(raw)))
  })
  it('第一页不能清除完整性失败；每页都先核对Zone归属再读offset页', async () => {
    await cache('a', 'x')
    await exec(env.DB, `INSERT INTO operation_state (module, account_id, scope_id, zone_id, operation, result, kind, stage, checked_at)
      VALUES ('dns-records', 'a', 'x', 'x', 'read', 'failed', 'other', 'validation', '2026-12-01T00:00:00Z')`)
    vi.stubGlobal('fetch', vi.fn(async url => {
      const parsed = new URL(String(url))
      if (parsed.pathname.endsWith('/dns_records')) {
        const page = Number(parsed.searchParams.get('page'))
        return cfResponse(page === 1 ? Array.from({ length: 50 }, (_, i) => record(`r${i}`)) : [record('r50')],
          { page, per_page: 50, count: page === 1 ? 50 : 1, total_count: 51, total_pages: 2 })
      }
      return cfResponse({ id: 'x', name: 'x.example.test', account: { id: 'cf-a' } })
    }))
    const sync = await task()
    expect((await runSync(env.DB, { waitUntil: () => {} }, { task: sync, budget: new Budget(2) })).status).toBe('partial')
    expect(await query(env.DB, 'SELECT result FROM operation_state')).toEqual([{ result: 'failed' }])
    expect(await query(env.DB, "SELECT record_id FROM dns_records WHERE record_id='old'")).toHaveLength(1)
    expect((await runSync(env.DB, { waitUntil: () => {} }, { task: sync, budget: new Budget(2) })).status).toBe('ok')
    expect(await query(env.DB, 'SELECT result FROM operation_state')).toEqual([{ result: 'ok' }])
    expect(await query(env.DB, 'SELECT COUNT(*) AS count FROM dns_records')).toEqual([{ count: 51 }])
    expect(vi.mocked(fetch).mock.calls.map(call => new URL(String(call[0])).pathname)).toEqual([
      '/client/v4/zones/x', '/client/v4/zones/x/dns_records', '/client/v4/zones/x', '/client/v4/zones/x/dns_records'])
    expect(new URL(String(vi.mocked(fetch).mock.calls[3]![0])).searchParams.get('page')).toBe('2')
  })
  it.each([
    { records: [record('dup'), record('dup')] }, { records: [record('outside', { name: 'outside.example.test' })] },
    { records: [record('bad', { ttl: 0 })] },
  ])('重复、越界或畸形记录不得prune旧缓存 %j', async ({ records }) => {
    await cache('a', 'x')
    vi.stubGlobal('fetch', upstream(undefined, records))
    await runSync(env.DB, { waitUntil: () => {} }, { task: await task(), budget: new Budget(2) })
    expect(await query(env.DB, "SELECT record_id FROM dns_records WHERE record_id='old'")).toHaveLength(1)
    expect(await query(env.DB, "SELECT result FROM operation_state WHERE module='dns-records'")).toEqual([{ result: 'failed' }])
  })
  it.each([403, 429])('DNS列表HTTP%s只记录该Zone读取失败，不污染Zone/其他DNS权限', async status => {
    await cache('a', 'x')
    vi.stubGlobal('fetch', vi.fn(async url => String(url).endsWith('/zones/x')
      ? cfResponse({ id: 'x', name: 'x.example.test', account: { id: 'cf-a' } })
      : Response.json({ success: false, errors: [{ message: 'fixture-private-dns-content' }] }, { status })))
    await runSync(env.DB, { waitUntil: () => {} }, { task: await task(), budget: new Budget(2) })
    expect(await query(env.DB, 'SELECT module, scope_id, operation, http_status FROM operation_state')).toEqual([{ module: 'dns-records', scope_id: 'x', operation: 'read', http_status: status }])
    expect((await query<{ scopes: string | null }>(env.DB, "SELECT scopes FROM accounts WHERE id='a'"))[0]?.scopes).toBeNull()
    expect(await query(env.DB, "SELECT record_id FROM dns_records WHERE record_id='old'")).toHaveLength(1)
    expect(JSON.stringify(await query(env.DB, 'SELECT * FROM audit'))).not.toContain('fixture-private-dns-content')
  })
})
