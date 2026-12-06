import { beforeEach, describe, expect, inject, it } from 'vitest'
import { applyD1Migrations, env } from 'cloudflare:test'
import { compileStatement, createReadPrepareDb, exec, query } from '../src/db/client'

const migrations = inject('migrations')
beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  await exec(env.DB, 'DELETE FROM accounts')
  await exec(env.DB, "INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES ('a', 'fixture', 'cf-a', 'cipher', 'nonce')")
  await exec(env.DB, "INSERT INTO zones (account_id, zone_id, name, status) VALUES ('a', 'zone-a', 'example.test', 'active')")
})

async function cacheApi() {
  const api = await import('../src/services/cache-identity').catch(() => null)
  expect(api?.incrementCacheVersion, '缓存版本服务尚未实现').toBeTypeOf('function')
  if (!api) throw new Error('缓存版本服务尚未实现')
  return api
}
async function stateApi() {
  const api = await import('../src/services/operation-state').catch(() => null)
  expect(api?.operationStateStatement, '操作状态服务尚未实现').toBeTypeOf('function')
  if (!api) throw new Error('操作状态服务尚未实现')
  return api
}

describe('账号模型不依赖旧资源表', () => {
  it('列表、详情和总览只查询账号并保留本地分页总数', async () => {
    const { listWorkspaceAccounts, loadAccountOverview, loadOverviewTotals } = await import('../src/services/workspace')
    const readDb = createReadPrepareDb(env.DB)
    const db = { ...readDb, read: async <T>(sql: string, ...args: import('../src/db/client').SqlValue[]): Promise<T[]> => {
      expect(sql).not.toMatch(/\b(?:FROM|JOIN)\s+(?:zones|dns_records|worker_domains)\b/i)
      return readDb.read<T>(sql, ...args)
    } }
    expect(await listWorkspaceAccounts(db)).toEqual({ rows: [{ id: 'a', name: 'fixture', cf_account_id: 'cf-a', scopes: null, scopes_probed_at: null }], total: 1, page: 1, pageSize: 50 })
    expect(await loadAccountOverview(db, 'a')).toEqual({ id: 'a', name: 'fixture', cf_account_id: 'cf-a', scopes: null, scopes_probed_at: null })
    expect(await loadOverviewTotals(db)).toEqual({ accounts: 1 })
    expect(await loadOverviewTotals(db, 'missing')).toEqual({ accounts: 0 })
  })
})

describe('公共缓存与操作状态能力', () => {
  it('不存在版本行读取为零，声明式增量按作用域隔离且不能直接执行', async () => {
    const { getCacheVersion, incrementCacheVersion } = await cacheApi()
    const scope = { target: 'zone' as const, accountId: 'a' }
    expect(await getCacheVersion(createReadPrepareDb(env.DB), scope)).toBe(0)
    const pending = incrementCacheVersion(scope)
    expect('run' in pending || 'all' in pending || 'raw' in pending).toBe(false)
    expect(await getCacheVersion(env.DB, scope)).toBe(0)
    await env.DB.batch([compileStatement(env.DB, pending), compileStatement(env.DB, incrementCacheVersion(scope))])
    expect(await getCacheVersion(env.DB, scope)).toBe(2)
    expect(await getCacheVersion(env.DB, { target: 'dns-records', accountId: 'a', zoneId: 'zone-a' })).toBe(0)
    expect(() => incrementCacheVersion({ target: 'dns-records', accountId: 'a' })).toThrow()
    expect(() => incrementCacheVersion({ target: 'zone', accountId: 'a', zoneId: 'zone-a' })).toThrow()
  })

  it('读/写和 Zone 操作状态彼此隔离，不保存调用方的自由错误内容', async () => {
    const { operationStateStatement, readOperationStates } = await stateApi()
    const scope = { module: 'dns-records', accountId: 'a', zoneId: 'zone-a', operation: 'read' as const }
    const failure = { result: 'failed' as const, kind: 'other' as const, stage: 'upstream' as const,
      checkedAt: '2026-01-01T00:00:00.000Z', rawBody: 'fixture-private-error', token: 'fixture-private-token' }
    const pending = operationStateStatement(scope, failure)
    expect(JSON.stringify(pending)).not.toContain('fixture-private')
    expect(await readOperationStates(env.DB, 'a')).toHaveLength(0)
    await env.DB.batch([
      compileStatement(env.DB, pending),
      compileStatement(env.DB, operationStateStatement({ ...scope, operation: 'write' }, {
        result: 'ok', httpStatus: 200, checkedAt: '2026-01-02T00:00:00.000Z',
      })),
    ])
    expect(await query(env.DB, 'SELECT operation, result, kind, http_status FROM operation_state ORDER BY operation'))
      .toEqual([{ operation: 'read', result: 'failed', kind: 'other', http_status: null }, { operation: 'write', result: 'ok', kind: null, http_status: 200 }])
    expect(await readOperationStates(createReadPrepareDb(env.DB), 'b')).toHaveLength(0)
    expect(() => operationStateStatement(scope, { result: 'ok', httpStatus: 403, checkedAt: '2026-01-03T00:00:00.000Z' })).toThrow()
  })

  it('规范作用域可往返，非法或非规范参数不被当成全局或其他账号', async () => {
    const api = await import('../src/sync/scope').catch(() => null)
    expect(api?.encodeSyncScope, '作用域编码服务尚未实现').toBeTypeOf('function')
    if (!api) throw new Error('作用域编码服务尚未实现')
    const { encodeSyncScope, decodeSyncScope } = api
    expect(encodeSyncScope({})).toBe('global')
    expect(encodeSyncScope({ accountId: 'a' })).toBe('["a"]')
    expect(encodeSyncScope({ accountId: 'a', zoneId: 'zone-a' })).toBe('["a","zone-a"]')
    expect(decodeSyncScope('global')).toEqual({})
    expect(decodeSyncScope('["a","zone-a"]')).toEqual({ accountId: 'a', zoneId: 'zone-a' })
    expect(() => encodeSyncScope({ zoneId: 'zone-a' })).toThrow()
    expect(() => encodeSyncScope({ accountId: ' a ' })).toThrow()
    for (const key of ['', 'null', '{}', '["a",null]', '["a","zone-a","extra"]', '[ "a" ]']) {
      expect(() => decodeSyncScope(key)).toThrow()
    }
  })
})
