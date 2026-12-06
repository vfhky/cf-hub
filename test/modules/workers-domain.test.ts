/**
 * Workers 自定义域模块：manifest + 路由 + 同步（spec §2、§4 C2、§7.5、§8、§9、§10；plan Task 13）。
 *
 * 测试跑在真实 workerd 里，经 `cloudflare:test` 的 `SELF` 打到 Worker 入口。
 * `env` 与 Worker 同 isolate，故测试侧 `env.DB` 预置的账号/zone/worker_domains 行
 * 与服务端读到的是同一个库；CF 出口用 `vi.stubGlobal('fetch', ...)` 替身，完全离线、
 * 且调用次数可断言（A3：二次确认没过时一次都不能打）。
 *
 * 本文件在 `default` project 下跑（无 secret），故 `beforeEach` 自己把 4 个**确定
 * 性假 secret** 注入 `env` 以通过 fail-closed 启动校验（与 zone.test.ts 同法）。
 *
 * 核心不变量：
 * - `GET /worker-domains` 无账号时只显示选择入口；明确账号后读取官方完整列表。
 * - 写操作（增/删）走 `MutationService`：缺二次确认 token → 拒绝、CF 调用 0 次、D1 无变更；
 *   成功 → 只提交写入证据与审计，历史资源和权限探测不改写。
 * - **C2 同账号绑定**：必要官方GET证明Zone归属，归属不符不发PUT。
 * - 受保护路由必须挂上鉴权：无会话访问 `/worker-domains` → 302 `/login`（不是 404/200）。
 * - 历史同步算法独立测试：403/9109记读失败，读成功不能覆盖写权限失败证据。
 * - 模板默认转义：域名里的 `<script>` 在 HTML 里被转义。
 * - 任何响应体都不含 Token 明文/密文/nonce/secret（A1）。
 */
import { LEGACY_SYNC_MODULES, legacySyncDeps } from '../helpers/legacy-sync'
import { describe, it, expect, beforeEach, afterEach, vi, inject } from 'vitest'
import { SELF, env, applyD1Migrations } from 'cloudflare:test'
import { exec, query } from '../../src/db/client'
import { encryptToken } from '../../src/crypto/token'
import { getEncKey, getSessionSecret } from '../../src/services/secrets'
import { seedSetup, clearMeta } from '../helpers/seed'
import { issueSession } from '../../src/auth/session'
import { Budget } from '../../src/services/budget'
import { runSync } from '../../src/sync/runner'
import { workersDomainManifest, WORKER_DOMAIN_SYNC_TASK_ID } from '../../src/modules/workers-domain/manifest'
import { createWorkerDomainSync } from '../../src/modules/workers-domain/sync'
import { createModuleSyncDeps } from '../../src/services/module-deps'
import { getCacheVersion } from '../../src/services/cache-identity'
import { MODULE_REGISTRY, getModule } from '../../src/modules/registry'
import { CfError } from '../../src/integrations/cf/errors'
import { CF_API_BASE } from '../../src/integrations/cf/client'
import type { TestMigration } from '../global-setup'

const migrations = inject('migrations')

