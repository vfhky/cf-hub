import { beforeEach, describe, expect, inject, it } from 'vitest'
import { applyD1Migrations, env } from 'cloudflare:test'
import { exec, query } from '../src/db/client'

// 旧缓存迁移契约单独验证；实时证据迁移由 live-write-migration.test.ts 覆盖。
const migrations = inject('migrations').filter(item => item.name < '0008')
const legacyCursor = '{"version":1,"accounts":["a","b"],"accountIndex":0,"page":2}'

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations.filter(item => item.name < '0006'))
  for (const table of ['accounts', 'sync_runs', 'audit']) await exec(env.DB, `DELETE FROM ${table}`)
  for (const id of ['a', 'b']) {
    await exec(env.DB, 'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce, scopes_probed_at) VALUES (?, ?, ?, ?, ?, ?)',
      id, `fixture-${id}`, `cf-${id}`, `cipher-${id}`, `nonce-${id}`, '2026-01-01T00:00:00.000Z')
    await exec(env.DB, 'INSERT INTO zones (account_id, zone_id, name, status) VALUES (?, ?, ?, ?)', id, 'shared', `${id}.example.test`, 'active')
  }
  await exec(env.DB, 'INSERT INTO zones (account_id, zone_id, name, status) VALUES (?, ?, ?, ?)', 'a', 'a-only', 'only.example.test', 'active')
  await exec(env.DB, 'INSERT INTO sync_runs (id, task, status, cursor) VALUES (?, ?, ?, ?)', 'legacy-run', 'syncZones', 'partial', legacyCursor)
  await exec(env.DB, 'INSERT INTO audit (ts, account, action, result) VALUES (?, ?, ?, ?)', '2026-01-01T00:00:00.000Z', 'a', 'fixture', 'ok')
  await applyD1Migrations(env.DB, migrations.filter(item => item.name >= '0006'))
})

async function requireTable(name: string): Promise<void> {
  expect(await query(env.DB, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name)).toEqual([{ name }])
}
async function insertRecord(accountId = 'a', zoneId = 'shared', recordId = 'record'): Promise<void> {
  await exec(env.DB, `INSERT INTO dns_records (account_id, zone_id, record_id, type, name, content, ttl, record_json)
    VALUES (?, ?, ?, 'SRV', '_service._tcp.example.test', NULL, 1, ?)`, accountId, zoneId, recordId,
    '{"id":"record","type":"SRV","name":"_service._tcp.example.test","ttl":1,"data":{"port":443}}')
}

