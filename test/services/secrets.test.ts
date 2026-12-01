/**
 * 运行时密钥服务（盐/校验值/会话密钥；plan Task 3）。
 *
 * 跑在真实 workerd + 真 D1（`env.DB`，与 Worker 同 isolate），迁移经
 * `cloudflare:test` 的 `applyD1Migrations` + `inject('migrations')` 应用
 * （同 test/services/meta.test.ts 的取法）。
 *
 * 核心不变量：口令错必须抛 `ConfigError`（启动期 503），不静默放行；加密密钥
 * 本身绝不落 meta（meta 只存盐与校验值这类非密钥运行时配置）。
 */
import { describe, it, expect, beforeEach, inject } from 'vitest'
import { env, applyD1Migrations } from 'cloudflare:test'
import { getEncKey, getSessionSecret } from '../../src/services/secrets'
import { META_KEYS, getMeta } from '../../src/services/meta'
import { ConfigError } from '../../src/config'
import { exec, query } from '../../src/db/client'
import type { TestMigration } from '../global-setup'

const migrations = inject('migrations')

const PASSPHRASE = 'correct horse battery staple'

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  // 每个用例从空 meta 起：meta 是配置表，用例间不共享状态。
  await exec(env.DB, 'DELETE FROM meta')
})

describe('secrets: 加密密钥（盐 + 校验值）', () => {
  it('首次调用生成盐与校验值并落库', async () => {
    await getEncKey(env.DB, PASSPHRASE)
    expect(await getMeta(env.DB, META_KEYS.encKeySalt)).not.toBeNull()
    expect(await getMeta(env.DB, META_KEYS.encKeyCheck)).not.toBeNull()
  })

  it('口令错误抛 ConfigError（启动期 503，不是每个 CF 调用失败）', async () => {
    await getEncKey(env.DB, PASSPHRASE)
    await expect(getEncKey(env.DB, 'wrong-passphrase')).rejects.toBeInstanceOf(ConfigError)
  })

  it('口令正确时两次调用返回同一密钥（缓存）', async () => {
    expect(await getEncKey(env.DB, PASSPHRASE)).toBe(await getEncKey(env.DB, PASSPHRASE))
  })

  it('meta 里不出现加密密钥本身', async () => {
    await getEncKey(env.DB, PASSPHRASE)
    const rows = await query<{ key: string; value: string }>(env.DB, 'SELECT key, value FROM meta')
    expect(rows.map((r) => r.key)).not.toContain('enc_key')
  })
})

describe('secrets: 会话密钥', () => {
  it('getSessionSecret 首次生成后复用', async () => {
    const first = await getSessionSecret(env.DB)
    expect(first.length).toBeGreaterThan(0)
    expect(await getSessionSecret(env.DB)).toBe(first)
  })
})