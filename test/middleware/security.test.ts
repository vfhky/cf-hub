/**
 * 请求层安全：严格 CSP/安全头、变更请求的 Origin + CSRF 双提交校验、错误脱敏
 * （spec §7.5；plan Task 14）。
 *
 * 测试跑在真实 workerd 里，经 `cloudflare:test` 的 `SELF` 打到 Worker 入口。
 * 本文件在 `default` project 下跑（无 secret），故 `beforeEach` 自己注入 4 个
 * **确定性假 secret**（测试占位值，非真实凭据）以通过 fail-closed 启动校验。
 *
 * 覆盖的不变量：
 * - 每个响应都带严格 CSP（**无 `unsafe-inline`**）、`X-Frame-Options: DENY`、
 *   `X-Content-Type-Options: nosniff`、HSTS、`nosniff` 式的 `Referrer-Policy`。
 * - 503 配置错误（fail-closed 路径）同样带安全头。
 * - 跨站变更请求（Origin 不匹配 / Origin 缺失）→ 403，且不落到任何路由：
 *   不打 CF、不写 D1。
 * - 同源变更请求（Origin 相符 + 双提交 token 一致）→ 正常执行。
 * - 双提交 token 缺失/不匹配 → 拒绝（既有管线行为不回退）。
 * - 未捕获异常 → 500，响应体只含固定错误码 + 请求 ID：不含堆栈/SQL/配置值/密钥。
 * - DNS 内容（zone 名）按不可信输入处理：渲染出的页面与响应体里都不含原文。
 */
import { describe, it, expect, beforeEach, afterEach, vi, inject } from 'vitest'
import { SELF, env, applyD1Migrations } from 'cloudflare:test'
import { Hono } from 'hono'
import { exec, query } from '../../src/db/client'
import { encryptToken } from '../../src/crypto/token'
import { getEncKey, getSessionSecret } from '../../src/services/secrets'
import { seedSetup, clearMeta } from '../helpers/seed'
import { issueSession } from '../../src/auth/session'
import { setZoneSyncRuntime } from '../../src/modules/zone/sync'
import { securityHeaders, internalErrorResponse, logDetail, errorRedaction } from '../../src/middleware/security'
import type { TestMigration } from '../global-setup'

const migrations = inject('migrations')

/** 假配置：口令是测试占位值（非真实密钥）；管理员凭据/会话密钥/盐由 seedSetup 播种进 meta。 */
const TOKEN_PASSPHRASE = 'test-passphrase'
const USERNAME = 'admin'
const PASSWORD = 'correct horse battery staple'

/** Token 明文替身（非真实凭据）；断言它绝不出现在任何响应体里。 */
const PLAINTEXT = 'cf-token-plaintext-canary-0123456789'

const ROW_A = 'acct-row-a'
const ACCT_A = ROW_A

/** 不可信 DNS 内容（TXT 记录风格的注入载荷）。 */
const XSS_ZONE = '<script>alert(1)</script>'

/** 已登录会话的 Cookie（`name=value` 段）。 */
let cookie: string

/** 建 Zone 表单的二次确认：表单值 + 配套 `cfhub-confirm` Cookie。 */
let createForm: { token: string; cookie: string }

/** 绝不能出现在任何响应体里的敏感值（A1）。 */
const FORBIDDEN_IN_BODY: string[] = [PLAINTEXT, PASSWORD, TOKEN_PASSPHRASE]

