import { beforeEach, describe, expect, inject, it } from 'vitest'
import { applyD1Migrations, env } from 'cloudflare:test'
import { exec, query } from '../../src/db/client'
import {
  isLoginBlocked, recordLoginFailure, clearLoginFailures, pruneLoginFailures,
} from '../../src/auth/rate-limit'

const migrations = inject('migrations')
const KEY = 'rl:test-ip-digest'
const NOW = 1_800_000_000
function cache() {
  const values = new Map<string, string>()
  return {
    get: async (key: string) => values.get(key) ?? null,
    put: async (key: string, value: string) => { values.set(key, value) },
    delete: async (key: string) => { values.delete(key) },
  } as unknown as KVNamespace
}
const row = async () => (await query<{ failures: number; blocked_until: number }>(env.DB,
  'SELECT failures, blocked_until FROM login_failures WHERE key = ?', KEY))[0]

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  await exec(env.DB, 'DELETE FROM login_failures')
})

describe('D1 登录失败状态', () => {
  it('阈值前并发累计不丢失，第五次封禁且封禁中不延长', async () => {
    const kv = cache()
    await Promise.all(Array.from({ length: 4 }, () => recordLoginFailure(env.DB, kv, KEY, NOW)))
    expect((await row()).failures).toBe(4)
    expect(await isLoginBlocked(env.DB, kv, KEY, NOW)).toBe(false)
    await recordLoginFailure(env.DB, kv, KEY, NOW)
    expect((await row()).blocked_until).toBe(NOW + 60)
    expect(await isLoginBlocked(env.DB, kv, KEY, NOW)).toBe(true)
    await recordLoginFailure(env.DB, kv, KEY, NOW + 1)
    expect((await row()).failures).toBe(5)
    expect((await row()).blocked_until).toBe(NOW + 60)
  })

  it('封禁截止后保留历史，退避逐次递增到3600秒上限', async () => {
    const kv = cache()
    for (let i = 0; i < 5; i++) await recordLoginFailure(env.DB, kv, KEY, NOW)
    let time = NOW + 60
    for (const seconds of [120, 240, 480, 960, 1920, 3600, 3600]) {
      expect(await isLoginBlocked(env.DB, kv, KEY, time)).toBe(false)
      await recordLoginFailure(env.DB, kv, KEY, time)
      expect((await row()).blocked_until).toBe(time + seconds)
      time += seconds
    }
  })

  it('24小时历史到期重置，成功登录清理 D1 与缓存', async () => {
    const kv = cache()
    for (let i = 0; i < 5; i++) await recordLoginFailure(env.DB, kv, KEY, NOW)
    await recordLoginFailure(env.DB, kv, KEY, NOW + 24 * 3600)
    expect(await row()).toEqual({ failures: 1, blocked_until: 0 })
    await clearLoginFailures(env.DB, kv, KEY)
    expect(await row()).toBeUndefined()
    expect(await isLoginBlocked(env.DB, kv, KEY, NOW + 24 * 3600)).toBe(false)
  })

  it('KV 未命中或读失败仍服从 D1，写入失败不绕过封禁', async () => {
    const fail = async () => { throw new Error('KV unavailable') }
    const kv = { get: fail, put: fail, delete: fail } as unknown as KVNamespace
    for (let i = 0; i < 5; i++) await recordLoginFailure(env.DB, kv, KEY, NOW)
    expect(await isLoginBlocked(env.DB, kv, KEY, NOW)).toBe(true)
    await clearLoginFailures(env.DB, kv, KEY)
    expect(await isLoginBlocked(env.DB, kv, KEY, NOW)).toBe(false)
  })

  it('过期清理单次最多100行，不删除活跃失败历史', async () => {
    await env.DB.batch(Array.from({ length: 105 }, (_, index) => env.DB.prepare(
      'INSERT INTO login_failures (key, failures, window_started_at, blocked_until) VALUES (?, 1, ?, 0)',
    ).bind(`stale-${index}`, NOW - 24 * 3600)))
    await recordLoginFailure(env.DB, cache(), KEY, NOW)
    await pruneLoginFailures(env.DB, NOW)
    expect((await query(env.DB, 'SELECT key FROM login_failures'))).toHaveLength(6)
    expect((await row()).failures).toBe(1)
  })
})
