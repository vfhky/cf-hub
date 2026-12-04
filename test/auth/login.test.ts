/**
 * 登录路由 + 限流 + 鉴权中间件（spec §7.3、§7.4；plan Task 7）。
 *
 * 测试跑在真实 workerd 里，经 `cloudflare:test` 的 `SELF` 打到 Worker 入口。
 * `SELF.fetch` 的 `env` 就是测试进程的 `env`（同一个 Miniflare），所以测试
 * 侧用 `env.DB` 预置 `admin` 账号行 / 查 `sessions` 表，与服务端读的是同一个库。
 *
 * 前置：本文件在 `login` project 下跑（见 vitest.config.ts），该 project 注入了
 * 4 个**确定性假 secret**（非真实密钥）以通过 index.ts 的 fail-closed 启动校验；
 * 密码 hash 由本文件在 `beforeEach` 用 `hashPassword` 现算并写入 D1，与注入的
 * 用户名/secret 一起构成完整登录流程。`default` project 不注入 secret，
 * bootstrap.test.ts 的 fail-closed 断言不受影响。
 *
 * 核心不变量：
 * - 登录成功 302 + `__Host-` Cookie，D1 落一行会话。
 * - 用户名/密码任一错都 401，绝不签发会话、绝不泄露"用户名是否存在"。
 * - 限流按 IP，由 D1 原子累计，KV 只缓存封禁截止时间，退避先于密码校验。
 * - 限流计数只含 key 前缀与数字，不含用户名/CF-Connecting-IP 原文。
 * - authMiddleware：无有效会话 → 302 `/login`；有效会话放行。
 * - 错误/拒绝响应不回显密码、用户名、hash、secret、IP。
 */
import { describe, it, expect, beforeEach, inject } from 'vitest'
import { SELF, env, applyD1Migrations } from 'cloudflare:test'
import { exec, query } from '../../src/db/client'
import { RATE_LIMIT_MAX_FAILURES, rateLimitKey, loginRoute } from '../../src/auth/login'
import { getMeta, META_KEYS } from '../../src/services/meta'
import { seedSetup, clearMeta } from '../helpers/seed'
import type { TestMigration } from '../global-setup'

const migrations = inject('migrations')

/** 假配置：全部是测试占位值，不是真实密钥，也不进错误链。 */
const USERNAME = 'admin'
const PASSWORD = 'correct horse battery staple'
const TOKEN_PASSPHRASE = 'test-passphrase-for-cf-hub-vitest-suite'
const IP = '203.0.113.7'

/** 绝不能出现在任何响应体里的敏感值。 */
const FORBIDDEN_IN_BODY = [
  PASSWORD,
  USERNAME,
  TOKEN_PASSPHRASE,
  '__Host-', // 401/429 不得签发 Cookie
  'pbkdf2', // hash 方案名不得外泄
]

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  await exec(env.DB, 'DELETE FROM sessions')
  await exec(env.DB, 'DELETE FROM login_failures')
  await exec(env.DB, 'DELETE FROM accounts')

  // login project 注入了 TOKEN_PASSPHRASE；播种五行 meta（管理员凭据/会话密钥/盐/校验值）。
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: USERNAME, password: PASSWORD, passphrase: TOKEN_PASSPHRASE })

  // 清空限流计数（KV 跨用例持久，不清会串扰）。
  const kv = (env as unknown as Record<string, { list(): Promise<{ keys: { name: string }[] }>; delete(name: string): Promise<void> }>).RATE_LIMIT
  for (const k of (await kv.list()).keys) await kv.delete(k.name)

  await exec(
    env.DB,
    `INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce)
     VALUES (?, ?, ?, ?, ?)`,
    'acct_1',
    'test',
    'cf-test',
    'cipher-placeholder',
    'nonce-placeholder',
  )
})

interface SessionRow {
  jti: string
  sub: string
  revoked: number
  ver: number
}

async function sessionRows(): Promise<SessionRow[]> {
  return query<SessionRow>(env.DB, 'SELECT jti, sub, revoked, ver FROM sessions')
}