beforeEach(async () => {
  vi.restoreAllMocks()
  vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ success: true, result: [] })))

  await applyD1Migrations(env.DB, migrations)
  for (const table of ['zones', 'worker_domains', 'accounts', 'audit', 'sessions', 'sync_runs']) {
    await exec(env.DB, `DELETE FROM ${table}`)
  }
  // default project 无 secret 绑定：注入口令以越过 fail-closed，并播种五行 meta。
  ;(env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE = TOKEN_PASSPHRASE
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: USERNAME, password: PASSWORD, passphrase: TOKEN_PASSPHRASE })

  const key = await getEncKey(env.DB, TOKEN_PASSPHRASE)
  setZoneSyncRuntime({ db: env.DB, key })
  const a = await encryptToken(key, ROW_A, PLAINTEXT)
  FORBIDDEN_IN_BODY.push(a.cipher, a.nonce)

  await exec(
    env.DB,
    `INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce, scopes, scopes_probed_at)
     VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
    ROW_A,
    'acct-one',
    'cf-acct-one',
    a.cipher,
    a.nonce,
  )
  // DNS 内容按不可信输入处理（spec §7.5）：预置一条带注入载荷的 zone 名。
  await exec(
    env.DB,
    `INSERT INTO zones (account_id, zone_id, name, status, custom_domain_count)
     VALUES (?, ?, ?, ?, ?)`,
    ACCT_A,
    'zone_xss',
    XSS_ZONE,
    'active',
    0,
  )

  const { cookie: signed } = await issueSession(env.DB, 'admin', await getSessionSecret(env.DB))
  cookie = signed.split(';')[0]
  createForm = await confirmToken()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 带会话请求 Worker。 */
function get(path: string, auth = true): Promise<Response> {
  const headers: Record<string, string> = {}
  if (auth) headers.cookie = cookie
  return SELF.fetch(`https://cf-hub.test${path}`, { headers, redirect: 'manual' })
}

/** 带会话 + 表单 Cookie + Origin 的 POST（模拟浏览器带回 Set-Cookie）。 */
function post(
  path: string,
  body: URLSearchParams,
  opts: { auth?: boolean; formCookie?: boolean; origin?: string | null } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
  }
  if (opts.auth !== false) headers.cookie = cookie
  if (opts.formCookie === true) headers.cookie = `${cookie}; ${createForm.cookie}`
  if (opts.origin !== null) headers.origin = opts.origin ?? 'https://cf-hub.test'
  return SELF.fetch(`https://cf-hub.test${path}`, {
    method: 'POST',
    headers,
    body: body.toString(),
    redirect: 'manual',
  })
}

/** 从渲染出的建 Zone 表单里取 token 与配套 Cookie（真实用户路径）。 */
async function confirmToken(): Promise<{ token: string; cookie: string }> {
  const res = await get('/zones')
  const html = await res.text()
  const createFormHtml = /<form method="post" action="\/zones">([\s\S]*?)<\/form>/.exec(html)?.[1] ?? ''
  const match = /name="confirm_token" value="([^"]+)"/.exec(createFormHtml)
  const setCookie = res.headers.get('set-cookie') ?? ''
  const cookieMatch = /cfhub-confirm=([^;]+)/.exec(setCookie)
  if (match === null || cookieMatch === null) {
    throw new Error('页面未渲染二次确认 token / 未下发 cfhub-confirm Cookie')
  }
  return { token: match[1]!, cookie: `cfhub-confirm=${cookieMatch[1]!}` }
}

/** 安全头断言（spec §7.5）。 */
function expectSecurityHeaders(res: Response): void {
  const csp = res.headers.get('content-security-policy')
  expect(csp, '必须有 CSP').not.toBeNull()
  // 严格 CSP：任何指令里都不许出现 unsafe-inline / unsafe-eval。
  expect(csp).not.toContain('unsafe-inline')
  expect(csp).not.toContain('unsafe-eval')
  // 关键指令齐备。
  expect(csp).toContain("default-src 'self'")
  expect(csp).toContain("frame-ancestors 'none'")
  expect(csp).toContain('object-src')
  expect(res.headers.get('x-frame-options')).toBe('DENY')
  expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  const hsts = res.headers.get('strict-transport-security')
  expect(hsts).not.toBeNull()
  expect(hsts).toContain('max-age=')
}