/** 最小 ExecutionContext（runScheduled 只用 waitUntil）。 */
function fakeCtx(): ExecutionContext {
  return { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
}

/** 假配置：口令是测试占位值（非真实密钥）；管理员凭据/会话密钥/盐由 seedSetup 播种进 meta。 */
const TOKEN_PASSPHRASE = 'test-passphrase-for-cf-hub-vitest-suite'
const USERNAME = 'admin'
const PASSWORD = 'correct horse battery staple'

/** Token 明文替身（非真实凭据）；断言它绝不出现在任何响应体里。 */
const PLAINTEXT = 'cf-token-plaintext-canary-0123456789'

/** 两个账号的行 id（AAD 绑定它）。 */
const ROW_A = 'acct-row-a'
const ROW_B = 'acct-row-b'
/**
 * 两个账号的 `cf_account_id`（CF API 路径段用它）。
 *
 * **刻意与行 id 不同**：若路径错用行 id，断言会失败；两者相同的话这条回归测试
 * 就是恒真的（Task 15）。
 */
const CF_ACCT_A = 'cf-acct-one'
const CF_ACCT_B = 'cf-acct-two'
/** `zones.account_id` / `worker_domains.account_id` 存的是 D1 行 id。 */
const ACCT_A = ROW_A
const ACCT_B = ROW_B

/** 每个账号行的密文/nonce（运行时现算，库里无明文）。 */
let cipherA: string
let nonceA: string
let cipherB: string
let nonceB: string

/** 已登录会话的 Cookie（`name=value` 段）。 */
let cookie: string

/** 建自定义域表单的二次确认：表单 token 与 `cfhub-confirm` Cookie 里的期望值一致（双提交）。 */
let createForm: { token: string; cookie: string }

/** 预置 wd_a 的 synced_at（断言"缺权限不改 worker_domains"用）。 */
let syncedAtA: string

interface WorkerDomainRow {
  account_id: string
  domain: string
  worker_name: string
  zone: string | null
  status: string
  synced_at: string | null
}

interface AccountRow {
  id: string
  name: string
  scopes: string | null
  scopes_probed_at: string | null
}

interface AuditRow {
  ts: string
  jti: string | null
  account: string | null
  action: string
  target: string | null
  result: string
  request_id: string | null
}

async function domainRows(): Promise<WorkerDomainRow[]> {
  return query<WorkerDomainRow>(
    env.DB,
    'SELECT account_id, domain, worker_name, zone, status, synced_at FROM worker_domains',
  )
}

async function accountRow(id: string): Promise<AccountRow | undefined> {
  const rows = await query<AccountRow>(
    env.DB,
    'SELECT id, name, scopes, scopes_probed_at FROM accounts WHERE id = ?',
    id,
  )
  return rows[0]
}

async function auditRows(): Promise<AuditRow[]> {
  return query<AuditRow>(
    env.DB,
    'SELECT ts, jti, account, action, target, result, request_id FROM audit',
  )
}

/** 全局锁行（`lock:global`）列表：非空 = 锁被持有。 */
async function lockRows(): Promise<{ id: string }[]> {
  return query<{ id: string }>(env.DB, "SELECT name AS id FROM sync_locks WHERE name = 'lock:global'")
}

/**
 * 轮询等待条件成立。
 *
 * 手动同步走 `ctx.waitUntil()`，响应先返回、任务在后台跑，故断言终态必须等。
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
    if (Date.now() > deadline) throw new Error('waitFor 超时：后台同步未在预期时间内到达终态')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** 绝不能出现在任何响应体里的敏感值（A1）。密文/nonce 在 beforeEach 里补上。 */
const FORBIDDEN_IN_BODY: string[] = [PLAINTEXT, PASSWORD, TOKEN_PASSPHRASE]

beforeEach(async () => {
  vi.restoreAllMocks()
  fetchMock.mockClear()
  nextCfResponse = () => jsonResponse({ success: true, result: [] })
  nextLiveDomains = undefined
  vi.stubGlobal('fetch', fetchMock)

  await applyD1Migrations(env.DB, migrations)
  await exec(env.DB, 'DELETE FROM worker_domains')
  await exec(env.DB, 'DELETE FROM zones')
  await exec(env.DB, 'DELETE FROM accounts')
  await exec(env.DB, 'DELETE FROM audit')
  await exec(env.DB, 'DELETE FROM sessions')
  await exec(env.DB, 'DELETE FROM sync_locks')
  await exec(env.DB, 'DELETE FROM sync_runs')
  // default project 无 secret 绑定：注入口令以越过 fail-closed，并播种五行 meta。
  ;(env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE = TOKEN_PASSPHRASE
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: USERNAME, password: PASSWORD, passphrase: TOKEN_PASSPHRASE })

  const key = await getEncKey(env.DB, TOKEN_PASSPHRASE)
  const a = await encryptToken(key, ROW_A, PLAINTEXT)
  const b = await encryptToken(key, ROW_B, PLAINTEXT)
  cipherA = a.cipher
  nonceA = a.nonce
  cipherB = b.cipher
  nonceB = b.nonce
  // 密文/nonce 也是敏感值（A1）：补进禁用清单。
  FORBIDDEN_IN_BODY.push(cipherA, cipherB, nonceA, nonceB)

  for (const [id, name, cipher, nonce] of [
    [ROW_A, 'acct-one', cipherA, nonceA],
    [ROW_B, 'acct-two', cipherB, nonceB],
  ] as const) {
    await exec(
      env.DB,
      `INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce, scopes, scopes_probed_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
      id,
      name,
      // 行 id 是 `acct-row-a`，cf_account_id 是 `cf-acct-one`：两者必须不同，
      // 否则"CF 路径用错 id"的回归测试恒真（Task 15）。
      id === ROW_A ? CF_ACCT_A : CF_ACCT_B,
      cipher,
      nonce,
    )
  }

  // 两个账号各一个 zone：C2 同账号绑定的判定依据（zone 归属账号）。
  await exec(
    env.DB,
    `INSERT INTO zones (account_id, zone_id, name, status, custom_domain_count)
     VALUES (?, ?, ?, ?, ?)`,
    ACCT_A,
    'zone_a',
    'a.example.com',
    'active',
    0,
  )
  await exec(
    env.DB,
    `INSERT INTO zones (account_id, zone_id, name, status, custom_domain_count)
     VALUES (?, ?, ?, ?, ?)`,
    ACCT_B,
    'zone_b',
    'b.example.com',
    'active',
    0,
  )

  // 预置两个账号各一个自定义域（跨账号列表的数据源，只读 D1）。
  await exec(
    env.DB,
    `INSERT INTO worker_domains (account_id, domain, worker_name, zone, status, synced_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    ACCT_A,
    'wd-a.example.com',
    'worker-a',
    'a.example.com',
    'active',
    new Date().toISOString(),
  )
  await exec(
    env.DB,
    `INSERT INTO worker_domains (account_id, domain, worker_name, zone, status, synced_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    ACCT_B,
    'wd-b.example.com',
    'worker-b',
    'b.example.com',
    'active',
    new Date().toISOString(),
  )

  syncedAtA = '2000-01-01T00:00:00.000Z'
  await exec(
    env.DB,
    'UPDATE worker_domains SET synced_at = ? WHERE domain = ?',
    syncedAtA,
    'wd-a.example.com',
  )

  const { cookie: signed } = await issueSession(env.DB, 'admin', await getSessionSecret(env.DB))
  cookie = signed.split(';')[0]
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** 带会话（或匿名）请求 Worker。 */
function get(path: string, opts: { auth?: boolean } = {}): Promise<Response> {
  const headers: Record<string, string> = {}
  if (opts.auth === true) headers.cookie = cookie
  return SELF.fetch(`https://cf-hub.test${path}`, { headers, redirect: 'manual' })
}

/** 带会话 + 表单 Cookie 的 POST（模拟浏览器带回 Set-Cookie）。 */
function postWithFormCookie(path: string, body: URLSearchParams): Promise<Response> {
  return SELF.fetch(`https://cf-hub.test${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      // 同源（spec §7.5）：变更请求必须带 Origin，缺失即 403。
      origin: 'https://cf-hub.test',
      cookie: `${cookie}; ${createForm.cookie}`,
    },
    body: body.toString(),
    redirect: 'manual',
  })
}

function post(path: string, body: URLSearchParams, auth = true): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    // 同源（spec §7.5）：变更请求必须带 Origin，缺失即 403。
    origin: 'https://cf-hub.test',
  }
  if (auth) headers.cookie = cookie
  return SELF.fetch(`https://cf-hub.test${path}`, {
    method: 'POST',
    headers,
    body: body.toString(),
    redirect: 'manual',
  })
}

describe('workers-domain manifest：声明与注册（spec §8、C5）', () => {
  it('声明 requiresScopes Workers Scripts:Write 与全部路由/同步/审计事件', () => {
    expect(workersDomainManifest.id).toBe('workers-domain')
    expect(workersDomainManifest.requiresScopes).toContain('Workers Scripts:Write')
    expect(workersDomainManifest.routes.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /',
      'GET /new',
      'POST /',
      'POST /:id/delete',
      'POST /sync',
    ])
    expect(MODULE_REGISTRY.find(m => m.manifest.id === 'workers-domain')?.createSync).toBeUndefined()
    expect(workersDomainManifest.auditEvents).toContain('worker_domain.create')
  })

  it('已注册进编译期注册表（getModule 查得到）', () => {
    expect(MODULE_REGISTRY.map((m) => m.manifest.id)).toContain('workers-domain')
    expect(getModule('workers-domain').requiresScopes).toContain('Workers Scripts:Write')
  })
})

describe('GET /worker-domains：显式账号实时读取', () => {
  it('无账号只显示选择入口，不返回旧跨账号资源，不调用CF', async () => {
    const res = await get('/worker-domains', { auth: true })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('请先选择账号')
    expect(body).not.toContain('wd-a.example.com')
    expect(body).not.toContain('wd-b.example.com')
    expect(fetchMock).toHaveBeenCalledTimes(0)
  })

  it('模板默认转义：域名按不可信输入处理（spec §7.5）', async () => {
    await exec(
      env.DB,
      `INSERT INTO worker_domains (account_id, domain, worker_name, zone, status)
       VALUES (?, ?, ?, ?, ?)`,
      ACCT_A,
      '<script>alert(1)</script>',
      'worker-x',
      'a.example.com',
      'active',
    )
    nextLiveDomains = [{ id: 'untrusted', hostname: '<script>alert(1)</script>', service: 'worker-x', enabled: true }]
    const body = await (await get(`/worker-domains?account=${ACCT_A}`, { auth: true })).text()
    expect(body).not.toContain('<script>alert(1)</script>')
    expect(body).toContain('&lt;script&gt;')
  })

  it('未登录 → 302 /login（受保护路由必须挂上鉴权）', async () => {
    const res = await get('/worker-domains')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
  })
})

describe('POST /worker-domains：增自定义域走 MutationService（spec §9、A3）', () => {
  it('缺二次确认 token → 拒绝，CF 调用 0 次、D1 无变更', async () => {
    const res = await post(
      '/worker-domains',
      new URLSearchParams({ domain: 'new.example.com', worker_name: 'w', zone: 'zone_a', account: ACCT_A }),
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('需要二次确认')
    expect(fetchMock).toHaveBeenCalledTimes(0)
    expect(await domainRows()).toHaveLength(2)
    expect(await auditRows()).toHaveLength(0)
  })

  it('成功 → 保留 worker_domains，写入证据与审计同事务', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'd1', hostname: 'new.example.com', service: 'worker-new', zone_id: 'zone_a', zone_name: 'a.example.com', enabled: true } })
    createForm = await confirmToken()

    const res = await postWithFormCookie(
      '/worker-domains',
      new URLSearchParams({
        domain: 'new.example.com',
        worker_name: 'worker-new',
        zone: 'zone_a',
        account: ACCT_A,
        confirm_token: createForm.token,
      }),
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(`/worker-domains?account=${ACCT_A}`)
    nextLiveDomains = [{ id: 'd1', hostname: 'new.example.com', service: 'worker-new', enabled: true }]
    const body = await (await get(res.headers.get('location')!, { auth: true })).text()
    expect(body).toContain('new.example.com')

    const rows = await domainRows()
    expect(rows).toHaveLength(2)
    expect(rows.find((r) => r.domain === 'new.example.com')).toBeUndefined()

    const audit = await auditRows()
    expect(audit.map((a) => a.action)).toContain('worker_domain.create')
    expect(audit.find((a) => a.action === 'worker_domain.create')?.result).toBe('ok')
  })

  it('审计行的 jti 是真实会话的 jti（spec §7.6 审计字段，不是 null）', async () => {
    // I2 回归（本模块侧）：原先 `mutationReq` 把 `jti` 硬编码成 null。
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'd1', hostname: 'jti.example.com', service: 'worker-jti', zone_id: 'zone_a', zone_name: 'a.example.com', enabled: true } })
    createForm = await confirmToken()
    await postWithFormCookie(
      '/worker-domains',
      new URLSearchParams({
        domain: 'jti.example.com',
        worker_name: 'worker-jti',
        zone: 'zone_a',
        account: ACCT_A,
        confirm_token: createForm.token,
      }),
    )

    const sessions = await query<{ jti: string }>(env.DB, 'SELECT jti FROM sessions')
    const created = (await auditRows()).find((r) => r.action === 'worker_domain.create')
    expect(created).toBeDefined()
    expect(created!.jti).toBe(sessions[0]!.jti)
    expect(created!.jti).not.toBeNull()
  })

  it('C2 同账号绑定：跨账号官方Zone被拒，只GET、不PUT', async () => {
    createForm = await confirmToken()
    // zone_b 属于账号 B，worker 在账号 A → 跨账号绑定，平台不允许，必须拒绝。
    const res = await postWithFormCookie(
      '/worker-domains',
      new URLSearchParams({
        domain: 'cross.example.com',
        worker_name: 'worker-cross',
        zone: 'zone_b',
        account: ACCT_A,
        confirm_token: createForm.token,
      }),
    )
    const body = await res.text()
    expect(res.status).toBe(200)
    expect(body).toContain('归属校验失败')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await domainRows()).toHaveLength(2)
  })

  it('CF 报403/9109仅记本次写入失败，不修改账号探测或旧资源', async () => {
    nextCfResponse = () => jsonResponse({ success: false, errors: [{ code: 9109 }] }, 403)
    createForm = await confirmToken()

    const res = await postWithFormCookie(
      '/worker-domains',
      new URLSearchParams({
        domain: 'new.example.com',
        worker_name: 'worker-new',
        zone: 'zone_a',
        account: ACCT_A,
        confirm_token: createForm.token,
      }),
    )
    const body = await res.text()
    expect(body).toContain('Workers Scripts:Write')
    expect(await domainRows()).toHaveLength(2)
    const acct = await accountRow(ACCT_A)
    expect(acct?.scopes).toBeNull()
    expect((await query(env.DB, "SELECT result, kind FROM operation_state WHERE operation='write'"))[0]).toEqual({ result: 'failed', kind: 'missing_scope' })
    expect(acct?.scopes_probed_at).toBeNull()
  })

  it('增自定义域成功只记写证据，不清除旧探测标记或增加缓存版本', async () => {
    await exec(
      env.DB,
      'UPDATE accounts SET scopes = ?, scopes_probed_at = ? WHERE id = ?',
      'missing:Workers Scripts:Write',
      new Date().toISOString(),
      ACCT_A,
    )
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'd1', hostname: 'new.example.com', service: 'worker-new', zone_id: 'zone_a', zone_name: 'a.example.com', enabled: true } })
    createForm = await confirmToken()
    await postWithFormCookie(
      '/worker-domains',
      new URLSearchParams({
        domain: 'new.example.com',
        worker_name: 'worker-new',
        zone: 'zone_a',
        account: ACCT_A,
        confirm_token: createForm.token,
      }),
    )
    const acct = await accountRow(ACCT_A)
    expect(acct?.scopes).toBe('missing:Workers Scripts:Write')
    expect(await getCacheVersion(env.DB, { target: 'workers-domain', accountId: ACCT_A })).toBe(0)
    expect((await query(env.DB, "SELECT result FROM operation_state WHERE operation='write'"))[0]).toEqual({ result: 'ok' })
    expect(acct?.scopes_probed_at).not.toBeNull()
  })

  it('响应体不含 Token 明文/密文/nonce/secret（A1）', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'd1', hostname: 'new.example.com', service: 'worker-new', zone_id: 'zone_a', zone_name: 'a.example.com', enabled: true } })
    createForm = await confirmToken()
    const res = await postWithFormCookie(
      '/worker-domains',
      new URLSearchParams({
        domain: 'new.example.com',
        worker_name: 'worker-new',
        zone: 'zone_a',
        account: ACCT_A,
        confirm_token: createForm.token,
      }),
    )
    const body = await res.text()
    for (const needle of FORBIDDEN_IN_BODY) {
      expect(body.includes(needle), `响应体不得包含 ${needle}`).toBe(false)
    }
  })

  it('表单 token 与 Cookie 期望值不一致（跨站伪造）→ 拒绝，CF 调用 0 次', async () => {
    createForm = await confirmToken()
    const res = await postWithFormCookie(
      '/worker-domains',
      new URLSearchParams({
        domain: 'new.example.com',
        worker_name: 'worker-new',
        zone: 'zone_a',
        account: ACCT_A,
        confirm_token: 'forged',
      }),
    )
    expect(await res.text()).toContain('需要二次确认')
    expect(fetchMock).toHaveBeenCalledTimes(0)
    expect(await domainRows()).toHaveLength(2)
  })

  it('增自定义域的 CF 路径用 cf_account_id，不用 D1 行 id（Task 15 缺陷回归）', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'd1', hostname: 'new.example.com', service: 'worker-new', zone_id: 'zone_a', zone_name: 'a.example.com', enabled: true } })
    createForm = await confirmToken()
    await postWithFormCookie(
      '/worker-domains',
      new URLSearchParams({
        domain: 'new.example.com',
        worker_name: 'worker-new',
        zone: 'zone_a',
        account: ACCT_A,
        confirm_token: createForm.token,
      }),
    )

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const url = new URL(String(fetchMock.mock.calls[1]![0]))
    expect(url.origin).toBe(new URL(CF_API_BASE).origin)
    expect(url.pathname).toBe(`${new URL(CF_API_BASE).pathname}/accounts/${CF_ACCT_A}/workers/domains`)
    expect(String(fetchMock.mock.calls[1]![0])).not.toContain(ROW_A)
    const init = fetchMock.mock.calls[1]![1]!
    expect(JSON.parse(String(init.body))).toEqual({
      hostname: 'new.example.com', service: 'worker-new', zone_id: 'zone_a',
    })
  })
})

