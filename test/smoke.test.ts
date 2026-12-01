/**
 * 端到端冒烟（plan Task 15）：登录 → dashboard → 手动同步 → `sync_runs` 状态可见。
 *
 * 与模块测试的分工：模块测试逐个盯单条不变量（二次确认、C2、预算…），本文件只盯
 * **整条链路是否真的通**——真 workerd、真 D1（`env.DB`，与 Worker 同 isolate）、
 * 真会话 Cookie、真 `ctx.waitUntil()` 后台任务。CF 出口用 `vi.stubGlobal('fetch')`
 * 替身：测试必须离线可跑（CI 无 CF 凭据），但替身之外的一切都是生产路径。
 *
 * 前置：本文件在 `default` project 下跑（无 secret），故 `beforeEach` 自己把 4 个
 * **确定性假 secret** 注入 `env`（与 zone.test.ts 同法），并用 `hashPassword` 现算
 * 密码 hash——登录走的是真实 PBKDF2 校验，不是"绕过登录直接塞 Cookie"。
 *
 * 核心断言：
 * - 未登录访问受保护页 → 302 `/login`；正确凭据 → 302 + `__Host-` Cookie。
 * - 带 Cookie 访问 `/zones` 与 `/worker-domains` → 200，且一次 CF 都不打（页面只读 D1）。
 * - 手动同步 → 立即"已排队"，后台跑完在 `sync_runs` 落终态行（状态可见）、锁释放。
 * - 整条链路的响应体都不含 Token 明文/密文/nonce/secret（A1）。
 */
import { describe, it, expect, beforeEach, afterEach, vi, inject } from 'vitest'
import { SELF, env, applyD1Migrations } from 'cloudflare:test'
import { exec, query } from '../src/db/client'
import { encryptToken } from '../src/crypto/token'
import { getEncKey } from '../src/services/secrets'
import { seedSetup, clearMeta } from './helpers/seed'
import { setZoneSyncRuntime } from '../src/modules/zone/sync'
import { setWorkerDomainSyncRuntime } from '../src/modules/workers-domain/sync'
import { CF_API_BASE } from '../src/integrations/cf/client'
import type { TestMigration } from './global-setup'

const migrations = inject('migrations')

/** 假配置：口令是测试占位值（非真实密钥）；管理员凭据/会话密钥/盐由 seedSetup 播种进 meta。 */
const USERNAME = 'admin'
/** 管理员口令 ≥32 字符：/setup 强制下限（见 config.MIN_ADMIN_PASSWORD_LENGTH），端到端用例须满足。 */
const PASSWORD = 'correct horse battery staple 12345'
const TOKEN_PASSPHRASE = 'test-passphrase-for-cf-hub-vitest-suite'

/** Token 明文替身（非真实凭据）；断言它绝不出现在任何响应体里。 */
const PLAINTEXT = 'cf-token-plaintext-canary-0123456789'

/**
 * 账号行 id（D1 主键、解密 AAD、外键 `zones.account_id`）与 cf_account_id（CF 路径段）
 * ——**刻意取不同值**：两者相同的话"路径用错 id"这类缺陷在测试里恒真、抓不到。
 */
const ROW_ID = 'acct-row-smoke'
const CF_ACCOUNT_ID = 'cf-acct-smoke'

/** 已登录会话 Cookie（`name=value` 段）。 */
let sessionCookie: string

/** 整条链路里绝不能出现的敏感值。密文/nonce 在 beforeEach 里补上。 */
const FORBIDDEN_IN_BODY: string[] = [PLAINTEXT, PASSWORD, TOKEN_PASSPHRASE]

interface SyncRunRow {
  id: string
  task: string
  status: string
  cursor: string | null
  started_at: string | null
  finished_at: string | null
}

/** 非锁行的 `sync_runs` 行（同步任务的审计行）。 */
async function runRows(): Promise<SyncRunRow[]> {
  return query<SyncRunRow>(
    env.DB,
    "SELECT id, task, status, cursor, started_at, finished_at FROM sync_runs WHERE id != 'lock:global'",
  )
}