/** 按 IP 发登录请求。`ip` 缺省用测试常量。 */
function login(
  body: URLSearchParams,
  ip: string = IP,
): Promise<Response> {
  return SELF.fetch('https://cf-hub.test/login', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'cf-connecting-ip': ip,
      // 同源（spec §7.5）：变更请求必须带 Origin，缺失即 403。
      origin: 'https://cf-hub.test',
    },
    body: body.toString(),
  })
}

function credentials(username: string, password: string): URLSearchParams {
  return new URLSearchParams({ username, password })
}

describe('login: KV 故障不影响 D1 权威限流', () => {
  async function app(kv: KVNamespace) {
    return loginRoute({
      db: env.DB, kv, adminUsername: USERNAME,
      adminPasswordHash: (await getMeta(env.DB, META_KEYS.adminPasswordHash))!,
      sessionSecret: (await getMeta(env.DB, META_KEYS.sessionSecret))!,
      isSetupComplete: async () => true,
    })
  }
  const request = (password: string) => ({
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': IP },
    body: credentials(USERNAME, password),
  })

  it('快速失败不逐次写同一 KV key，封禁状态只写一次', async () => {
    let writes = 0
    let cached: string | null = null
    const kv = {
      get: async () => cached,
      put: async (_key: string, value: string) => {
        if (++writes > 1) throw new Error('KV write cooldown')
        cached = value
      },
      delete: async () => { cached = null },
    } as unknown as KVNamespace
    const route = await app(kv)
    for (let i = 0; i < 5; i++) {
      expect((await route.request('https://x/login', request('wrong-password'))).status).toBe(401)
    }
    expect((await route.request('https://x/login', request(PASSWORD))).status).toBe(429)
    expect(writes).toBe(1)
  })

  it('KV read/write/delete 均失败仍累计失败并阻断，另一个IP可成功登录', async () => {
    const fail = async () => { throw new Error('KV unavailable') }
    const route = await app({ get: fail, put: fail, delete: fail } as unknown as KVNamespace)
    for (let i = 0; i < 5; i++) {
      expect((await route.request('https://x/login', request('wrong-password'))).status).toBe(401)
    }
    expect((await route.request('https://x/login', request(PASSWORD))).status).toBe(429)
    const other = request(PASSWORD)
    other.headers['cf-connecting-ip'] = '198.51.100.22'
    expect((await route.request('https://x/login', other)).status).toBe(302)
  })
})

describe('login: 成功路径', () => {
  it('正确凭据登录成功：302 + __Host- Cookie + 落一行会话', async () => {
    const res = await login(credentials(USERNAME, PASSWORD))
    expect(res.status).toBe(302)

    const setCookie = res.headers.get('set-cookie')
    expect(setCookie).toContain('__Host-')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('Secure')
    expect(setCookie).toContain('SameSite=Strict')

    const rows = await sessionRows()
    expect(rows.length).toBe(1)
    expect(rows[0].sub).toBe(USERNAME)
    expect(rows[0].revoked).toBe(0)
  })
})

describe('login: 拒绝路径', () => {
  it('密码错 → 401，不签发会话', async () => {
    const res = await login(credentials(USERNAME, 'wrong-password'))
    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(await sessionRows()).toHaveLength(0)
  })

  it('用户名错 → 401，不签发会话', async () => {
    const res = await login(credentials('root', PASSWORD))
    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(await sessionRows()).toHaveLength(0)
  })

  it('用户名错与密码错的响应体一致（不泄露用户名是否存在）', async () => {
    const badUser = await login(credentials('root', PASSWORD))
    const badPass = await login(credentials(USERNAME, 'wrong-password'))
    expect(badUser.status).toBe(badPass.status)
    expect(await badUser.text()).toBe(await badPass.text())
  })

  it('缺字段 → 401，不签发会话、不 500', async () => {
    const res = await login(new URLSearchParams({ username: USERNAME }))
    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(await sessionRows()).toHaveLength(0)
  })

  it('空用户名 / 空密码 → 401', async () => {
    for (const body of [
      new URLSearchParams({ username: '', password: PASSWORD }),
      new URLSearchParams({ username: USERNAME, password: '' }),
      new URLSearchParams(),
    ]) {
      const res = await login(body)
      expect(res.status, body.toString()).toBe(401)
      expect(res.headers.get('set-cookie')).toBeNull()
    }
    expect(await sessionRows()).toHaveLength(0)
  })

  it('拒绝响应不回显密码/用户名/hash/secret，也不签发 Cookie', async () => {
    const res = await login(credentials(USERNAME, 'wrong-password'))
    const body = await res.text()
    for (const needle of FORBIDDEN_IN_BODY) {
      expect(body.includes(needle), `401 body 不得包含 ${needle}`).toBe(false)
    }
  })
})

