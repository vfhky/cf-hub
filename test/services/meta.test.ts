/**
 * meta 表与元数据层（plan Task 1）。
 *
 * 跑在真实 workerd + 真 D1（`env.DB`，与 Worker 同 isolate），迁移经
 * `cloudflare:test` 的 `applyD1Migrations` + `inject('migrations')` 应用
 * （同 test/smoke.test.ts 的取法）。
 */
import { describe, it, expect, beforeEach, inject } from 'vitest'
import { env, applyD1Migrations } from 'cloudflare:test'
import { META_KEYS, getMeta, setMeta, isSetupComplete } from '../../src/services/meta'
import { exec } from '../../src/db/client'
import type { TestMigration } from '../global-setup'

const migrations = inject('migrations')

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

  it('缺管理员两行时 isSetupComplete 为 false', async () => {
    expect(await isSetupComplete(env.DB)).toBe(false)
  })

  it('管理员两行齐备时 isSetupComplete 为 true', async () => {
    await setMeta(env.DB, META_KEYS.adminUsername, 'admin')
    await setMeta(env.DB, META_KEYS.adminPasswordHash, 'pbkdf2-sha256$1$c2FsdA==$ZGs=')
    expect(await isSetupComplete(env.DB)).toBe(true)
  })

  it('只有用户名没有 hash 时仍为 false（半写入自愈）', async () => {
    await setMeta(env.DB, META_KEYS.adminUsername, 'admin')
    expect(await isSetupComplete(env.DB)).toBe(false)
  })

  it('只有 hash 没有用户名时仍为 false（半写入自愈）', async () => {
    await setMeta(env.DB, META_KEYS.adminPasswordHash, 'pbkdf2-sha256$1$c2FsdA==$ZGs=')
    expect(await isSetupComplete(env.DB)).toBe(false)
  })
})