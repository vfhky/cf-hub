/**
 * 会话签发/校验/吊销/滑动续期（spec §7.3；plan Task 6）。
 *
 * 核心不变量：
 * - 会话存 D1 不存 KV（强一致）：精确吊销立即生效，滑动续期的写不丢。
 * - Cookie 是 `payloadB64.sigB64`（HMAC-SHA256），前缀 `__Host-`，
 *   属性 `HttpOnly; Secure; SameSite=Strict; Path=/`（`__Host-` 要求 Secure +
 *   Path=/ + 无 Domain）。
 * - `verifySession` 三重校验：签名 → D1 行（`revoked=0` 且未过期）→ 载荷自洽
 *   （`iat`/`exp`/`sub`/`jti`/`ver`）。任一条不过一律 `null`（不抛）。
 * - `ver` 单调递增：滑动续期只加不减；旧载荷或竞争败者返回明确的 invalid。
 * - 有效期 8 小时，`exp` 前 2 小时内滑动续期；续期换新 `jti`，旧 `jti` 立即失效。
 * - 任何错误路径都不含载荷/签名/Cookie 内容（防 A1 泄露）。
 *
 * 测试跑在真实 workerd 里（WebCrypto + D1 都原生可用）。
 */
import { describe, it, expect, beforeEach, inject } from 'vitest'
import { env, applyD1Migrations } from 'cloudflare:test'
import { exec, query } from '../../src/db/client'
import {
  issueSession,
  verifySession,
  revokeSession,
  maybeRefresh,
  signSession,
  SessionError,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  REFRESH_LEEWAY_SECONDS,
  SESSION_COOKIE_ATTRS,
  type SessionPayload,
} from '../../src/auth/session'
import type { TestMigration } from '../global-setup'

// 迁移在 Node 侧（globalSetup）读好，经 provide/inject 传进来。
const migrations = inject('migrations')

/** 测试用 secret。刻意用可辨识的串：断言它绝不出现在任何错误/返回值里。 */
const SECRET = 'test-session-secret-32-bytes-long'

/** 载荷里所有可 JSON 化的值——错误信息里一个都不许出现。 */
function needles(payload: SessionPayload): string[] {
  return [
    payload.sub,
    payload.jti,
    String(payload.exp),
    String(payload.iat),
    String(payload.ver),
  ]
}

interface SessionRow {
  jti: string
  sub: string
  issued_at: string
  expires_at: string
  revoked: number
  ver: number
}

async function sessionRow(jti: string): Promise<SessionRow | undefined> {
  const rows = await query<SessionRow>(
    env.DB,
    'SELECT jti, sub, issued_at, expires_at, revoked, ver FROM sessions WHERE jti = ?',
    jti,
  )
  return rows[0]
}

/** 拆 Cookie：`__Host-session=<payloadB64>.<sigB64>`。 */
function parseCookie(cookie: string): { payloadB64: string; sig: string } {
  const first = cookie.split(';')[0]
  const eq = first.indexOf('=')
  const value = first.slice(eq + 1)
  const dot = value.indexOf('.')
  return { payloadB64: value.slice(0, dot), sig: value.slice(dot + 1) }
}

function decodePayload(cookie: string): SessionPayload {
  const { payloadB64 } = parseCookie(cookie)
  const binary = atob(payloadB64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return JSON.parse(new TextDecoder().decode(bytes)) as SessionPayload
}

/** 用给定载荷 + 原签名重新拼 Cookie（载荷变了，签名必然失配）。 */
function reassemble(cookie: string, payload: unknown): string {
  const { sig } = parseCookie(cookie)
  const bytes = new TextEncoder().encode(JSON.stringify(payload))
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return `${SESSION_COOKIE_NAME}=${btoa(binary)}.${sig}`
}

/** 等 D1 里的 `ver` 变成期望值（滑动续期是异步写，轮询而不是 sleep）。 */
async function waitVer(jti: string, expected: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const row = await sessionRow(jti)
    if (row !== undefined && row.ver >= expected) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`等待 ver=${expected} 超时（jti 不存在或写丢失）`)
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  await exec(env.DB, 'DELETE FROM sessions')
})