/** 全局锁行（`lock:global`）：非空 = 锁被持有。 */
async function lockRows(): Promise<{ id: string }[]> {
  return query<{ id: string }>(env.DB, "SELECT id FROM sync_runs WHERE id = 'lock:global'")
}

/**
 * 轮询等待条件成立。
 *
 * 手动同步走 `ctx.waitUntil()`：响应先返回、任务在后台跑，故断言终态必须等。
 * 超时即抛（不是静默通过），避免"后台根本没跑"被伪装成成功。
 */
async function waitFor<T>(
  cond: () => Promise<T | null | undefined | false>,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await cond()
    if (value) return value
    if (Date.now() > deadline) throw new Error('waitFor 超时：后台同步未到达预期终态')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** 下一次 CF 响应的构造器；缺省返回空列表。 */
let nextCfResponse: () => Response = () => jsonResponse({ success: true, result: [] })

const fetchMock = vi.fn(async (_input: RequestInfo | URL) => nextCfResponse())

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(async () => {
  vi.restoreAllMocks()
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)

  await applyD1Migrations(env.DB, migrations)
  for (const table of ['zones', 'worker_domains', 'accounts', 'audit', 'sessions', 'sync_runs']) {
    await exec(env.DB, `DELETE FROM ${table}`)
  }
  // default project 无 secret 绑定：注入口令以越过 fail-closed（同 zone.test.ts 同法）。
  ;(env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE = TOKEN_PASSPHRASE
  // 播种首次运行的五行 meta（管理员凭据/会话密钥/加密盐/校验值），替掉原先塞 4 个 secret。
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: USERNAME, password: PASSWORD, passphrase: TOKEN_PASSPHRASE })

  const key = await getEncKey(env.DB, TOKEN_PASSPHRASE)
  // 同步任务的运行时（db/key）在正常请求里由 index.ts 注入；本文件也走 SELF.fetch，
  // 但显式注入同一份，避免依赖"某个用例先跑过"的隐式状态。
  setZoneSyncRuntime({ db: env.DB, key })
  setWorkerDomainSyncRuntime({ db: env.DB, key })

  const sealed = await encryptToken(key, ROW_ID, PLAINTEXT)
  FORBIDDEN_IN_BODY.push(sealed.cipher, sealed.nonce)
  await exec(
    env.DB,
    `INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce, scopes, scopes_probed_at)
     VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
    ROW_ID,
    'smoke',
    CF_ACCOUNT_ID,
    sealed.cipher,
    sealed.nonce,
  )

  // 清限流计数（KV 跨用例持久，不清会串扰）。
  const kv = (env as unknown as Record<string, { list(): Promise<{ keys: { name: string }[] }>; delete(name: string): Promise<void> }>).RATE_LIMIT
  for (const k of (await kv.list()).keys) await kv.delete(k.name)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** 按 IP 发登录请求（同源：变更请求必须带 Origin，spec §7.5）。 */
function login(body: URLSearchParams, ip = '203.0.113.7'): Promise<Response> {
  return SELF.fetch('https://cf-hub.test/login', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'cf-connecting-ip': ip,
      origin: 'https://cf-hub.test',
    },
    body: body.toString(),
  })
}

/** 带会话 Cookie 的 GET。 */
function get(path: string): Promise<Response> {
  return SELF.fetch(`https://cf-hub.test${path}`, {
    headers: { cookie: sessionCookie },
    redirect: 'manual',
  })
}

/** 带会话 + 同源 Origin 的 POST（手动同步表单无字段）。 */
function post(path: string): Promise<Response> {
  return SELF.fetch(`https://cf-hub.test${path}`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'https://cf-hub.test',
      cookie: sessionCookie,
    },
    body: '',
  })
}

