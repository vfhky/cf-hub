import { describe, it, expect, beforeEach, inject } from 'vitest'
import { env, applyD1Migrations } from 'cloudflare:test'
import { exec, query } from '../src/db/client'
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