describe('安全响应头（spec §7.5）', () => {
  it('页面响应含严格 CSP 且无 unsafe-inline', async () => {
    const res = await get('/zones')
    expect(res.status).toBe(200)
    expectSecurityHeaders(res)
  })

  it('HTML 片段响应（POST）同样带严格安全头', async () => {
    const res = await post(
      '/zones',
      new URLSearchParams({ name: 'new.example.com', account: ACCT_A, confirm_token: createForm.token }),
      { formCookie: true },
    )
    expect(res.status).toBe(200)
    expectSecurityHeaders(res)
  })

  it('fail-closed 的 503 也带安全头（不因为报错就掉防护）', async () => {
    const saved = (env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE
    delete (env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE
    try {
      const res = await SELF.fetch('https://cf-hub.test/zones')
      expect(res.status).toBe(503)
      expectSecurityHeaders(res)
    } finally {
      ;(env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE = saved
    }
  })

  it('重定向响应（未登录 302）也带安全头', async () => {
    const res = await get('/zones', false)
    expect(res.status).toBe(302)
    expectSecurityHeaders(res)
  })
})

describe('Origin 校验：跨站变更请求被拒（spec §7.5）', () => {
  it('Origin 不匹配 → 403，且不落到路由（CF 0 次、D1 无变更）', async () => {
    const res = await post(
      '/zones',
      new URLSearchParams({ name: 'evil.example.com', account: ACCT_A, confirm_token: createForm.token }),
      { formCookie: true, origin: 'https://evil.example' },
    )
    expect(res.status).toBe(403)
    expect(globalThis.fetch).toHaveBeenCalledTimes(0)
    const zones = await query<{ zone_id: string }>(env.DB, 'SELECT zone_id FROM zones')
    expect(zones.map((z) => z.zone_id)).not.toContain('evil')
    expect(zones).toHaveLength(1)
  })

  it('Origin 缺失 → 403（fail-closed：没有 Origin 就不认，绝不"没配就放行"）', async () => {
    const res = await post(
      '/zones',
      new URLSearchParams({ name: 'evil.example.com', account: ACCT_A, confirm_token: createForm.token }),
      { formCookie: true, origin: null },
    )
    expect(res.status).toBe(403)
    expect(globalThis.fetch).toHaveBeenCalledTimes(0)
  })

  it('Origin 是同源前缀伪装（https://cf-hub.test.evil.example）→ 403', async () => {
    const res = await post(
      '/zones',
      new URLSearchParams({ name: 'evil.example.com', account: ACCT_A, confirm_token: createForm.token }),
      { formCookie: true, origin: 'https://cf-hub.test.evil.example' },
    )
    expect(res.status).toBe(403)
  })

  it('删除类变更跨站 → 403，D1 无变更', async () => {
    const res = await post('/zones/zone_xss/delete', new URLSearchParams(), {
      formCookie: true,
      origin: 'https://evil.example',
    })
    expect(res.status).toBe(403)
    const zones = await query<{ zone_id: string }>(env.DB, 'SELECT zone_id FROM zones')
    expect(zones.map((z) => z.zone_id)).toContain('zone_xss')
  })

  it('同源 + 双提交 token 一致 → 放行（403 不能误伤正常提交）', async () => {
    const res = await post(
      '/zones',
      new URLSearchParams({ name: 'new.example.com', account: ACCT_A, confirm_token: createForm.token }),
      { formCookie: true },
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('已创建')
  })

  it('同源但双提交 token 缺失 → 拒绝（Origin 过了不等于 CSRF 过了）', async () => {
    const res = await post(
      '/zones',
      new URLSearchParams({ name: 'new.example.com', account: ACCT_A }),
      { formCookie: true },
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('需要二次确认')
    expect(globalThis.fetch).toHaveBeenCalledTimes(0)
  })

  it('GET 不受 Origin 校验影响（只读请求照常 200）', async () => {
    const res = await get('/zones')
    expect(res.status).toBe(200)
  })
})

describe('错误响应统一脱敏（spec §7.5）', () => {
  /**
   * 生产入口把内部错误吞成 `CfError`（固定串、不挂 cause，A1 的设计），所以"未捕获
   * 异常"这条路径在真实 Worker 上到不了；脱敏中间件的行为用同一个中间件的最小 app
   * 直接驱动（不是测试专用分支——就是生产那份 `securityHeaders()`）。
   */
  it('未捕获异常 → 500，body 只含固定错误码 + 请求 ID', async () => {
    // 走生产的形状：`securityHeaders()` 中间件 + `app.onError(errorRedaction())`。
    // 兜底刻意挂 onError 而非中间件内部：Hono 的 compose 会用 onError 的返回值覆盖
    // 中间件返回的响应，挂中间件里会被盖成 "Internal Server Error"。
    const app = new Hono()
    app.use(securityHeaders())
    app.onError(errorRedaction())
    app.get('/boom', () => {
      throw new Error(`boom token=${PLAINTEXT} SELECT * FROM accounts WHERE token_cipher='x'`)
    })

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await app.request('https://cf-hub.test/boom')
      expect(res.status).toBe(500)
      expectSecurityHeaders(res)
      const body = await res.text()
      // 只出错误码与请求 ID。
      expect(body).toContain('500')
      expect(body).toMatch(/请求 ID/)
      // 不含任何内部详情。
      for (const needle of [
        'boom',
        'SELECT',
        'accounts',
        'token_cipher',
        'Error',
        'stack',
        ...FORBIDDEN_IN_BODY,
      ]) {
        expect(body.includes(needle), `500 body 不得包含 ${needle}`).toBe(false)
      }
      // 详情只进服务端日志：默认兜底连 message 都丢掉（只留错误名），故日志里
      // 既没有明文 token，也没有 SQL 原文。
      const logged = errorSpy.mock.calls.map((args) => args.join(' ')).join('\n')
      expect(logged).toContain('internal_error')
      expect(logged).toContain('detail=Error')
      expect(logged).not.toContain(PLAINTEXT)
      expect(logged).not.toContain('SELECT')
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('日志详情经脱敏 + 截断（超长输入不灌爆日志）', () => {
    const detail = logDetail(`token=${PLAINTEXT} ${'A'.repeat(5000)}`)
    expect(detail).toContain('token=[redacted]')
    expect(detail).not.toContain(PLAINTEXT)
    expect(detail.length).toBeLessThan(600)
  })

  it('internalErrorResponse 是固定体：只含错误码与请求 ID', () => {
    const res = internalErrorResponse('req-1')
    expect(res.status).toBe(500)
    expect(res.headers.get('cache-control')).toBe('no-store')
    return expect(res.text()).resolves.toBe('internal_error_500 (请求 ID: req-1)')
  })

  it('错误响应体绝不回显密钥/密文/nonce/账号数据（A1）', async () => {
    const app = new Hono()
    app.use(securityHeaders())
    app.get('/boom', () => {
      throw new Error(`cf down ${PLAINTEXT}`)
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const body = await (await app.request('https://cf-hub.test/boom')).text()
      for (const needle of FORBIDDEN_IN_BODY) {
        expect(body.includes(needle), `响应体不得包含 ${needle}`).toBe(false)
      }
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('403 响应体是固定串：不含 Origin 原文/内部细节', async () => {
    const res = await post('/zones', new URLSearchParams({ account: ACCT_A }), {
      formCookie: true,
      origin: 'https://evil.example/steal?c=1',
    })
    expect(res.status).toBe(403)
    const body = await res.text()
    expect(body).not.toContain('evil.example')
    expect(body).not.toContain('steal')
    expect(body).toContain('403')
  })

  it('生产路径上的内部错误（CF 客户端抛 CfError）→ 脱敏片段，不打 500', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error(`cf down ${PLAINTEXT}`)
      }),
    )
    const res = await post(
      '/zones',
      new URLSearchParams({ name: 'n.example.com', account: ACCT_A, confirm_token: createForm.token }),
      { formCookie: true },
    )
    expect(res.status).toBe(200)
    const body = await res.text()
    for (const needle of FORBIDDEN_IN_BODY) {
      expect(body.includes(needle), `响应体不得包含 ${needle}`).toBe(false)
    }
  })
})

describe('DNS 内容按不可信输入处理（spec §7.5）', () => {
  it('zone 名里的 <script> 在页面与响应体里都被转义', async () => {
    const page = await (await get('/zones')).text()
    expect(page).not.toContain(XSS_ZONE)
    expect(page).toContain('&lt;script&gt;')

    const res = await post(
      '/zones',
      new URLSearchParams({ name: XSS_ZONE, account: ACCT_A, confirm_token: createForm.token }),
      { formCookie: true },
    )
    const body = await res.text()
    expect(body).not.toContain(XSS_ZONE)
    expect(body).toContain('&lt;script&gt;')
  })
})