describe('POST /worker-domains/:id/delete：删自定义域（spec §9）', () => {
  it('删除缺二次确认 → 拒绝，CF 调用 0 次、行仍在', async () => {
    const res = await post('/worker-domains/wd-a.example.com/delete', new URLSearchParams())
    expect(await res.text()).toContain('需要二次确认')
    expect(fetchMock).toHaveBeenCalledTimes(0)
    expect(await domainRows()).toHaveLength(2)
  })

  it('删除成功（提交行表单里渲染的token）→ CF DELETE，历史行保留并记审计', async () => {
    await exec(env.DB, 'UPDATE worker_domains SET domain_id = ? WHERE account_id = ? AND domain = ?', 'cf-domain-a', ACCT_A, 'wd-a.example.com')
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'cf-domain-a' } })
    createForm = await rowConfirm('wd-a.example.com')
    const res = await postWithFormCookie(
      '/worker-domains/wd-a.example.com/delete',
      new URLSearchParams({ account: ACCT_A, domain_id: 'cf-domain-a', confirm_token: createForm.token }),
    )
    expect(res.status).toBe(302)
    expect((await domainRows()).map((r) => r.domain)).toContain('wd-a.example.com')
    expect((await auditRows()).map((a) => a.action)).toContain('worker_domain.delete')
  })

  it('删自定义域的 CF 路径用 cf_account_id（域行只存 D1 行 id，Task 15 回归）', async () => {
    await exec(env.DB, 'UPDATE worker_domains SET domain_id = ? WHERE account_id = ? AND domain = ?', 'cf-domain-a', ACCT_A, 'wd-a.example.com')
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'cf-domain-a' } })
    createForm = await rowConfirm('wd-a.example.com')
    await postWithFormCookie(
      '/worker-domains/wd-a.example.com/delete',
      new URLSearchParams({ account: ACCT_A, domain_id: 'cf-domain-a', confirm_token: createForm.token }),
    )
    const url = new URL(String(fetchMock.mock.calls[1]![0]))
    expect(url.pathname).toBe(
      `${new URL(CF_API_BASE).pathname}/accounts/${CF_ACCT_A}/workers/domains/cf-domain-a`,
    )
    expect(String(fetchMock.mock.calls[1]![0])).not.toContain(ROW_A)
  })

  it('未登录写操作 → 302 /login，CF 调用 0 次', async () => {
    const res = await post('/worker-domains/wd-a.example.com/delete', new URLSearchParams({ confirm_token: 'x' }), false)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
    expect(fetchMock).toHaveBeenCalledTimes(0)
  })
})

