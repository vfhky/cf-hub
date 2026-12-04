/**
 * meta 表与元数据层（plan Task 1）。
 *
 * 跑在真实 workerd + 真 D1（`env.DB`，与 Worker 同 isolate），迁移经
 * `cloudflare:test` 的 `applyD1Migrations` + `inject('migrations')` 应用
 * （同 test/smoke.test.ts 的取法）。
 */
import { describe, it, expect, beforeEach, inject } from 'vitest'
import { env, applyD1Migrations } from 'cloudflare:test'
import { META_KEYS, getMeta, setMeta, isSetupComplete, writeSetupCredentials } from '../../src/services/meta'
import { getSessionSecret } from '../../src/services/secrets'
import { ConfigError } from '../../src/config'
import { exec, query } from '../../src/db/client'
import type { TestMigration } from '../global-setup'

const migrations = inject('migrations')
// wrangler.toml 原文由 global-setup（Node 侧）读好传入：workerd 里读不到仓库文件。
const wranglerToml = inject('wranglerToml')

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  // 每个用例从空 meta 起：meta 是配置表，用例间不共享状态。
  await exec(env.DB, 'DELETE FROM meta')
})

describe('meta 表', () => {
  it('setMeta 后 getMeta 读回原值', async () => {
    await setMeta(env.DB, META_KEYS.adminUsername, 'admin')
    expect(await getMeta(env.DB, META_KEYS.adminUsername)).toBe('admin')
  })

  it('setMeta 同 key 再写以最后一次为准', async () => {
    await setMeta(env.DB, META_KEYS.adminUsername, 'admin')
    await setMeta(env.DB, META_KEYS.adminUsername, 'root')
    expect(await getMeta(env.DB, META_KEYS.adminUsername)).toBe('root')
  })

  it('不存在的 key 返回 null', async () => {
    expect(await getMeta(env.DB, 'no-such-key')).toBeNull()
  })

  // 盯住 getMeta 的 `WHERE key = ?`：少了它，getMeta 会返回任意一行的值——
  // 拿到错的盐派生出的 token key 解不开已存密文（账号 Token 全废），且 surfaced
  // 成误导性的"口令不正确"。两个不同 key 各读各的，才能抓住"没按 key 过滤"。
  it('两个不同 key 各读回各自的值（getMeta 按 key 过滤）', async () => {
    await setMeta(env.DB, META_KEYS.encKeySalt, 'salt-aaa')
    await setMeta(env.DB, META_KEYS.encKeyCheck, 'check-bbb')
    expect(await getMeta(env.DB, META_KEYS.encKeySalt)).toBe('salt-aaa')
    expect(await getMeta(env.DB, META_KEYS.encKeyCheck)).toBe('check-bbb')
  })

  // 盯住 isSetupComplete 的 `WHERE key IN (?, ?)` + `rows.length === 2`：少了它，
  // Task 3 写入 encKeySalt + encKeyCheck 后它会误判为已完成 → /setup 302 到
  // /login 永久锁死。只有非管理员两行在场时必须仍为 false。
  it('只有非管理员两行（encKeySalt + encKeyCheck）时 isSetupComplete 为 false', async () => {
    await setMeta(env.DB, META_KEYS.encKeySalt, 'salt-aaa')
    await setMeta(env.DB, META_KEYS.encKeyCheck, 'check-bbb')
    expect(await isSetupComplete(env.DB)).toBe(false)
  })

  it('缺管理员两行时 isSetupComplete 为 false', async () => {
    expect(await isSetupComplete(env.DB)).toBe(false)
  })

  it('管理员两行齐备时 isSetupComplete 为 true', async () => {
    await setMeta(env.DB, META_KEYS.adminUsername, 'admin')
    await setMeta(env.DB, META_KEYS.adminPasswordHash, 'pbkdf2-sha256$1$c2FsdA==$ZGs=')
    expect(await isSetupComplete(env.DB)).toBe(true)
  })

  it.each([META_KEYS.adminUsername, META_KEYS.adminPasswordHash])(
    '仅有 %s 的半初始化拒绝自动覆盖', async key => {
      await setMeta(env.DB, key, 'existing-credential')
      const before = await query(env.DB, 'SELECT key, value FROM meta ORDER BY key')
      await expect(isSetupComplete(env.DB)).rejects.toThrow(ConfigError)
      await expect(writeSetupCredentials(env.DB, { username: 'replacement', passwordHash: 'new-hash' }))
        .rejects.toThrow('管理员凭据不完整')
      expect(await query(env.DB, 'SELECT key, value FROM meta ORDER BY key')).toEqual(before)
    },
  )

  it('两个提交均读到未完成后，败者不能覆盖成功者的凭据', async () => {
    expect(await isSetupComplete(env.DB)).toBe(false)
    expect(await isSetupComplete(env.DB)).toBe(false)
    const first = { username: 'first-admin', passwordHash: 'first-hash' }
    const second = { username: 'second-admin', passwordHash: 'second-hash' }
    const result = await writeSetupCredentials(env.DB, first)
    const losingResult = await writeSetupCredentials(env.DB, second)
    expect(await getMeta(env.DB, META_KEYS.adminUsername)).toBe('first-admin')
    expect(await getMeta(env.DB, META_KEYS.adminPasswordHash)).toBe('first-hash')
    expect(result).toBe('created')
    expect(losingResult).toBe('already_complete')
  })

  it('初始化不轮换启动期已生成的会话密钥', async () => {
    const before = await getSessionSecret(env.DB)
    await writeSetupCredentials(env.DB, { username: 'admin', passwordHash: 'hash' })
    expect(await getMeta(env.DB, META_KEYS.sessionSecret)).toBe(before)
  })

  // 迁移幂等：重复 apply 不抛、无副作用（全新部署与重跑都安全）。
  it('迁移可重复执行且无副作用', async () => {
    await applyD1Migrations(env.DB, migrations)
    await applyD1Migrations(env.DB, migrations)
  })

  // 一键部署约定：wrangler.toml 提交的默认资源 id 必须是合法格式且非全零占位——
  // 全零会让 `wrangler deploy` 打到不存在的资源；按钮 provision 后会改写这些 id。
  it('wrangler.toml 默认资源 id 非全零且格式合法', () => {
    expect(wranglerToml).toMatch(/database_id = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/)
    expect(wranglerToml).toMatch(/id = "[0-9a-f]{32}"/)
    expect(wranglerToml).not.toContain('0000000000000000000000000000000')
  })
})