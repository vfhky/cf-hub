import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import { applyD1Migrations, env } from 'cloudflare:test'
import { exec, query } from '../../src/db/client'
import { clearMeta, seedSetup } from '../helpers/seed'
import { getEncKey } from '../../src/services/secrets'
import { encryptToken } from '../../src/crypto/token'
import { createModuleSyncDeps } from '../../src/services/module-deps'
import { createZoneSync } from '../../src/modules/zone/sync'
import { runSync } from '../../src/sync/runner'
import { Budget } from '../../src/services/budget'
import { SYNC_LIMITS } from '../../src/config'

const migrations = inject('migrations')
const passphrase = 'fixture-passphrase-for-reliability-suite'
const ctx = { waitUntil: () => {} }
let key: CryptoKey
let fetcher: ReturnType<typeof vi.fn>

function reply(result: unknown, info?: unknown, status = 200): Response {
  return Response.json({ success: status === 200, result, result_info: info, errors: status === 403 ? [{ code: 9109 }] : [] }, { status })
}
function cfZone(id: string, accountId = 'a') {
  return { id, name: `${id}.example.test`, status: 'active', paused: false, account: { id: `cf-${accountId}` } }
}
function firstPage(total = 100): Response {
  return reply(Array.from({ length: 50 }, (_, i) => cfZone(`fresh-${i}`)), { page: 1, count: 50, per_page: 50, total_count: total, total_pages: 2 })
}
async function run(id = 'reliable', budget = 10) {
  return runSync(env.DB, ctx, { task: createZoneSync(createModuleSyncDeps(env.DB, key)), runId: id, budget: new Budget(budget) })
}
async function cursor(id = 'reliable') {
  const row = (await query<{ cursor: string | null }>(env.DB, 'SELECT cursor FROM sync_runs WHERE id = ?', id))[0]!
  return JSON.parse(row.cursor!)
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  for (const table of ['accounts', 'sync_runs', 'sync_locks', 'audit']) await exec(env.DB, `DELETE FROM ${table}`)
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: 'fixture', password: 'fixture-password-for-reliability-suite', passphrase })
  key = await getEncKey(env.DB, passphrase)
  for (const id of ['a', 'b']) {
    const token = await encryptToken(key, id, 'fixture-only-token')
    await exec(env.DB, 'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)', id, id, `cf-${id}`, token.cipher, token.nonce)
    await exec(env.DB, 'INSERT INTO zones (account_id, zone_id, name, status) VALUES (?, ?, ?, ?)', id, `old-${id}`, `${id}.example.test`, 'active')
  }
  fetcher = vi.fn(async () => reply([]))
  vi.stubGlobal('fetch', fetcher)
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('同步失败隔离和完整性', () => {
  it('forbidden_account_does_not_starve_next：两轮都刷新健康账号，失败轮次不冒充成功', async () => {
    fetcher.mockImplementation(async (input: Request | URL | string) => {
      const account = new URL(String(input)).searchParams.get('account.id')
      return account === 'cf-a' ? reply(null, undefined, 403) : reply([cfZone('fresh-b', 'b')])
    })
    expect((await run('one')).status).toBe('failed')
    expect(await query(env.DB, "SELECT zone_id FROM zones WHERE account_id = 'b' AND zone_id = 'fresh-b'"))
      .toEqual([{ zone_id: 'fresh-b' }])
    expect((await run('two')).status).toBe('failed')
    expect(fetcher.mock.calls.map(call => new URL(String(call[0])).searchParams.get('account.id')))
      .toEqual(['cf-a', 'cf-b', 'cf-a', 'cf-b'])
    expect(await query(env.DB, "SELECT zone_id FROM zones WHERE account_id = 'a'")).toEqual([{ zone_id: 'old-a' }])
  })

  it('inconsistent_final_page_keeps_cache：50+1 不能证明声明总量100的完整快照', async () => {
    fetcher.mockImplementation(async (input: Request | URL | string) => {
      const url = new URL(String(input))
      if (url.searchParams.get('account.id') === 'cf-b') return reply([])
      const page = Number(url.searchParams.get('page'))
      return page === 1 ? firstPage() : reply([cfZone('last')], { page: 2, count: 1, per_page: 50, total_count: 100, total_pages: 2 })
    })
    expect((await run()).status).toBe('partial')
    expect(await query(env.DB, "SELECT zone_id, visibility FROM zones WHERE account_id = 'a' AND zone_id = 'old-a'"))
      .toEqual([{ zone_id: 'old-a', visibility: 'unknown' }])
    expect((await cursor()).page).toBe(1)
    expect(await query(env.DB, "SELECT result FROM operation_state WHERE module = 'zone' AND account_id = 'a'"))
      .toEqual([{ result: 'failed' }])
  })

  it('duplicate_page_ids_restart：跨页重复不能去重后当作完整成功', async () => {
    fetcher.mockImplementation(async (input: Request | URL | string) => {
      const url = new URL(String(input))
      if (url.searchParams.get('account.id') === 'cf-b') return reply([])
      const page = Number(url.searchParams.get('page'))
      return reply(Array.from({ length: 50 }, (_, i) => cfZone(`fresh-${i}`)), { page, count: 50, per_page: 50, total_count: 100, total_pages: 2 })
    })
    expect((await run()).status).toBe('partial')
    expect((await cursor()).page).toBe(1)
    expect(await query(env.DB, "SELECT zone_id FROM zones WHERE account_id = 'a' AND zone_id = 'old-a'"))
      .toEqual([{ zone_id: 'old-a' }])
    expect(await query(env.DB, "SELECT resource_id FROM sync_seen WHERE run_id = 'reliable' AND account_id = 'a'")).toHaveLength(0)
  })

  it('未完整的健康第一页不能清除已有读取失败证据', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    fetcher.mockImplementation(async () => reply(['invalid-zone']))
    expect((await run()).status).toBe('partial')
    fetcher.mockImplementation(async () => firstPage())
    expect((await run('reliable', 1)).status).toBe('deferred')
    vi.setSystemTime(new Date(Date.now() + SYNC_LIMITS.retrySeconds * 1000))
    expect((await run('reliable', 1)).status).toBe('partial')
    expect(await query(env.DB, "SELECT result FROM operation_state WHERE module = 'zone' AND account_id = 'a'"))
      .toEqual([{ result: 'failed' }])
    expect(await query(env.DB, "SELECT scopes_probed_at FROM accounts WHERE id = 'a'"))
      .toEqual([{ scopes_probed_at: null }])
  })

  it('后页省略元数据不能提前结束已声明三页的快照', async () => {
    fetcher.mockImplementation(async (input: Request | URL | string) => {
      const page = Number(new URL(String(input)).searchParams.get('page'))
      return page === 1 ? reply(Array.from({ length: 50 }, (_, i) => cfZone(`first-${i}`)), { page: 1, total_pages: 3 })
        : reply([cfZone('last')])
    })
    expect((await run()).status).toBe('partial')
    expect((await cursor()).page).toBe(1)
    expect(await query(env.DB, "SELECT visibility FROM zones WHERE zone_id = 'old-a'"))
      .toEqual([{ visibility: 'unknown' }])
  })

  it('后页省略元数据时，冻结的末页声明仍可证明结束', async () => {
    fetcher.mockImplementation(async (input: Request | URL | string) => {
      const page = Number(new URL(String(input)).searchParams.get('page'))
      return page === 1 ? firstPage() : reply(Array.from({ length: 50 }, (_, i) => cfZone(`last-${i}`)))
    })
    expect((await run('reliable', 2)).status).toBe('partial')
    expect((await cursor()).accountIndex).toBe(1)
    expect((await cursor()).page).toBe(1)
    expect(await query(env.DB, "SELECT visibility FROM zones WHERE zone_id = 'old-a'"))
      .toEqual([{ visibility: 'unseen' }])
  })

  it('声明页数变动但不提供总量时也重启快照', async () => {
    fetcher.mockImplementation(async (input: Request | URL | string) => {
      const url = new URL(String(input))
      const page = Number(url.searchParams.get('page'))
      const records = Array.from({ length: 50 }, (_, i) => cfZone(`page-${page}-${i}`))
      return reply(records, { page, count: 50, per_page: 50, total_pages: page === 1 ? 3 : 2 })
    })
    expect((await run()).status).toBe('partial')
    expect((await cursor()).page).toBe(1)
    expect(await query(env.DB, "SELECT visibility FROM zones WHERE zone_id = 'old-a'"))
      .toEqual([{ visibility: 'unknown' }])
  })

  it('changing_total_restarts_only_current_account：后页变更总量时保留账号位置并重启', async () => {
    fetcher.mockImplementation(async (input: Request | URL | string) => {
      const url = new URL(String(input))
      if (url.searchParams.get('account.id') === 'cf-b') return reply([])
      const page = Number(url.searchParams.get('page'))
      return page === 1 ? firstPage(53) : reply(Array.from({ length: 4 }, (_, i) => cfZone(`last-${i}`)),
        { page: 2, count: 4, per_page: 50, total_count: 54, total_pages: 2 })
    })
    expect((await run()).status).toBe('partial')
    expect((await cursor()).accountIndex).toBe(0)
    expect((await cursor()).page).toBe(1)
    expect(await query(env.DB, "SELECT zone_id FROM zones WHERE account_id = 'b'")).toEqual([{ zone_id: 'old-b' }])
  })

  it.each([429, 500, 200])('nonpermission_error_is_visible：HTTP %i 不留下虚假权限验证成功', async status => {
    fetcher.mockImplementation(async () => reply(status === 200 ? ['invalid-zone'] : null, undefined, status))
    expect((await run()).status).toBe('partial')
    expect(await query(env.DB, "SELECT result, http_status FROM operation_state WHERE module = 'zone' AND account_id = 'a' AND operation = 'read'"))
      .toEqual([{ result: 'failed', http_status: status }])
    expect(await query(env.DB, "SELECT scopes_probed_at FROM accounts WHERE id = 'a'")).toEqual([{ scopes_probed_at: null }])
    expect(await query(env.DB, "SELECT result FROM audit WHERE result = 'failed'")).toHaveLength(1)
  })

  it('网络失败可见但没有伪造 HTTP 状态码', async () => {
    fetcher.mockRejectedValue(new Error('fixture-private-network-detail'))
    expect((await run()).status).toBe('partial')
    expect(await query(env.DB, "SELECT result, http_status FROM operation_state WHERE account_id = 'a'"))
      .toEqual([{ result: 'failed', http_status: null }])
    expect(await query(env.DB, 'SELECT target FROM audit')).toEqual([{ target: null }])
  })

  it('旧 v1 多页只重启当前账号，保留已完成位置', async () => {
    await exec(env.DB, `INSERT INTO sync_runs (id, task, status, cursor) VALUES ('reliable', 'syncZones', 'partial', ?)`,
      JSON.stringify({ version: 1, accounts: ['a', 'b'], accountIndex: 1, page: 2 }))
    await run()
    expect(fetcher.mock.calls.map(call => {
      const url = new URL(String(call[0]))
      return [url.searchParams.get('account.id'), url.searchParams.get('page')]
    })).toEqual([['cf-b', '1']])
  })

  it('当前账号已在本地删除时跳过，不把缺账号当作空快照', async () => {
    await exec(env.DB, `INSERT INTO sync_runs (id, task, status, cursor) VALUES ('reliable', 'syncZones', 'partial', ?)`,
      JSON.stringify({ version: 1, accounts: ['a', 'b'], accountIndex: 0, page: 1 }))
    await exec(env.DB, "DELETE FROM accounts WHERE id = 'a'")
    expect((await run()).status).toBe('ok')
    expect(fetcher.mock.calls.map(call => new URL(String(call[0])).searchParams.get('account.id'))).toEqual(['cf-b'])
  })

  it('zero_zone_view_preserves_dns：完整空列表只能标不可见，不删除缓存资格', async () => {
    await exec(env.DB, `INSERT INTO dns_records (account_id, zone_id, record_id, type, name, content, ttl, record_json)
      VALUES ('a', 'old-a', 'record', 'TXT', 'a.example.test', 'fixture', 1, '{}')`)
    await exec(env.DB, `INSERT INTO operation_state (module, account_id, scope_id, zone_id, operation, result, checked_at)
      VALUES ('dns-records', 'a', 'old-a', 'old-a', 'read', 'ok', '2026-01-01T00:00:00.000Z')`)
    expect((await run()).status).toBe('ok')
    expect(await query(env.DB, "SELECT visibility FROM zones WHERE account_id = 'a'")).toEqual([{ visibility: 'unseen' }])
    expect(await query(env.DB, 'SELECT record_id FROM dns_records')).toEqual([{ record_id: 'record' }])
    expect(await query(env.DB, "SELECT module FROM operation_state WHERE module = 'dns-records'"))
      .toEqual([{ module: 'dns-records' }])
  })

  it('zone_visible_again_reuses_identity：恢复可见时不重建父行或丢失 DNS', async () => {
    await exec(env.DB, "UPDATE zones SET visibility = 'unseen' WHERE account_id = 'a'")
    await exec(env.DB, `INSERT INTO dns_records (account_id, zone_id, record_id, type, name, ttl, record_json)
      VALUES ('a', 'old-a', 'record', 'TXT', 'a.example.test', 1, '{}')`)
    fetcher.mockImplementation(async (input: Request | URL | string) => {
      const account = new URL(String(input)).searchParams.get('account.id')
      return reply([cfZone(account === 'cf-a' ? 'old-a' : 'old-b', account === 'cf-a' ? 'a' : 'b')])
    })
    expect((await run()).status).toBe('ok')
    expect(await query(env.DB, "SELECT visibility FROM zones WHERE account_id = 'a'")).toEqual([{ visibility: 'seen' }])
    expect(await query(env.DB, 'SELECT record_id FROM dns_records')).toEqual([{ record_id: 'record' }])
  })
})