describe('工作台数据迁移', () => {
  it('defaults_preserve_legacy：保留密文、探测时间、审计和旧 partial cursor，不猜测验证成功', async () => {
    await expect(query(env.DB, 'SELECT scope_key, last_attempt_at, next_attempt_at, status, cursor FROM sync_runs WHERE id = ?', 'legacy-run'))
      .resolves.toEqual([{ scope_key: 'global', last_attempt_at: null, next_attempt_at: null, status: 'partial', cursor: legacyCursor }])
    expect(await query(env.DB, 'SELECT token_cipher, nonce, scopes_probed_at FROM accounts WHERE id = ?', 'a'))
      .toEqual([{ token_cipher: 'cipher-a', nonce: 'nonce-a', scopes_probed_at: '2026-01-01T00:00:00.000Z' }])
    expect(await query(env.DB, 'SELECT visibility FROM zones WHERE account_id = ? ORDER BY zone_id', 'a'))
      .toEqual([{ visibility: 'unknown' }, { visibility: 'unknown' }])
    expect(await query(env.DB, 'SELECT action FROM audit')).toEqual([{ action: 'fixture' }])
    expect(await query(env.DB, 'SELECT module FROM operation_state')).toHaveLength(0)
    await applyD1Migrations(env.DB, migrations)
    expect(await query(env.DB, 'SELECT cursor FROM sync_runs WHERE id = ?', 'legacy-run')).toEqual([{ cursor: legacyCursor }])
  })

  it('dns_composite_fk：同记录 ID 可属于不同账号，不能写入其他账号的 Zone', async () => {
    await requireTable('dns_records')
    await insertRecord('a')
    await insertRecord('b')
    expect(await query(env.DB, 'SELECT account_id, zone_id, record_id FROM dns_records ORDER BY account_id'))
      .toEqual([{ account_id: 'a', zone_id: 'shared', record_id: 'record' }, { account_id: 'b', zone_id: 'shared', record_id: 'record' }])
    await expect(insertRecord('b', 'a-only')).rejects.toThrow()
    await expect(insertRecord('a')).rejects.toThrow()
    expect(await query(env.DB, 'SELECT account_id FROM dns_records ORDER BY account_id')).toEqual([{ account_id: 'a' }, { account_id: 'b' }])
  })

  it('保留结构化记录和缺失 content，不将其变成可回写的空字符串', async () => {
    await requireTable('dns_records')
    await insertRecord()
    expect(await query(env.DB, "SELECT content, priority, json_extract(record_json, '$.data.port') AS port FROM dns_records"))
      .toEqual([{ content: null, priority: null, port: 443 }])
    await expect(exec(env.DB, `INSERT INTO dns_records (account_id, zone_id, record_id, type, name, ttl, record_json)
      VALUES ('a', 'shared', 'bad-json', 'TXT', 'example.test', 1, 'not-json')`)).rejects.toThrow()
  })

  it('scope_constraints：版本作用域与外键身份不能混用', async () => {
    await requireTable('cache_versions')
    await exec(env.DB, "INSERT INTO cache_versions (target, account_id, scope_id, version) VALUES ('zone', 'a', '', 3)")
    await exec(env.DB, "INSERT INTO cache_versions (target, account_id, scope_id, zone_id, version) VALUES ('dns-records', 'a', 'shared', 'shared', 4)")
    await expect(exec(env.DB, "INSERT INTO cache_versions (target, account_id, scope_id) VALUES ('dns-records', 'b', '')")).rejects.toThrow()
    await expect(exec(env.DB, "INSERT INTO cache_versions (target, account_id, scope_id, zone_id) VALUES ('dns-records', 'b', 'a-only', 'a-only')")).rejects.toThrow()
    await expect(exec(env.DB, "INSERT INTO cache_versions (target, account_id, scope_id, zone_id) VALUES ('zone', 'a', 'shared', 'shared')")).rejects.toThrow()
    await expect(exec(env.DB, "INSERT INTO cache_versions (target, account_id, scope_id, version) VALUES ('workers-domain', 'a', '', -1)")).rejects.toThrow()
    expect(await query(env.DB, 'SELECT target, version FROM cache_versions ORDER BY target'))
      .toEqual([{ target: 'dns-records', version: 4 }, { target: 'zone', version: 3 }])
  })

  it('cascade_only_after_explicit_delete：只读及 unseen 不删 DNS，明确删除才级联', async () => {
    await requireTable('dns_records')
    await insertRecord()
    await exec(env.DB, `INSERT INTO operation_state (module, account_id, scope_id, zone_id, operation, result, checked_at)
      VALUES ('dns-records', 'a', 'shared', 'shared', 'read', 'ok', '2026-01-01T00:00:00.000Z')`)
    await exec(env.DB, "INSERT INTO cache_versions (target, account_id, scope_id, zone_id, version) VALUES ('dns-records', 'a', 'shared', 'shared', 1)")
    await exec(env.DB, "INSERT INTO cache_versions (target, account_id, scope_id, version) VALUES ('zone', 'a', '', 3)")
    await query(env.DB, 'SELECT zone_id FROM zones WHERE account_id = ?', 'a')
    await exec(env.DB, "UPDATE zones SET visibility = 'unseen' WHERE account_id = 'a' AND zone_id = 'shared'")
    expect(await query(env.DB, 'SELECT record_id FROM dns_records')).toEqual([{ record_id: 'record' }])
    expect(await query(env.DB, 'SELECT module FROM operation_state')).toEqual([{ module: 'dns-records' }])
    await exec(env.DB, "DELETE FROM zones WHERE account_id = 'a' AND zone_id = 'shared'")
    expect(await query(env.DB, 'SELECT record_id FROM dns_records')).toHaveLength(0)
    expect(await query(env.DB, 'SELECT module FROM operation_state')).toHaveLength(0)
    expect(await query(env.DB, 'SELECT target, version FROM cache_versions')).toEqual([{ target: 'zone', version: 3 }])
    await exec(env.DB, "DELETE FROM accounts WHERE id = 'a'")
    expect(await query(env.DB, 'SELECT target FROM cache_versions')).toHaveLength(0)
    expect(await query(env.DB, 'SELECT action FROM audit')).toEqual([{ action: 'fixture' }])
  })

  it('revision_atomic_rollback：资源和缓存版本同事务回滚', async () => {
    await requireTable('cache_versions')
    await exec(env.DB, "INSERT INTO cache_versions (target, account_id, scope_id, version) VALUES ('zone', 'a', '', 2)")
    await expect(env.DB.batch([
      env.DB.prepare("UPDATE zones SET status = 'pending' WHERE account_id = 'a' AND zone_id = 'shared'"),
      env.DB.prepare("UPDATE cache_versions SET version = version + 1 WHERE target = 'zone' AND account_id = 'a'"),
      env.DB.prepare("SELECT json('fixture rollback')"),
    ])).rejects.toThrow()
    expect(await query(env.DB, "SELECT status FROM zones WHERE account_id = 'a' AND zone_id = 'shared'")).toEqual([{ status: 'active' }])
    expect(await query(env.DB, 'SELECT version FROM cache_versions')).toEqual([{ version: 2 }])
  })

  it('safe_operation_metadata：无 HTTP 响应可持久失败，但不伪造成功或状态码', async () => {
    await requireTable('operation_state')
    await exec(env.DB, `INSERT INTO operation_state (module, account_id, scope_id, zone_id, operation, result, kind, stage, http_status, checked_at)
      VALUES ('dns-records', 'a', 'shared', 'shared', 'read', 'failed', 'other', 'upstream', NULL, '2026-01-01T00:00:00.000Z')`)
    expect(await query(env.DB, 'SELECT result, kind, http_status FROM operation_state'))
      .toEqual([{ result: 'failed', kind: 'other', http_status: null }])
    await expect(exec(env.DB, `INSERT INTO operation_state (module, account_id, scope_id, operation, result, http_status, checked_at)
      VALUES ('zone', 'a', '', 'read', 'ok', 0, '2026-01-01T00:00:00.000Z')`)).rejects.toThrow()
    await expect(exec(env.DB, `INSERT INTO operation_state (module, account_id, scope_id, zone_id, operation, result, checked_at)
      VALUES ('dns-records', 'b', 'a-only', 'a-only', 'read', 'ok', '2026-01-01T00:00:00.000Z')`)).rejects.toThrow()
  })
})