describe('session: 签发 / 校验', () => {
  it('签发后校验通过', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)
    expect((await verifySession(env.DB, cookie, SECRET))?.sub).toBe('admin')
  })

  it('Cookie 形态：__Host- 前缀 + HttpOnly; Secure; SameSite=Strict; Path=/', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)

    expect(cookie.startsWith(`${SESSION_COOKIE_NAME}=`)).toBe(true)
    expect(SESSION_COOKIE_NAME.startsWith('__Host-')).toBe(true)

    const attrs = cookie.split(';').slice(1).map((s) => s.trim())
    expect(attrs).toContain('HttpOnly')
    expect(attrs).toContain('Secure')
    expect(attrs).toContain('SameSite=Strict')
    expect(attrs).toContain('Path=/')
    // __Host- 前缀的硬性要求：不得带 Domain。
    expect(attrs.some((a) => a.toLowerCase().startsWith('domain='))).toBe(false)
    // 会话 Cookie 不带 Max-Age/Expires（浏览器会话 Cookie；续期由服务端滑动完成）。
    expect(attrs.some((a) => a.toLowerCase().startsWith('max-age='))).toBe(false)
    expect(attrs.some((a) => a.toLowerCase().startsWith('expires='))).toBe(false)
    expect(SESSION_COOKIE_ATTRS).toBe('HttpOnly; Secure; SameSite=Strict; Path=/')
  })

  it('载荷 {sub, exp, iat, jti, ver}：8 小时有效期，ver 从 1 起', async () => {
    const before = Math.floor(Date.now() / 1000)
    const { cookie, jti } = await issueSession(env.DB, 'admin', SECRET)
    const payload = decodePayload(cookie)

    expect(Object.keys(payload).sort()).toEqual(['exp', 'iat', 'jti', 'sub', 'ver'])
    expect(payload.sub).toBe('admin')
    expect(payload.jti).toBe(jti)
    expect(payload.ver).toBe(1)
    expect(payload.exp - payload.iat).toBe(SESSION_TTL_SECONDS)
    expect(SESSION_TTL_SECONDS).toBe(8 * 60 * 60)
    expect(payload.iat).toBeGreaterThanOrEqual(before)
    expect(payload.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000))
  })

  it('D1 sessions 行与载荷一致（issued_at/expires_at/ver）', async () => {
    const { cookie, jti } = await issueSession(env.DB, 'admin', SECRET)
    const payload = decodePayload(cookie)

    const row = await sessionRow(jti)
    expect(row).toBeDefined()
    expect(row!.sub).toBe('admin')
    expect(row!.revoked).toBe(0)
    expect(row!.ver).toBe(1)
    expect(row!.issued_at).toBe(new Date(payload.iat * 1000).toISOString())
    expect(row!.expires_at).toBe(new Date(payload.exp * 1000).toISOString())
  })

  it('jti 每次不同（不同会话互不干扰）', async () => {
    const a = await issueSession(env.DB, 'admin', SECRET)
    const b = await issueSession(env.DB, 'admin', SECRET)
    expect(a.jti).not.toBe(b.jti)
    expect(a.cookie).not.toBe(b.cookie)
    expect((await verifySession(env.DB, a.cookie, SECRET))?.jti).toBe(a.jti)
    expect((await verifySession(env.DB, b.cookie, SECRET))?.jti).toBe(b.jti)
  })

  it('每次签发签名不同（随机 jti 进签名，同秒签发也不撞）', async () => {
    const a = await issueSession(env.DB, 'admin', SECRET)
    const b = await issueSession(env.DB, 'admin', SECRET)
    expect(parseCookie(a.cookie).sig).not.toBe(parseCookie(b.cookie).sig)
  })
})

