import { describe, it, expect, beforeEach, inject } from 'vitest'
import { env, applyD1Migrations } from 'cloudflare:test'
import { exec, query } from '../src/db/client'
import { applyMigrations, MIGRATIONS_TABLE } from '../src/db/migrate'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { TestMigration } from './global-setup'

// 迁移在 Node 侧（globalSetup）读好，经 provide/inject 传进来。
const migrations = inject('migrations')

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  await exec(env.DB, 'DELETE FROM accounts')
})

describe('migrations', () => {
  it('同步快照迁移只删除旧内部锁行，保留任务审计及账号密文', async () => {
    const migration = migrations.find(item => item.name === '0005_sync_snapshots.sql')
    expect(migration).toBeDefined()
    await exec(env.DB, 'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)', 'legacy', 'legacy', 'cf-legacy', 'preserved-cipher', 'preserved-nonce')
    await exec(env.DB, 'INSERT INTO sync_runs (id, task, status, cursor) VALUES (?, ?, ?, ?)', 'lock:global', 'syncZones', 'running', null)
    await exec(env.DB, 'INSERT INTO sync_runs (id, task, status, cursor) VALUES (?, ?, ?, ?)', 'saved-run', 'syncZones', 'partial', '2')
    const accounts = await query(env.DB, 'SELECT * FROM accounts')
    for (let i = 0; i < 2; i++) await env.DB.batch(migration!.queries.map(sql => env.DB.prepare(sql)))
    expect(await query(env.DB, 'SELECT * FROM accounts')).toEqual(accounts)
    expect(await query(env.DB, 'SELECT id, cursor FROM sync_runs WHERE id = ?', 'saved-run')).toEqual([{ id: 'saved-run', cursor: '2' }])
    expect(await query(env.DB, 'SELECT id FROM sync_runs WHERE id = ?', 'lock:global')).toHaveLength(0)
    expect(await query(env.DB, 'SELECT name FROM sync_locks')).toHaveLength(0)
    expect(await query(env.DB, 'SELECT run_id FROM sync_seen')).toHaveLength(0)
  })
  it('资源身份迁移保留旧数据，新增字段为空；迁移入口重复调用幂等', async () => {
    const migration = migrations.find(item => item.name === '0004_resource_identity.sql')
    expect(migration).toBeDefined()
    await exec(env.DB, 'ALTER TABLE zones DROP COLUMN paused')
    await exec(env.DB, 'ALTER TABLE worker_domains DROP COLUMN domain_id')
    await exec(env.DB, 'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)', 'legacy', 'legacy', 'cf-legacy', 'preserved-cipher', 'preserved-nonce')
    await exec(env.DB, 'INSERT INTO zones (account_id, zone_id, name, status) VALUES (?, ?, ?, ?)', 'legacy', 'z1', 'example.com', 'paused')
    await exec(env.DB, 'INSERT INTO worker_domains (account_id, domain, worker_name, status) VALUES (?, ?, ?, ?)', 'legacy', 'app.example.com', 'worker', 'active')
    const account = await query(env.DB, 'SELECT * FROM accounts')
    await env.DB.batch(migration!.queries.map(sql => env.DB.prepare(sql)))
    expect(await query(env.DB, 'SELECT * FROM accounts')).toEqual(account)
    expect((await query(env.DB, 'SELECT status, paused FROM zones'))[0]).toEqual({ status: 'paused', paused: null })
    expect((await query(env.DB, 'SELECT domain_id FROM worker_domains'))[0]?.domain_id).toBeNull()
    await applyD1Migrations(env.DB, migrations)
    await applyD1Migrations(env.DB, migrations)
  })
  it('登录限流迁移在已有基线数据上可重复应用且不改账号密文', async () => {
    const migration = migrations.find(item => item.name === '0003_login_failures.sql')
    expect(migration).toBeDefined()
    await exec(env.DB, 'DROP TABLE IF EXISTS login_failures')
    await exec(env.DB,
      'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)',
      'legacy', 'legacy', 'cf-legacy', 'preserved-cipher', 'preserved-nonce')
    const before = await query(env.DB, 'SELECT * FROM accounts WHERE id = ?', 'legacy')
    for (let i = 0; i < 2; i++) {
      await env.DB.batch(migration!.queries.map(sql => env.DB.prepare(sql)))
    }
    expect(await query(env.DB, 'SELECT * FROM accounts WHERE id = ?', 'legacy')).toEqual(before)
    expect(await query(env.DB, 'SELECT key FROM login_failures')).toHaveLength(0)
  })

  it('accounts 表可插入并查出', async () => {
    await exec(env.DB,
      `INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce, scopes_probed_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      'a1', 'acc', 'cf1', 'cipher', 'nonce', null)
    const rows = await query(env.DB, 'SELECT * FROM accounts WHERE id = ?', 'a1')
    expect(rows[0].name).toBe('acc')
  })
})

describe('applyMigrations (dev CLI path)', () => {
  it('应用迁移并幂等：二次调用不重复执行、不重复登记', async () => {
    // workerd 里读不到仓库磁盘，在虚拟 FS 造一个临时迁移目录。
    const dir = mkdtempSync('/tmp/cfhub-mig-')
    writeFileSync(
      join(dir, '0001_probe.sql'),
      'CREATE TABLE probe (id TEXT PRIMARY KEY, v TEXT);',
    )

    // 干净库：删掉 probe 表与登记，确保从零开始。
    await exec(env.DB, 'DROP TABLE IF EXISTS probe')
    await exec(env.DB, `DELETE FROM ${MIGRATIONS_TABLE} WHERE name = '0001_probe.sql'`)

    await applyMigrations(env.DB, dir)

    // 迁移已生效：probe 表存在且可写。
    await exec(env.DB, 'INSERT INTO probe (id, v) VALUES (?, ?)', 'p1', 'x')
    const rows = await query(env.DB, 'SELECT * FROM probe WHERE id = ?', 'p1')
    expect(rows[0].v).toBe('x')

    // 已登记。
    const reg = await query<{ name: string }>(
      env.DB,
      `SELECT name FROM ${MIGRATIONS_TABLE} WHERE name = ?`,
      '0001_probe.sql',
    )
    expect(reg.length).toBe(1)

    // 二次调用：幂等，不抛（表已存在）、不重复登记。
    await applyMigrations(env.DB, dir)
    const reg2 = await query<{ name: string }>(
      env.DB,
      `SELECT name FROM ${MIGRATIONS_TABLE} WHERE name = ?`,
      '0001_probe.sql',
    )
    expect(reg2.length).toBe(1)

    // 数据仍在。
    const rows2 = await query(env.DB, 'SELECT * FROM probe WHERE id = ?', 'p1')
    expect(rows2[0].v).toBe('x')

    rmSync(dir, { recursive: true, force: true })
    await exec(env.DB, 'DROP TABLE IF EXISTS probe')
    await exec(env.DB, `DELETE FROM ${MIGRATIONS_TABLE} WHERE name = '0001_probe.sql'`)
  })
})