describe('Domain 资源身份边界', () => {
  it('重复 hostname 只定位明确账号的官方Domain ID，不改历史行', async () => {
    await exec(env.DB, 'UPDATE worker_domains SET domain_id = ? WHERE account_id = ? AND domain = ?', 'cf-domain-a', ACCT_A, 'wd-a.example.com')
    await exec(env.DB, 'INSERT INTO worker_domains (account_id, domain, domain_id, worker_name, status) VALUES (?, ?, ?, ?, ?)', ACCT_B, 'wd-a.example.com', 'cf-domain-b', 'worker-b', 'enabled')
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'cf-domain-b' } })
    nextLiveDomains = [{ id: 'cf-domain-b', hostname: 'wd-a.example.com', service: 'worker-b', enabled: true }]
    createForm = await rowConfirm('wd-a.example.com', ACCT_B)
    await postWithFormCookie('/worker-domains/wd-a.example.com/delete', new URLSearchParams({ account: ACCT_B, domain_id: 'cf-domain-b', confirm_token: createForm.token }))
    const rows = (await domainRows()).filter(row => row.domain === 'wd-a.example.com')
    expect(rows).toHaveLength(2)
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(`${CF_API_BASE}/accounts/${CF_ACCT_B}/workers/domains/cf-domain-b`)
    expect((await auditRows()).find(row => row.result === 'ok')?.account).toBe(ACCT_B)
  })
  it('表单缺 domain_id 拒删，不能用旧行或hostname顶替', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'cf-domain-a' } })
    createForm = await rowConfirm('wd-a.example.com')
    const res = await postWithFormCookie('/worker-domains/wd-a.example.com/delete', new URLSearchParams({ account: ACCT_A, confirm_token: createForm.token }))
    expect(await res.text()).toContain('目标无效')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await domainRows()).toHaveLength(2)
  })
  it('行表单实际携带账号及官方Domain ID', async () => {
    const res = await get(`/worker-domains?account=${ACCT_A}`, { auth: true })
    const html = await res.text()
    const row = /<tr>[\s\S]*?wd-a\.example\.com[\s\S]*?<\/tr>/.exec(html)?.[0] ?? ''
    expect(row).toContain(`name="account" value="${ACCT_A}"`)
  })
  it('创建缺 CF ID 不写资源或成功审计', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: { hostname: 'new.example.com', service: 'worker-new' } })
    createForm = await confirmToken()
    await postWithFormCookie('/worker-domains', new URLSearchParams({
      domain: 'new.example.com', worker_name: 'worker-new', zone: 'zone_a', account: ACCT_A, confirm_token: createForm.token,
    }))
    expect(await domainRows()).toHaveLength(2)
    expect((await auditRows()).filter(row => row.result === 'ok')).toHaveLength(0)
  })
})