describe('session: 拒绝路径一律 null（不抛）', () => {
  it('吊销后校验失败', async () => {
    const { cookie, jti } = await issueSession(env.DB, 'admin', SECRET)
    await revokeSession(env.DB, jti)
    expect(await verifySession(env.DB, cookie, SECRET)).toBeNull()
  })

  it('空 / 畸形 Cookie → null', async () => {
    for (const bad of ['', 'garbage', '__Host-session=', '__Host-session=abc',
      '__Host-session=abc.', '__Host-session=.sig', '__Host-session=a.b.c']) {
      await expect(verifySession(env.DB, bad, SECRET), bad).resolves.toBeNull()
    }
  })

  it('错 secret 验不过（签名密钥不匹配）', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)
    expect(await verifySession(env.DB, cookie, 'another-secret-32-bytes-long')).toBeNull()
  })

  it('载荷被篡改（多一个字段）→ null（HMAC 覆盖整个载荷）', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)
    const payload = decodePayload(cookie)
    const tampered = reassemble(cookie, { ...payload, sub: 'root' })
    expect(await verifySession(env.DB, tampered, SECRET)).toBeNull()
  })

  it('签名被篡改 → null', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)
    const { payloadB64, sig } = parseCookie(cookie)
    const flipped = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1)
    expect(await verifySession(env.DB, `${SESSION_COOKIE_NAME}=${payloadB64}.${flipped}`, SECRET)).toBeNull()
  })

  it('载荷合法但库里没有这一行 → null（离线伪造/已删会话）', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)
    await exec(env.DB, 'DELETE FROM sessions')
    expect(await verifySession(env.DB, cookie, SECRET)).toBeNull()
  })

  it('库里 expires_at 已过 → null（D1 过期是权威判据）', async () => {
    const { cookie, jti } = await issueSession(env.DB, 'admin', SECRET)
    await exec(env.DB, 'UPDATE sessions SET expires_at = ? WHERE jti = ?',
      new Date((Math.floor(Date.now() / 1000) - 60) * 1000).toISOString(), jti)
    expect(await verifySession(env.DB, cookie, SECRET)).toBeNull()
  })

  it('D1 行与载荷不一致（sub 被换）→ null', async () => {
    const { cookie, jti } = await issueSession(env.DB, 'admin', SECRET)
    await exec(env.DB, 'UPDATE sessions SET sub = ? WHERE jti = ?', 'root', jti)
    expect(await verifySession(env.DB, cookie, SECRET)).toBeNull()
  })

  it('载荷过期（exp 已过）但库里未标 → null（校验不依赖单一时钟）', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)
    const payload = decodePayload(cookie)
    const stale = { ...payload, exp: Math.floor(Date.now() / 1000) - 1 }
    expect(await verifySession(env.DB, reassemble(cookie, stale), SECRET)).toBeNull()
  })

  it('载荷 ver 与库里不一致 → null（防重放旧 Cookie）', async () => {
    const { cookie, jti } = await issueSession(env.DB, 'admin', SECRET)
    await exec(env.DB, 'UPDATE sessions SET ver = 7 WHERE jti = ?', jti)
    expect(await verifySession(env.DB, cookie, SECRET)).toBeNull()
  })

  it('载荷缺字段（无 jti）→ null，不抛', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)
    const payload = decodePayload(cookie)
    const { jti: _jti, ...noJti } = payload
    await expect(
      verifySession(env.DB, reassemble(cookie, noJti), SECRET),
    ).resolves.toBeNull()
  })

  it('载荷不是对象（null）→ null，不抛', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)
    await expect(verifySession(env.DB, reassemble(cookie, null), SECRET)).resolves.toBeNull()
  })

  it('签名是 base64 但长度不对 → null，不抛', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)
    const { payloadB64 } = parseCookie(cookie)
    const short = btoa('too-short')
    expect(
      await verifySession(env.DB, `${SESSION_COOKIE_NAME}=${payloadB64}.${short}`, SECRET),
    ).toBeNull()
  })

  it('签名段非 base64 → null，不抛', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)
    const { payloadB64 } = parseCookie(cookie)
    for (const bad of ['!!!!', 'a', '===']) {
      await expect(
        verifySession(env.DB, `${SESSION_COOKIE_NAME}=${payloadB64}.${bad}`, SECRET),
        bad,
      ).resolves.toBeNull()
    }
  })

  it('载荷 iat 在未来 → null（防伪造时间）', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)
    const payload = decodePayload(cookie)
    const future = { ...payload, iat: Math.floor(Date.now() / 1000) + 3600 }
    expect(await verifySession(env.DB, reassemble(cookie, future), SECRET)).toBeNull()
  })

  it('secret 为空串 → 校验一律 null，签发 fail-closed 抛错（不签发空密钥会话）', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)
    expect(await verifySession(env.DB, cookie, '')).toBeNull()

    // 空 secret 绝不签发：抛 SessionError，且错误消息不含载荷/secret。
    const err = await issueSession(env.DB, 'admin', '').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SessionError)
    expect((err as Error).message).not.toContain('admin')

    // 空 secret 没留下任何会话行（写库发生在签名之后）：库里仍只有第 1 步那一行。
    const rows = await query<{ jti: string }>(env.DB, 'SELECT jti FROM sessions')
    expect(rows.length).toBe(1)
  })
})