describe('login: 限流（按 IP、KV 计数、指数退避）', () => {
  it(`连续失败 ${RATE_LIMIT_MAX_FAILURES} 次后，第 ${RATE_LIMIT_MAX_FAILURES + 1} 次 → 429`, async () => {
    for (let i = 0; i < RATE_LIMIT_MAX_FAILURES; i++) {
      const res = await login(credentials(USERNAME, 'wrong-password'))
      expect(res.status, `第 ${i + 1} 次应 401`).toBe(401)
    }
    const blocked = await login(credentials(USERNAME, 'wrong-password'))
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('set-cookie')).toBeNull()
  })

  it('429 先于密码校验短路：即使密码正确也拒（且需等退避窗口）', async () => {
    for (let i = 0; i < RATE_LIMIT_MAX_FAILURES; i++) {
      await login(credentials(USERNAME, 'wrong-password'))
    }
    const blocked = await login(credentials(USERNAME, PASSWORD))
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('set-cookie')).toBeNull()
    expect(await sessionRows()).toHaveLength(0)
  })

  it('按 IP 隔离：A 触发限流不影响 B', async () => {
    for (let i = 0; i < RATE_LIMIT_MAX_FAILURES; i++) {
      await login(credentials(USERNAME, 'wrong-password'), '198.51.100.1')
    }
    // A 已被限流
    expect((await login(credentials(USERNAME, 'wrong-password'), '198.51.100.1')).status).toBe(429)
    // B 仍可按正确凭据登录
    const res = await login(credentials(USERNAME, PASSWORD), '198.51.100.2')
    expect(res.status).toBe(302)
    expect(res.headers.get('set-cookie')).toContain('__Host-')
  })

  it('成功登录不消耗失败配额（阈值内成功不受影响）', async () => {
    for (let i = 0; i < RATE_LIMIT_MAX_FAILURES - 1; i++) {
      await login(credentials(USERNAME, 'wrong-password'))
    }
    const ok = await login(credentials(USERNAME, PASSWORD))
    expect(ok.status).toBe(302)
    expect(ok.headers.get('set-cookie')).toContain('__Host-')
  })

  it('限流计数键不含用户名 / IP 原文（KV 里只有前缀与摘要）', async () => {
    const key = await rateLimitKey(IP)
    expect(key.startsWith('rl:')).toBe(true)
    expect(key.includes(IP)).toBe(false)
    expect(key.includes(USERNAME)).toBe(false)
    // 摘要用 base64url（含 `-`/`_`），不是 hex。
    expect(key).toMatch(/^rl:[A-Za-z0-9_-]+$/)

    for (let i = 0; i < RATE_LIMIT_MAX_FAILURES; i++) {
      await login(credentials(USERNAME, 'wrong-password'))
    }
    const kv = (env as unknown as Record<string, { list(): Promise<{ keys: { name: string }[] }> }>).RATE_LIMIT
    for (const k of (await kv.list()).keys) {
      expect(k.name.startsWith('rl:')).toBe(true)
      expect(k.name.includes(IP)).toBe(false)
      expect(k.name.includes(USERNAME)).toBe(false)
      expect(k.name).toMatch(/^rl:[A-Za-z0-9_-]+$/)
    }
  })

  it('429 响应体不含密码/用户名/secret/IP', async () => {
    for (let i = 0; i < RATE_LIMIT_MAX_FAILURES; i++) {
      await login(credentials(USERNAME, 'wrong-password'))
    }
    const res = await login(credentials(USERNAME, PASSWORD))
    expect(res.status).toBe(429)
    const body = await res.text()
    for (const needle of [...FORBIDDEN_IN_BODY, IP]) {
      expect(body.includes(needle), `429 body 不得包含 ${needle}`).toBe(false)
    }
  })
})

