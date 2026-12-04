/**
 * 运行时密钥服务（盐/校验值/会话密钥；plan Task 3）。
 *
 * 跑在真实 workerd + 真 D1（`env.DB`，与 Worker 同 isolate），迁移经
 * `cloudflare:test` 的 `applyD1Migrations` + `inject('migrations')` 应用
 * （同 test/services/meta.test.ts 的取法）。
 *
 * 核心不变量：口令错必须抛 `ConfigError`（启动期 503），不静默放行；加密密钥
 * 本身绝不落 meta；会话签名密钥存 D1，属于认证秘密。
 */
import { describe, it, expect, beforeEach, afterEach, inject, vi } from 'vitest'
import * as tokenCrypto from '../../src/crypto/token'
import { env, applyD1Migrations } from 'cloudflare:test'
import { getEncKey, getSessionSecret } from '../../src/services/secrets'
import { META_KEYS, getMeta, setMeta } from '../../src/services/meta'
import { ConfigError } from '../../src/config'
import {
  deriveKey,
  generateEncKeySalt,
  makeKeyCheck,
  verifyKeyCheck,
  encryptToken,
  decryptToken,
} from '../../src/crypto/token'
import { exec, query } from '../../src/db/client'
import { gate, interceptD1Reads } from '../helpers/d1-interleave'
import type { TestMigration } from '../global-setup'

const migrations = inject('migrations')

const PASSPHRASE = 'correct horse battery staple'

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  // 每个用例从空 meta 起：meta 是配置表，用例间不共享状态。
  await exec(env.DB, 'DELETE FROM meta')
})

afterEach(() => vi.restoreAllMocks())

const NEW_DEFAULT = { algorithm: 'PBKDF2-SHA256' as const, iterations: 11_000 }
const LEGACY_PARAMS = { algorithm: 'PBKDF2-SHA256', iterations: 10_000 }
const KDF_META_KEY = 'encKeyKdf'

describe('secrets: 加密密钥（盐 + 校验值）', () => {
  it('冷路径只进行一次真实派生，不使用随机盐挤缓存', async () => {
    const derive = vi.spyOn(tokenCrypto, 'deriveKey')
    const key = await getEncKey(env.DB, PASSPHRASE)
    expect(derive).toHaveBeenCalledTimes(1)
    expect(await getEncKey(env.DB, PASSPHRASE)).toBe(key)
    expect(derive).toHaveBeenCalledTimes(1)
  })

  it('旧无参数库按10k兼容，即使新默认改变也能解密旧密文', async () => {
    const salt = generateEncKeySalt()
    const legacyKey = await deriveKey(PASSPHRASE, salt)
    const sealed = await encryptToken(legacyKey, 'legacy-account', 'legacy-token')
    await setMeta(env.DB, META_KEYS.encKeySalt, salt)
    await setMeta(env.DB, META_KEYS.encKeyCheck, await makeKeyCheck(legacyKey))
    const key = await getEncKey(env.DB, PASSPHRASE, NEW_DEFAULT)
    expect(await decryptToken(key, 'legacy-account', sealed.cipher)).toBe('legacy-token')
    expect(JSON.parse((await getMeta(env.DB, KDF_META_KEY))!)).toEqual(LEGACY_PARAMS)
    expect(await getMeta(env.DB, META_KEYS.encKeySalt)).toBe(salt)
  })

  it('新部署保存参数，后续不同默认不能改变已存参数', async () => {
    const first = await getEncKey(env.DB, PASSPHRASE, NEW_DEFAULT)
    const sealed = await encryptToken(first, 'account', 'token')
    expect(JSON.parse((await getMeta(env.DB, KDF_META_KEY))!)).toEqual(NEW_DEFAULT)
    const second = await getEncKey(env.DB, PASSPHRASE)
    expect(await decryptToken(second, 'account', sealed.cipher)).toBe('token')
    expect(second).toBe(first)
  })

  it.each(['invalid-json', '{"algorithm":"unknown","iterations":10000}',
    '{"algorithm":"PBKDF2-SHA256","iterations":0}'])(
    '损坏或不支持的参数拒绝且不重置元数据：%s', async raw => {
      await getEncKey(env.DB, PASSPHRASE)
      await setMeta(env.DB, KDF_META_KEY, raw)
      const before = await query(env.DB, 'SELECT key, value FROM meta ORDER BY key')
      await expect(getEncKey(env.DB, PASSPHRASE)).rejects.toBeInstanceOf(ConfigError)
      expect(await query(env.DB, 'SELECT key, value FROM meta ORDER BY key')).toEqual(before)
    },
  )
  it('并发初次校验只允许匹配实际落库校验值的口令返回密钥', async () => {
    await setMeta(env.DB, META_KEYS.encKeySalt, generateEncKeySalt())
    const reached = [gate(), gate()]
    const proceed = [gate(), gate()]
    const wrap = (index: number) => {
      let reads = 0
      return interceptD1Reads(env.DB, async sql => {
        if (!sql.includes('FROM meta')) return
        reads++
        if (sql.startsWith('SELECT key, value') ? reads !== 1 : reads !== 2) return
        reached[index].open()
        await proceed[index].promise
      })
    }
    const first = getEncKey(wrap(0), PASSPHRASE)
    const second = getEncKey(wrap(1), 'wrong-passphrase')
      .then(() => 'returned-key', error => error)
    await Promise.all(reached.map(item => item.promise))
    proceed[0].open()
    await first
    proceed[1].open()
    expect(await second).toBeInstanceOf(ConfigError)
  })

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

  // 同一已复核密钥对象用于热路径；冷路径次数由保留真实派生的 spy 单独验证。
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