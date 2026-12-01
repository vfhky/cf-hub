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