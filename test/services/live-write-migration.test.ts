import { beforeEach, describe, expect, inject, it } from 'vitest'
import { env, applyD1Migrations } from 'cloudflare:test'
import { exec, query, compileStatement } from '../../src/db/client'
import { operationStateStatement } from '../../src/services/operation-state'

const migrations = inject('migrations')
beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations.filter(item => item.name < '0008'))
  await exec(env.DB, 'DELETE FROM accounts')
  await exec(env.DB, 'DELETE FROM audit')
  await exec(env.DB, 'DELETE FROM sync_runs')
  await exec(env.DB, "INSERT INTO accounts (id,name,cf_account_id,token_cipher,nonce) VALUES ('a','fixture','cf-a','fixture-cipher','fixture-nonce')")
})
const state = (zoneId: string) => operationStateStatement({ module: 'dns-records', accountId: 'a', zoneId, operation: 'write' },
  { result: 'ok', httpStatus: 200, checkedAt: '2026-12-06T00:00:00Z' })

describe('实时写入证据迁移', () => {
  it('无缓存Zone也能提交写入证据，账号外键与状态约束仍生效', async () => {
    await applyD1Migrations(env.DB, migrations)
    await compileStatement(env.DB, state('uncached-zone')).run()
    expect(await query(env.DB, 'SELECT zone_id, scope_id, result FROM operation_state')).toEqual([{ zone_id: 'uncached-zone', scope_id: 'uncached-zone', result: 'ok' }])
    expect(await query(env.DB, 'SELECT * FROM zones')).toEqual([])
    await expect(exec(env.DB, "INSERT INTO operation_state (module,account_id,scope_id,operation,result,checked_at) VALUES ('zone','missing','','write','ok','fixture')")).rejects.toThrow()
    await expect(exec(env.DB, "INSERT INTO operation_state (module,account_id,scope_id,zone_id,operation,result,checked_at) VALUES ('dns-records','a','different','zone','write','ok','fixture')")).rejects.toThrow()
    await expect(exec(env.DB, "INSERT INTO operation_state (module,account_id,scope_id,operation,result,http_status,checked_at) VALUES ('zone','a','','write','ok',403,'fixture')")).rejects.toThrow()
    await exec(env.DB, "DELETE FROM accounts WHERE id='a'")
    expect(await query(env.DB, 'SELECT * FROM operation_state')).toEqual([])
  })
  it('升级及重复迁移保留所有历史资源、读写状态、版本、审计、轮次、游标和锁', async () => {
    await exec(env.DB, "INSERT INTO zones (account_id,zone_id,name,status) VALUES ('a','old-zone','old.example.test','active')")
    await exec(env.DB, "INSERT INTO dns_records (account_id,zone_id,record_id,type,name,ttl,record_json) VALUES ('a','old-zone','record','TXT','old.example.test',300,'{}')")
    await exec(env.DB, "INSERT INTO worker_domains (account_id,domain,worker_name,status) VALUES ('a','app.example.test','fixture-worker','unknown')")
    await compileStatement(env.DB, state('old-zone')).run()
    await exec(env.DB, "INSERT INTO operation_state (module,account_id,scope_id,zone_id,operation,result,kind,stage,http_status,checked_at) VALUES ('dns-records','a','old-zone','old-zone','read','failed','rate_limited','upstream',429,'2026-12-01T00:00:00Z')")
    await exec(env.DB, "INSERT INTO cache_versions (target,account_id,scope_id,zone_id,version) VALUES ('dns-records','a','old-zone','old-zone',7)")
    await exec(env.DB, "INSERT INTO audit (ts,account,action,result) VALUES ('fixture','a','fixture','ok')")
    await exec(env.DB, "INSERT INTO sync_runs (id,task,status,cursor) VALUES ('old-run','syncDnsRecords','partial','fixture-cursor')")
    await exec(env.DB, "INSERT INTO sync_locks (name,owner,expires_at) VALUES ('global','fixture-owner','2099-01-01T00:00:00Z')")
    const tables = ['accounts', 'zones', 'dns_records', 'worker_domains', 'operation_state', 'cache_versions', 'audit', 'sync_runs', 'sync_locks']
    const before = await Promise.all(tables.map(table => query(env.DB, `SELECT * FROM ${table}`)))
    await applyD1Migrations(env.DB, migrations)
    await applyD1Migrations(env.DB, migrations)
    expect(await Promise.all(tables.map(table => query(env.DB, `SELECT * FROM ${table}`)))).toEqual(before)
    expect(await query(env.DB, "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_operation_account'")).toEqual([{ name: 'idx_operation_account' }])
  })
})
