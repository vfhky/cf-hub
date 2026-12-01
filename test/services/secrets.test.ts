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
import { META_KEYS, getMeta, setMeta } from '../../src/services/meta'
import { ConfigError } from '../../src/config'
import {
  deriveKey,
  generateEncKeySalt,
  makeKeyCheck,
  verifyKeyCheck,
} from '../../src/crypto/token'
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

  // 钉住成本声明：同盐同口令的重复调用走缓存命中路径，**零 PBKDF2**。
  // 用对象同一性（toBe）作廉价代理——`deriveKey` 真正派生必产出**新** CryptoKey 对象，
  // 故两次返回同一对象即证明第二次没有发生派生。（不另写 spy 断言"派生次数"：workerd 里
  // `crypto.subtle.deriveKey` 无法廉价打桩，硬打会得到一个什么都证明不了的脆弱测试。）
  it('同盐同口令重复调用零派生：返回同一对象（缓存命中）', async () => {
    const first = await getEncKey(env.DB, PASSPHRASE)
    const second = await getEncKey(env.DB, PASSPHRASE)
    expect(second).toBe(first)
  })

  // 钉住"缓存命中时仍跑 verifyKeyCheck"：换掉 meta 里的校验值（模拟篡改/轮换）后，
  // 即便密钥缓存命中，也必须解密失败并拒绝——fail-closed 不因缓存而放行。
  it('缓存命中时仍校验：meta 校验值被换后拒绝（fail-closed）', async () => {
    await getEncKey(env.DB, PASSPHRASE) // 填充缓存
    // 用另一把密钥生成合法但不同的校验值写回 meta。
    const otherKey = await deriveKey(PASSPHRASE, generateEncKeySalt())
    await setMeta(env.DB, META_KEYS.encKeyCheck, await makeKeyCheck(otherKey))
    await expect(getEncKey(env.DB, PASSPHRASE)).rejects.toBeInstanceOf(ConfigError)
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