/** 登录并把会话 Cookie 存进 `sessionCookie`（后续请求带它）。 */
async function loginAndGetCookie(): Promise<Response> {
  const res = await login(new URLSearchParams({ username: USERNAME, password: PASSWORD }))
  sessionCookie = res.headers.get('set-cookie')!.split(';')[0]
  return res
}

/** 从渲染出的页面里取同步表单的 action（真实用户路径：读页面，不 import 内部常量）。 */
function syncAction(html: string): string {
  const match = /<form method="post" action="([^"]*\/sync)">/.exec(html)
  if (match === null) throw new Error('页面未渲染同步表单')
  return match[1]!
}

/**
 * 从渲染出的页面里取**最后一个**同步表单的 action。
 *
 * dashboard 模板把两个模块的区块拼在一页里（Zone 在前、Workers 自定义域在后），
 * 故"最后一个 `/sync` 表单"就是 Workers 自定义域的同步按钮。读页面而不是 import
 * 内部常量：走的是真实用户路径。
 */
function lastSyncAction(html: string): string {
  const all = [...html.matchAll(/<form method="post" action="([^"]*\/sync)">/g)].map((m) => m[1]!)
  const last = all[all.length - 1]
  if (last === undefined) throw new Error('页面未渲染同步表单')
  return last
}

/**
 * 点一次手动同步并等后台任务落终态，返回该 `sync_runs` 行。
 *
 * 断言的是"立即返回 + 后台真跑完"：响应先拿到（含"已排队"），再轮询终态行。
 */
async function runOneSync(path: string, taskId: string): Promise<SyncRunRow> {
  const res = await post(path)
  expect(res.status, path).toBe(200)
  expect(await res.text(), path).toContain('已排队')

  return waitFor(async () => {
    const rows = await runRows()
    return rows.find((r) => r.task === taskId && (r.status === 'ok' || r.status === 'failed')) ?? null
  })
}