describe('authMiddleware: 未登录跳 /login', () => {
  it('GET /dashboard 无 Cookie → 302 /login', async () => {
    const res = await SELF.fetch('https://cf-hub.test/dashboard', { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
  })

  it('伪造 Cookie → 302 /login（验不过不放行）', async () => {
    const res = await SELF.fetch('https://cf-hub.test/dashboard', {
      redirect: 'manual',
      headers: { cookie: '__Host-cfhub=eyJmb28iOiJiYXIifQ.AAAA' },
    })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
  })

  it('登录后带 Cookie 访问 /dashboard → 放行（非 302 到 /login）', async () => {
    const res = await login(credentials(USERNAME, PASSWORD))
    const setCookie = res.headers.get('set-cookie')
    expect(setCookie).not.toBeNull()
    const cookie = setCookie!.split(';')[0]

    const dash = await SELF.fetch('https://cf-hub.test/dashboard', {
      headers: { cookie },
    })
    expect(dash.status).toBe(200)
    expect(dash.headers.get('location')).toBeNull()
  })
})

describe('logout: 精确吊销当前会话（spec §7.3）', () => {
  /** 发一个带会话 Cookie + 同源 Origin 的 POST /logout。 */
  function logout(cookie?: string): Promise<Response> {
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      // 同源（spec §7.5）：变更请求必须带 Origin，缺失即 403。
      origin: 'https://cf-hub.test',
    }
    if (cookie !== undefined) headers.cookie = cookie
    return SELF.fetch('https://cf-hub.test/logout', {
      method: 'POST',
      headers,
      body: '',
      redirect: 'manual',
    })
  }

  it('登出 → 302 /login，吊销该会话并清掉 Cookie', async () => {
    const res = await login(credentials(USERNAME, PASSWORD))
    const cookie = res.headers.get('set-cookie')!.split(';')[0]
    const jti = (await sessionRows())[0]!.jti

    const out = await logout(cookie)
    expect(out.status).toBe(302)
    expect(out.headers.get('location')).toBe('/login')
    // 清 Cookie：空值 + Max-Age=0 + 同样的 __Host- 属性（Secure/HttpOnly/SameSite）。
    const cleared = out.headers.get('set-cookie')!
    expect(cleared).toContain('__Host-cfhub=')
    expect(cleared).toContain('Max-Age=0')
    expect(cleared).toContain('Secure')
    expect(cleared).toContain('HttpOnly')
    expect(cleared).toContain('SameSite=Strict')

    // 精确吊销：库里这一行被标记 revoked，旧 Cookie 立即失效。
    const rows = await sessionRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.revoked).toBe(1)

    const after = await SELF.fetch('https://cf-hub.test/zones', {
      headers: { cookie },
      redirect: 'manual',
    })
    expect(after.status).toBe(302)
    expect(after.headers.get('location')).toBe('/login')
  })

  it('未登录登出 → 302 /login（幂等，不报 500）', async () => {
    const res = await logout()
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
    expect(await sessionRows()).toHaveLength(0)
  })

  it('跨站登出 → 403（变更请求的 Origin 校验对登出同样生效）', async () => {
    const res = await login(credentials(USERNAME, PASSWORD))
    const cookie = res.headers.get('set-cookie')!.split(';')[0]

    const cross = await SELF.fetch('https://cf-hub.test/logout', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://evil.example',
        cookie,
      },
      body: '',
    })
    expect(cross.status).toBe(403)
    // 会话没被吊销（跨站请求不该产生副作用）。
    expect((await sessionRows())[0]!.revoked).toBe(0)
  })
})

describe('login: 登录页', () => {
  it('GET /login → 200 且含用户名/密码表单', async () => {
    const res = await SELF.fetch('https://cf-hub.test/login')
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('<form')
    expect(body).toContain('name="username"')
    expect(body).toContain('name="password"')
  })
})