async function syncTask() {
  return createWorkerDomainSync(createModuleSyncDeps(env.DB, await getEncKey(env.DB, TOKEN_PASSPHRASE)))
}

async function syncAccount(id: string) {
  return runSync(env.DB, fakeCtx(), { task: { ...await syncTask(), createCursor: async () => ({ version: 1, accounts: [id], accountIndex: 0, page: 1 }) }, budget: new Budget(50) })
}

describe('syncWorkerDomains：同步任务（spec §8、§10）', () => {
  it('HTTP 200 业务权限失败也记读失败并向 runner 抛出', async () => {
    nextCfResponse = () => jsonResponse({ success: false, errors: [{ code: 9109 }] })
    expect((await syncAccount(ACCT_A)).status).toBe('failed')
    expect((await accountRow(ACCT_A))?.scopes).toContain('missing:Workers Metadata:Read')
  })
  it('work() 返回完整工作项列表：每个账号一项', async () => {
    const cursor = await (await syncTask()).createCursor()
    expect(cursor.accounts).toEqual([ACCT_A, ACCT_B])
  })

  it('逐项同步：拉 CF 列表后 upsert 到 D1（只读页面数据源）', async () => {
    nextCfResponse = () =>
      jsonResponse({
        success: true,
        result: [
          { id: 'wd_a', hostname: 'wd-a.example.com', zone_name: 'a.example.com', zone_id: 'zone_a', enabled: true, service: 'worker-a' },
        ],
      })
    await syncAccount(ACCT_A)
    const rows = await domainRows()
    expect(rows.find((r) => r.domain === 'wd-a.example.com')?.synced_at).not.toBe(syncedAtA)
    expect((await accountRow(ACCT_A))?.scopes).toBeNull()
  })

  it('CF 路径用 cf_account_id，不用 D1 行 id（Task 15 缺陷回归）', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    await syncAccount(ACCT_A)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const url = new URL(String(fetchMock.mock.calls[0]![0]))
    // 账号行：`id = acct-row-a`，`cf_account_id = cf-acct-one`（beforeEach 预置）。
    expect(url.pathname).toBe(
      `${new URL(CF_API_BASE).pathname}/accounts/${CF_ACCT_A}/workers/domains`,
    )
    expect(url.searchParams.has('per_page')).toBe(false)
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain(ROW_A)
  })

  it('403/9109 按 missing_scope 记账到 accounts 并缓存，UI 可读', async () => {
    nextCfResponse = () => jsonResponse({ success: false, errors: [{ code: 9109 }] }, 403)
    expect((await syncAccount(ACCT_A)).status).toBe('failed')
    const acct = await accountRow(ACCT_A)
    expect(acct?.scopes).toContain('missing:Workers Metadata:Read')
    expect(acct?.scopes_probed_at).toBeNull()
    // 缺权限的账号不改 worker_domains：synced_at 仍是预置值（不是本轮同步时间）。
    expect((await domainRows()).find((r) => r.domain === 'wd-a.example.com')?.synced_at).toBe(syncedAtA)
  })

  it('已标记写权限失败后，读成功不清除写失败', async () => {
    await exec(env.DB, 'UPDATE accounts SET scopes = ?, scopes_probed_at = ? WHERE id = ?', 'missing:Workers Scripts:Write', new Date().toISOString(), ACCT_A)
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    await syncAccount(ACCT_A)
    const acct = await accountRow(ACCT_A)
    expect(acct?.scopes).toBe('missing:Workers Scripts:Write')
    expect(acct?.scopes_probed_at).not.toBeNull()
  })

  it('预算耗尽：runner 传 Budget，工作项 consume(1)，耗尽即 partial 留游标', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    const result = await runSync(env.DB, fakeCtx(), {
      task: await syncTask(),
      runId: 'run_budget_wd',
      budget: new Budget(1),
    })
    expect(result.status).toBe('partial')
    expect(result.processed).toBe(1)
    const rows = await query<{ id: string; status: string; cursor: string | null }>(
      env.DB,
      'SELECT id, status, cursor FROM sync_runs WHERE id = ?',
      'run_budget_wd',
    )
    expect(rows[0]?.status).toBe('partial')
    expect(JSON.parse(rows[0]!.cursor!).accountIndex).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('Cron 冷启动：runScheduled 构造独立依赖工厂并跑完', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    await exec(
      env.DB,
      `INSERT INTO sync_runs (id, task, status, cursor, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
      'run-cron-cold-wd',
      WORKER_DOMAIN_SYNC_TASK_ID,
      'partial',
      '0',
      new Date().toISOString(),
    )
    const { runScheduled } = await import('../../src/index')
    await runScheduled({ ...env, D1_QUERY_BUDGET: '100' }, fakeCtx(), LEGACY_SYNC_MODULES)
    const rows = await query<{ id: string; status: string }>(
      env.DB,
      'SELECT id, status FROM sync_runs WHERE id = ?',
      'run-cron-cold-wd',
    )
    expect(rows[0]?.status).toBe('ok')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })
})

describe('Workers停用入口鉴权与显式历史调度服务', () => {
  it('未登录 → 302 /login', async () => {
    const res = await post('/worker-domains/sync', new URLSearchParams(), false)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
  })

  it('已登录 → 已排队，后台任务跑完落 ok 审计行并释放锁', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    const state = await legacySyncDeps(env.DB, await getEncKey(env.DB, TOKEN_PASSPHRASE), 'workers-domain').scheduleSync(fakeCtx())
    expect(state).toBe('queued')
    await waitFor(async () => {
      const rows = await query<{ status: string }>(
        env.DB,
        "SELECT status FROM sync_runs WHERE id != 'lock:global'",
      )
      return rows[0]?.status === 'ok'
    })
    expect(await lockRows()).toHaveLength(0)
  })

  it('立即返回：响应在同步工作完成之前就返回（spec §10.1"立即返回已排队"）', async () => {
    // 闸门挡住 CF 出口：若路由在请求内 await 第一轮 runSync，这个 POST 会挂住。
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let cfCalls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        cfCalls += 1
        await gate
        return jsonResponse({ success: true, result: [] })
      }),
    )

    const state = await legacySyncDeps(env.DB, await getEncKey(env.DB, TOKEN_PASSPHRASE), 'workers-domain').scheduleSync(fakeCtx())
    expect(state).toBe('queued')

    const runId = await waitFor(async () => {
      const rows = await query<{ id: string }>(
        env.DB,
        "SELECT id FROM sync_runs WHERE id != 'lock:global'",
      )
      return rows[0]?.id ?? null
    })
    const rows = await query<{ status: string }>(
      env.DB,
      'SELECT status FROM sync_runs WHERE id = ?',
      runId,
    )
    expect(rows[0]?.status).toBe('running')
    expect(cfCalls).toBeLessThanOrEqual(1)

    release()
    await waitFor(async () => {
      const r = await query<{ status: string }>(
        env.DB,
        'SELECT status FROM sync_runs WHERE id = ?',
        runId,
      )
      return r[0]?.status === 'ok'
    })
    expect(cfCalls).toBe(2)
    expect(await lockRows()).toHaveLength(0)
  })

  it('同步锁被占 → 返回"同步进行中"，不再排第二个任务（spec §10.1）', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    await exec(
      env.DB,
      'INSERT INTO sync_locks (name, owner, expires_at) VALUES (?, ?, ?)',
      'lock:global',
      'other-owner',
      Math.floor(Date.now() / 1000) + 900,
    )
    const state = await legacySyncDeps(env.DB, await getEncKey(env.DB, TOKEN_PASSPHRASE), 'workers-domain').scheduleSync(fakeCtx())
    expect(state).toBe('busy')
    const runs = await query<{ id: string }>(env.DB, 'SELECT id FROM sync_runs')
    expect(runs).toEqual([])
    expect(await lockRows()).toEqual([{ id: 'lock:global' }])
    expect(fetchMock).toHaveBeenCalledTimes(0)
  })
})

// ---------------------------------------------------------------------------
// 测试替身：CF 出口（离线）+ 二次确认 token 的获取。
//
// 二次确认 token 由页面持有、不进审计/日志，故测试从渲染出的表单里取（与真实
// 用户路径一致），而不是去 import 内部生成函数。
// ---------------------------------------------------------------------------

/** 下一次 CF 响应的构造器；缺省返回一个空列表。 */
let nextCfResponse: () => Response = () => jsonResponse({ success: true, result: [] })

let nextLiveDomains: unknown[] | undefined
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input))
  if (init?.method === 'GET') {
    const accountId = url.searchParams.get('account.id') ?? (url.pathname.includes(CF_ACCT_B) ? CF_ACCT_B : CF_ACCT_A)
    const zone = { id: url.pathname.endsWith('zone_b') || accountId === CF_ACCT_B ? 'zone_b' : 'zone_a', name: 'example.com', account: { id: url.pathname.endsWith('zone_b') ? CF_ACCT_B : accountId } }
    if (url.pathname.includes('/zones')) return jsonResponse({ success: true, result: url.pathname.endsWith('/zones') ? [zone] : zone })
    const isB = accountId === CF_ACCT_B
    return jsonResponse({ success: true, result: nextLiveDomains ?? [{ id: isB ? 'cf-domain-b' : 'cf-domain-a', hostname: isB ? 'wd-b.example.com' : 'wd-a.example.com', service: isB ? 'worker-b' : 'worker-a', enabled: true }] })
  }
  return nextCfResponse()
})

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 从页面的建自定义域表单里取二次确认 token 与配套 Cookie（真实用户路径）。 */
async function confirmToken(): Promise<{ token: string; cookie: string }> {
  const res = await get(`/worker-domains/new?account=${ACCT_A}`, { auth: true })
  const html = await res.text()
  const createFormHtml = /<form method="post" action="\/worker-domains(?:\?[^\"]*)?"[^>]*>([\s\S]*?)<\/form>/.exec(html)?.[1] ?? ''
  const match = /name="confirm_token" value="([^"]+)"/.exec(createFormHtml)
  const setCookie = res.headers.get('set-cookie') ?? ''
  const cookieMatch = /cfhub-confirm=([^;]+)/.exec(setCookie)
  if (match === null || cookieMatch === null) {
    throw new Error('页面未渲染二次确认 token / 未下发 cfhub-confirm Cookie')
  }
  fetchMock.mockClear()
  return { token: match[1]!, cookie: `cfhub-confirm=${cookieMatch[1]!}` }
}

/**
 * 从页面**某一行**（域名定位）的删除表单里取 token + Cookie。
 *
 * 与 `confirmToken` 分开是刻意的：行表单的 token 必须真能提交成功，故这里读行内
 * 渲染出的那个值，而不是复用建表单的。
 */
async function rowConfirm(domain: string, account = ACCT_A): Promise<{ token: string; cookie: string }> {
  const res = await get(`/worker-domains?account=${account}`, { auth: true })
  const html = await res.text()
  const rowHtml = html.split('<tr>').find((chunk) => chunk.includes(domain)) ?? ''
  const match = /name="confirm_token" value="([^"]+)"/.exec(rowHtml)
  const setCookie = res.headers.get('set-cookie') ?? ''
  const cookieMatch = /cfhub-confirm=([^;]+)/.exec(setCookie)
  if (match === null || cookieMatch === null) {
    throw new Error(`未找到 ${domain} 行的二次确认 token / Cookie`)
  }
  fetchMock.mockClear()
  return { token: match[1]!, cookie: `cfhub-confirm=${cookieMatch[1]!}` }
}