describe('冒烟：登录 → dashboard → 手动同步 → sync_runs 状态可见', () => {
  it('未登录访问受保护页 → 302 /login；正确凭据登录 → 302 + __Host- Cookie', async () => {
    const anon = await SELF.fetch('https://cf-hub.test/zones', { redirect: 'manual' })
    expect(anon.status).toBe(302)
    expect(anon.headers.get('location')).toBe('/login')

    const res = await loginAndGetCookie()
    expect(res.status).toBe(302)
    const setCookie = res.headers.get('set-cookie')!
    expect(setCookie).toContain('__Host-')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('Secure')
    expect(setCookie).toContain('SameSite=Strict')

    // 会话真落库（不是只在 Cookie 里）。
    const sessions = await query<{ jti: string; sub: string }>(env.DB, 'SELECT jti, sub FROM sessions')
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.sub).toBe(USERNAME)
  })

  // Task 4 Important 2 回归：/setup 写入 meta 的凭据必须能真正登录——否则 Task 4/5
  // 的先后顺序缺口（setup 写一套凭据、login 读另一套）无人看守，首次部署锁死。
  it('/setup 写入的凭据可端到端登录（setup → login 链路贯通）', async () => {
    // 从空 meta 起：模拟首次部署，向导尚未跑过。
    await clearMeta(env.DB)
    await exec(env.DB, 'DELETE FROM sessions')

    // 未完成时 GET /login 应跳 /setup（管理员尚不存在）。
    const anonLogin = await SELF.fetch('https://cf-hub.test/login', { redirect: 'manual' })
    expect(anonLogin.status).toBe(302)
    expect(anonLogin.headers.get('location')).toBe('/setup')

    // 走真实 /setup 写入凭据（不是 seedSetup 直插）。
    const setupRes = await SELF.fetch('https://cf-hub.test/setup', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://cf-hub.test',
      },
      body: new URLSearchParams({
        username: USERNAME,
        password: PASSWORD,
        password_confirm: PASSWORD,
      }).toString(),
    })
    expect(setupRes.status).toBe(302)
    expect(setupRes.headers.get('location')).toBe('/login')

    // 用 /setup 刚写入的凭据登录：必须成功（302 + Cookie），证明两侧读同一份 meta。
    const loginRes = await login(new URLSearchParams({ username: USERNAME, password: PASSWORD }))
    expect(loginRes.status).toBe(302)
    expect(loginRes.headers.get('set-cookie')).toContain('__Host-')
  })

  it('登录后跟随真实跳转落到跨账号仪表盘（不是 404、不是 stub）', async () => {
    const res = await loginAndGetCookie()
    // 登录成功 302 到 `/`；`/该` 必须收口到仪表盘，否则用户撞 404。
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/')

    const root = await get('/')
    expect(root.status).toBe(302)
    expect(root.headers.get('location')).toBe('/dashboard')

    const dash = await get('/dashboard')
    expect(dash.status).toBe(200)
    const body = await dash.text()
    // 跨账号视图：两个模块的数据同在一页（spec §1/§2），不是 `<h1>dashboard</h1>` 那种 stub。
    expect(body).toContain('<table')
    expect(body).not.toContain('<h1>dashboard</h1>')
    for (const needle of FORBIDDEN_IN_BODY) {
      expect(body.includes(needle), `dashboard body 不得包含 ${needle}`).toBe(false)
    }
    // 落地页只读 D1，一次 CF 都不打（spec §10）。
    expect(fetchMock).toHaveBeenCalledTimes(0)
  })

  it('带会话访问两个模块页面 → 200 且一次 CF 都不打（页面只读 D1）', async () => {
    await loginAndGetCookie()

    for (const path of ['/zones', '/worker-domains']) {
      const page = await get(path)
      expect(page.status, path).toBe(200)
      const body = await page.text()
      expect(body, path).toContain('<table')
      for (const needle of FORBIDDEN_IN_BODY) {
        expect(body.includes(needle), `${path} body 不得包含 ${needle}`).toBe(false)
      }
    }
    // 页面永不实时打 CF API（spec §10）。
    expect(fetchMock).toHaveBeenCalledTimes(0)
  })

  it('手动同步 → 立即"已排队"，后台跑完 sync_runs 落 ok 终态、锁释放、状态可见', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    await loginAndGetCookie()

    // 从页面里读同步表单的 action（真实用户路径），而不是硬编码路径。
    // 两个模块的区块同在一页：第一个 `/sync` 表单是 Zone，最后一个是本模块。
    const zonePage = await (await get('/zones')).text()
    const domainPage = await (await get('/worker-domains')).text()

    // 先点 Zone 同步并等它落终态：全局锁是**全局**的，两个任务串行，故不并发点。
    const zoneRun = await runOneSync(syncAction(zonePage), 'syncZones')
    expect(zoneRun.status).toBe('ok')
    expect(zoneRun.started_at).not.toBeNull()
    expect(zoneRun.finished_at).not.toBeNull()
    expect(await lockRows()).toHaveLength(0)

    // 再点自定义域同步。
    const domainRun = await runOneSync(lastSyncAction(domainPage), 'syncWorkerDomains')
    expect(domainRun.status).toBe('ok')
    expect(await lockRows()).toHaveLength(0)

    // `sync_runs` 状态对页面可见：两个任务各一行、都是 ok（不是 running/partial）。
    const all = await runRows()
    expect(all.map((r) => r.task).sort()).toEqual(['syncWorkerDomains', 'syncZones'])
    expect(all.every((r) => r.status === 'ok')).toBe(true)
  }, 20_000)

  it('同步把 CF 返回的数据落进 D1，且 CF 路径用 cf_account_id（不是行 id）', async () => {
    // 同步的**数据面**：CF 返回什么，D1 就存什么，页面就读到什么。
    // 同时盯住 Task 15 的缺陷：路径里的账号段必须是 cf_account_id。
    nextCfResponse = () =>
      jsonResponse({
        success: true,
        result: [
          {
            id: 'zone_smoke',
            name: 'smoke.example.com',
            status: 'active',
            name_servers: ['ns1.smoke.net', 'ns2.smoke.net'],
          },
        ],
      })
    await loginAndGetCookie()

    const zoneRun = await runOneSync(syncAction(await (await get('/zones')).text()), 'syncZones')
    expect(zoneRun.status).toBe('ok')

    // 路径用的是 cf_account_id；行 id 一次都没出现在 CF 路径里。
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const url = new URL(String(fetchMock.mock.calls[0]![0]))
    expect(url.pathname).toBe(`${new URL(CF_API_BASE).pathname}/zones`)
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain(ROW_ID)

    // 数据落库：zones.account_id 是行 id（外键），名称/NS 来自 CF。
    const zones = await query<{ account_id: string; zone_id: string; name: string; assigned_ns: string | null }>(
      env.DB,
      'SELECT account_id, zone_id, name, assigned_ns FROM zones',
    )
    expect(zones).toHaveLength(1)
    expect(zones[0]!.account_id).toBe(ROW_ID)
    expect(zones[0]!.name).toBe('smoke.example.com')
    expect(zones[0]!.assigned_ns).toBe('ns1.smoke.net,ns2.smoke.net')

    // 页面读 D1 就能看到它（页面永不实时打 CF）。
    const page = await (await get('/zones')).text()
    expect(page).toContain('smoke.example.com')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  }, 20_000)

  it('登录后落地页 /dashboard 是跨账号视图（两个模块的数据同在一页，不是占位 stub）', async () => {
    // I1 回归：`/dashboard` 曾是硬编码 stub（`<h1>dashboard</h1>` + 一个链接），
    // 登录后落在一个没有产品数据的页面。这里断言它真的渲染两个模块的数据。
    nextCfResponse = () =>
      jsonResponse({
        success: true,
        result: [
          {
            id: 'zone_dash',
            name: 'dash-zone.example.com',
            status: 'active',
            name_servers: ['ns1.dash.net'],
          },
        ],
      })
    await loginAndGetCookie()

    // 先同步一次，让 D1 里有 zone 数据（页面只读 D1）。
    const zoneRun = await runOneSync(syncAction(await (await get('/zones')).text()), 'syncZones')
    expect(zoneRun.status).toBe('ok')
    fetchMock.mockClear()

    const res = await get('/dashboard')
    expect(res.status).toBe(200)
    const body = await res.text()

    // Zone 区块的数据来自 D1。
    expect(body).toContain('dash-zone.example.com')
    // Workers 自定义域区块也在同一页（两个模块的区块标题都在）。
    expect(body).toContain('Workers 自定义域（跨账号）')
    expect(body).toContain('新建自定义域')
    // 不再是 stub。
    expect(body).not.toContain('<h1>dashboard</h1>')
    // 页面永不实时打 CF（spec §10）。
    expect(fetchMock).toHaveBeenCalledTimes(0)
    // 敏感值一个都不回显（A1）。
    for (const needle of FORBIDDEN_IN_BODY) {
      expect(body.includes(needle), `/dashboard body 不得包含 ${needle}`).toBe(false)
    }
  }, 20_000)

  it('建 Zone 写库按行 id（外键），不拿 cf_account_id 当 account_id', async () => {
    nextCfResponse = () =>
      jsonResponse({ success: true, result: { id: 'zone_new', name: 'new.example.com', status: 'pending', name_servers: [] } })
    await loginAndGetCookie()

    const page = await get('/zones')
    const html = await page.text()
    const formHtml = /<form method="post" action="\/zones">([\s\S]*?)<\/form>/.exec(html)?.[1] ?? ''
    const token = /name="confirm_token" value="([^"]+)"/.exec(formHtml)?.[1] ?? ''
    const confirmCookie = /cfhub-confirm=([^;]+)/.exec(page.headers.get('set-cookie') ?? '')?.[1] ?? ''
    expect(token).not.toBe('')
    expect(confirmCookie).not.toBe('')

    const res = await SELF.fetch('https://cf-hub.test/zones', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://cf-hub.test',
        cookie: `${sessionCookie}; cfhub-confirm=${confirmCookie}`,
      },
      body: new URLSearchParams({
        name: 'new.example.com',
        account: ROW_ID,
        confirm_token: token,
      }).toString(),
    })
    expect(await res.text()).toContain('已创建')

    // zones.account_id 必须是行 id（外键指向 accounts.id）；写错成 cf_account_id
    // 会撞外键约束（真 D1 会报 SQLITE_CONSTRAINT），这条断言直接盯住它。
    const zones = await query<{ account_id: string; zone_id: string }>(
      env.DB,
      'SELECT account_id, zone_id FROM zones',
    )
    expect(zones).toHaveLength(1)
    expect(zones[0]!.account_id).toBe(ROW_ID)
    expect(zones[0]!.zone_id).toBe('zone_new')
    // 建 Zone 的 CF 路径是 `/zones`，不含账号段，也不含行 id。
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`${CF_API_BASE}/zones`)
  })

  it('自定义域同步：CF 路径用 cf_account_id，数据落库按行 id（Task 15 缺陷回归）', async () => {
    // Workers 自定义域的 CF 路径里有账号段 `/accounts/<id>/workers/domains`——
    // 这是 Task 15 缺陷唯一能直接看见的地方（Zone 的路径里没有账号段）。
    nextCfResponse = () =>
      jsonResponse({
        success: true,
        result: [
          {
            id: 'wd_smoke',
            name: 'wd.smoke.example.com',
            zone_name: 'smoke.example.com',
            status: 'active',
            worker_name: 'smoke-worker',
          },
        ],
      })
    await loginAndGetCookie()

    const domainRun = await runOneSync(
      lastSyncAction(await (await get('/worker-domains')).text()),
      'syncWorkerDomains',
    )
    expect(domainRun.status).toBe('ok')

    // 路径里是 cf_account_id，不是 D1 行 id。
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const url = new URL(String(fetchMock.mock.calls[0]![0]))
    expect(url.pathname).toBe(
      `${new URL(CF_API_BASE).pathname}/accounts/${CF_ACCOUNT_ID}/workers/domains`,
    )
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain(ROW_ID)

    // 数据落库：worker_domains.account_id 是行 id（外键指向 accounts.id）。
    const rows = await query<{ account_id: string; domain: string; worker_name: string }>(
      env.DB,
      'SELECT account_id, domain, worker_name FROM worker_domains',
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]!.account_id).toBe(ROW_ID)
    expect(rows[0]!.domain).toBe('wd.smoke.example.com')
    expect(rows[0]!.worker_name).toBe('smoke-worker')

    // 页面读 D1 就能看到它。
    expect(await (await get('/worker-domains')).text()).toContain('wd.smoke.example.com')
  }, 20_000)

  it('后台同步失败 → sync_runs 落 failed（状态可见，不是静默）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('cf unreachable')
      }),
    )
    await loginAndGetCookie()

    const res = await post('/zones/sync')
    expect(await res.text()).toContain('已排队')

    const row = await waitFor(async () => {
      const rows = await runRows()
      return rows.find((r) => r.status === 'failed') ?? null
    })
    expect(row.task).toBe('syncZones')
    expect(await lockRows()).toHaveLength(0)
  })

  it('缺口令时 /setup 返回 503（fail-closed 先于路由）', async () => {
    const saved = (env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE
    delete (env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE
    try {
      const res = await SELF.fetch('https://cf-hub.test/setup')
      expect(res.status).toBe(503)
      const body = await res.text()
      expect(body).toContain('配置错误')
      expect(body).toContain('<!doctype html>')
    } finally {
      ;(env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE = saved
    }
  })
})