describe('session: 滑动续期', () => {
  it('exp 前 2 小时内刷新：返回新 exp 与新 jti，ver 单调递增', async () => {
    const { cookie, jti } = await issueSession(env.DB, 'admin', SECRET)

    // 把这一行改成"1 小时后过期"，并用库里数据重签一个合法 Cookie
    // （能重签是因为测试知道 secret；真实场景里攻击者不知道）。
    const soon = new Date((Math.floor(Date.now() / 1000) + 3600) * 1000).toISOString()
    await exec(env.DB, 'UPDATE sessions SET expires_at = ? WHERE jti = ?', soon, jti)
    const payload: SessionPayload = {
      sub: 'admin',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      jti,
      ver: 1,
    }
    const staleCookie = await signForTest(payload)

    const result = await maybeRefresh(env.DB, payload, SECRET)
    expect(result.status).toBe('refreshed')
    if (result.status === 'invalid') throw new Error('有效会话续期失败')
    const refreshed = result.payload
    expect(refreshed.exp).toBeGreaterThan(payload.exp)
    expect(refreshed.exp - refreshed.iat).toBe(SESSION_TTL_SECONDS)
    expect(refreshed.ver).toBe(payload.ver + 1)
    expect(refreshed.jti).not.toBe(payload.jti)
    expect(refreshed.sub).toBe('admin')

    // 旧 Cookie 立即失效（精确吊销靠 D1）。
    expect(await verifySession(env.DB, staleCookie, SECRET)).toBeNull()
    // 续期后的载荷能验过（新行已落库）。
    expect((await verifySession(env.DB, await signForTest(refreshed), SECRET))?.jti).toBe(refreshed.jti)
    await waitVer(refreshed.jti, refreshed.ver)
  })

  it('exp 前 2 小时之外：原样返回（不刷新、不写库）', async () => {
    const { cookie, jti } = await issueSession(env.DB, 'admin', SECRET)
    const payload = decodePayload(cookie) // exp 在 8 小时后

    const same = await maybeRefresh(env.DB, payload, SECRET)
    expect(same).toEqual({ status: 'unchanged', payload })

    // 库里没有新行，原行 ver 不变。
    expect((await sessionRow(jti))!.ver).toBe(1)
    const rows = await query(env.DB, 'SELECT jti FROM sessions')
    expect(rows.length).toBe(1)
  })

  it('连续续期：ver 单调递增，旧 Cookie 依次失效', async () => {
    const first = await issueSession(env.DB, 'admin', SECRET)
    let payload = decodePayload(first.cookie)
    let previousCookie = first.cookie

    const seen: number[] = [payload.ver]
    for (let i = 0; i < 3; i++) {
      // 把库里这一行改成"1 小时后过期"，并重签一个 exp 同步的合法 Cookie
      // （能重签是因为测试知道 secret；真实场景里攻击者不知道）。
      const now = Math.floor(Date.now() / 1000)
      const soon = new Date((now + 3600) * 1000).toISOString()
      await exec(env.DB, 'UPDATE sessions SET expires_at = ? WHERE jti = ?', soon, payload.jti)
      const stale: SessionPayload = { ...payload, iat: now, exp: now + 3600 }
      const staleCookie = await signForTest(stale)
      expect(await verifySession(env.DB, staleCookie, SECRET)).not.toBeNull()

      const result = await maybeRefresh(env.DB, stale, SECRET)
      expect(result.status).toBe('refreshed')
      if (result.status === 'invalid') throw new Error('有效会话续期失败')
      const next = result.payload
      expect(next.ver).toBeGreaterThan(payload.ver)
      seen.push(next.ver)

      // 上一轮的 Cookie 立即失效；新载荷可验过。
      expect(await verifySession(env.DB, previousCookie, SECRET)).toBeNull()
      const nextCookie = await signForTest(next)
      expect((await verifySession(env.DB, nextCookie, SECRET))?.ver).toBe(next.ver)

      payload = next
      previousCookie = nextCookie
    }

    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThan(seen[i - 1])
    // 最初的 Cookie 早就失效了。
    expect(await verifySession(env.DB, first.cookie, SECRET)).toBeNull()
  })

  it('重放旧会话载荷被明确拒绝，不把 ver 退回', async () => {
    const { jti } = await issueSession(env.DB, 'admin', SECRET)
    const now = Math.floor(Date.now() / 1000)
    const stale: SessionPayload = { sub: 'admin', iat: now, exp: now + 3600, jti, ver: 1 }
    const soon = new Date((now + 3600) * 1000).toISOString()
    await exec(env.DB, 'UPDATE sessions SET expires_at = ? WHERE jti = ?', soon, jti)

    const result = await maybeRefresh(env.DB, stale, SECRET)
    expect(result.status).toBe('refreshed')
    if (result.status === 'invalid') throw new Error('有效会话续期失败')
    expect(result.payload.ver).toBe(2)

    const replay = await maybeRefresh(env.DB, stale, SECRET)
    expect(replay).toEqual({ status: 'invalid' })
    // 库里仍是 2，没被退回。
    const rows = await query<{ ver: number }>(
      env.DB, 'SELECT ver FROM sessions WHERE sub = ? ORDER BY ver DESC LIMIT 1', 'admin',
    )
    expect(rows[0].ver).toBe(2)
  })

  it('已吊销的会话不续期，返回明确的 invalid', async () => {
    const { jti } = await issueSession(env.DB, 'admin', SECRET)
    const now = Math.floor(Date.now() / 1000)
    const payload: SessionPayload = { sub: 'admin', iat: now, exp: now + 3600, jti, ver: 1 }
    await revokeSession(env.DB, jti)

    expect(await maybeRefresh(env.DB, payload, SECRET)).toEqual({ status: 'invalid' })
    expect(await sessionRow(jti)).toBeDefined()
    expect((await sessionRow(jti))!.revoked).toBe(1)
  })

  it('空 secret 续期：抛 SessionError，且旧会话行仍在、仍有效（先签后写）', async () => {
    const { cookie, jti } = await issueSession(env.DB, 'admin', SECRET)
    const payload = decodePayload(cookie)

    // 把这一行改成"1 小时后过期"，让 maybeRefresh 真的走到续期分支。
    const now = Math.floor(Date.now() / 1000)
    const soon = new Date((now + 3600) * 1000).toISOString()
    await exec(env.DB, 'UPDATE sessions SET expires_at = ? WHERE jti = ?', soon, jti)
    const stale: SessionPayload = { ...payload, iat: now, exp: now + 3600 }
    const staleCookie = await signForTest(stale)

    // 空 secret → 签名先失败，抛 SessionError（消息不含载荷）。
    const err = await maybeRefresh(env.DB, stale, '').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SessionError)
    expect((err as Error).message).not.toContain('admin')

    // 关键：旧行没被删、也没插入孤儿新行——旧会话依然有效。
    const rows = await query<{ jti: string }>(env.DB, 'SELECT jti FROM sessions')
    expect(rows.map((r) => r.jti)).toEqual([jti])
    expect((await sessionRow(jti))!.revoked).toBe(0)
    expect((await sessionRow(jti))!.ver).toBe(1)
    expect(await verifySession(env.DB, staleCookie, SECRET)).not.toBeNull()
  })

  it('错误路径不含载荷/Cookie 内容（不进错误链）', async () => {
    const { cookie } = await issueSession(env.DB, 'admin', SECRET)
    const payload = decodePayload(cookie)
    const { sig } = parseCookie(cookie)
    const secretNeedle = SECRET

    // 1) verifySession 的拒绝路径：吞异常返回 null，不外泄。
    for (const bad of ['', 'garbage', reassemble(cookie, { ...payload, sub: 'root' })]) {
      expect(await verifySession(env.DB, bad, SECRET)).toBeNull()
    }

    // 畸形载荷返回固定拒绝结果，不抛出含载荷内容的底层异常。
    const broken = { ...payload, exp: 'not-a-number' } as unknown as SessionPayload
    const rejected = await maybeRefresh(env.DB, broken, SECRET)
    expect(rejected).toEqual({ status: 'invalid' })
    for (const n of [...needles(payload), sig, secretNeedle]) {
      expect(JSON.stringify(rejected).includes(n)).toBe(false)
    }
  })
})

/**
 * 测试辅助：用被测模块自己的 `signSession` 签一个载荷。
 *
 * 只用于"构造一个签名合法但内容受控"的 Cookie（模拟快到期/旧 ver），
 * 不参与被测逻辑本身——签名正确性由「篡改即失效」那几条独立断言。
 */
async function signForTest(payload: SessionPayload): Promise<string> {
  return `${SESSION_COOKIE_NAME}=${await signSession(payload, SECRET)}`
}

// 续期窗口常量：spec §7.3「exp 前 2 小时内刷新」。
describe('session: 常量与 spec 对齐', () => {
  it('续期窗口 2 小时，且小于有效期', () => {
    expect(REFRESH_LEEWAY_SECONDS).toBe(2 * 60 * 60)
    expect(REFRESH_LEEWAY_SECONDS).toBeLessThan(SESSION_TTL_SECONDS)
  })
})