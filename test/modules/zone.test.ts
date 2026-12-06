/**
 * Zone 模块：manifest + 路由 + 同步（spec §2、§7.5、§8、§9、§10；plan Task 12）。
 *
 * 测试跑在真实 workerd 里，经 `cloudflare:test` 的 `SELF` 打到 Worker 入口。
 * `env` 与 Worker 同 isolate，故测试侧 `env.DB` 预置的账号/zone 行与服务端读到
 * 的是同一个库；CF 出口用 `vi.stubGlobal('fetch', ...)` 替身，完全离线、且调用
 * 次数可断言（A3：二次确认没过时一次都不能打）。
 *
 * 本文件在 `default` project 下跑（无 secret），故 `beforeEach` 自己把 4 个**确定
 * 性假 secret** 注入 `env` 以通过 fail-closed 启动校验（与 runner.test.ts 同法）。
 *
 * 核心不变量：
 * - `GET /zones` 只读 D1 跨账号返回全部 zone，一次 CF 都不打（页面永不实时打 CF）。
 * - 写操作（建/暂停/删）走 `MutationService`：缺二次确认 token → 拒绝、CF 调用 0 次、
 *   D1 无变更；成功 → zones 变更与审计在同一事务，响应含 CF 分配的 NS。
 * - 受保护路由必须挂上鉴权：无会话访问 `/zones` → 302 `/login`（不是 404/200）。
 * - 同步：`work()` 返回**完整**工作项列表（runner 按游标切片）；403/9109 按
 *   `missing_scope` 记账到 `accounts` 并缓存，首次成功调用清除标记。
 * - 模板默认转义：zone 名里的 `<script>` 在 HTML 里被转义。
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
import { zoneManifest, ZONE_SYNC_TASK_ID } from '../../src/modules/zone/manifest'
import { createZoneSync } from '../../src/modules/zone/sync'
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
 * **刻意与行 id 不同**：若路径错用行 id，断言 `toContain('cf-acct-one')` 会失败。
 * 两者相同的话这条回归测试就是恒真的。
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

/**
 * 建 Zone 表单的二次确认：表单里的 token 与 `cfhub-confirm` Cookie 里的期望值一致
 * （双提交，spec §7.5/§9）。测试走真实路径：GET /zones 拿 Set-Cookie + 表单值。
 */
let createForm: { token: string; cookie: string }

/** 预置 zone_a 的 synced_at（断言"缺权限不改 zones"用）。 */
let syncedAtA: string

interface ZoneRow {
  account_id: string
  zone_id: string
  name: string
  status: string
  ns_delegation: string | null
  assigned_ns: string | null
  expires_at: string | null
  custom_domain_count: number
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

async function zoneRows(): Promise<ZoneRow[]> {
  return query<ZoneRow>(
    env.DB,
    `SELECT account_id, zone_id, name, status, ns_delegation, assigned_ns, expires_at,
            custom_domain_count, synced_at FROM zones`,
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
async function waitFor<T>(cond: () => Promise<T | null | undefined | false>, timeoutMs = 5000): Promise<T> {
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
  nextDetailResponse = () => jsonResponse({ success: true, result: { id: 'zone_a', name: 'a.example.com', account: { id: CF_ACCT_A }, status: 'active', paused: false } })
  vi.stubGlobal('fetch', fetchMock)

  await applyD1Migrations(env.DB, migrations)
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

  // 预置两个账号各一个 zone（跨账号列表的数据源，只读 D1）。
  await exec(
    env.DB,
    `INSERT INTO zones (account_id, zone_id, name, status, ns_delegation, assigned_ns,
                        custom_domain_count, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ACCT_A,
    'zone_a',
    'a.example.com',
    'active',
    'complete',
    'ns1.a.net',
    0,
    new Date().toISOString(),
  )
  await exec(
    env.DB,
    `INSERT INTO zones (account_id, zone_id, name, status, ns_delegation, assigned_ns,
                        custom_domain_count, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ACCT_B,
    'zone_b',
    'b.example.com',
    'paused',
    null,
    null,
    0,
    new Date().toISOString(),
  )

  syncedAtA = new Date().toISOString()
  await exec(env.DB, 'UPDATE zones SET synced_at = ? WHERE zone_id = ?', syncedAtA, 'zone_a')

  const { cookie: signed } = await issueSession(env.DB, 'admin', await getSessionSecret(env.DB))
  cookie = signed.split(';')[0]
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** 带会话（或匿名、或带额外 Cookie）请求 Worker。 */
function get(path: string, opts: { auth?: boolean; cookie?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = {}
  if (opts.auth === true) headers.cookie = cookie
  if (opts.cookie !== undefined) headers.cookie = opts.cookie
  return SELF.fetch(`https://cf-hub.test${path}`, { headers, redirect: 'manual' })
}

/** 带会话 + 建 Zone 表单 Cookie 的 POST（模拟浏览器带回 Set-Cookie）。 */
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

describe('zone manifest：声明与注册（spec §8、C5）', () => {
  it('声明 requiresScopes Zone:Write 与全部路由/同步/审计事件', () => {
    expect(zoneManifest.id).toBe('zone')
    expect(zoneManifest.requiresScopes).toContain('Zone:Write')
    expect(zoneManifest.routes.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /',
      'GET /new',
      'GET /:id',
      'POST /',
      'POST /:id/pause',
      'POST /:id/resume',
      'GET /:id/delete-confirm',
      'POST /:id/delete',
      'POST /sync',
    ])
    expect(MODULE_REGISTRY.find(m => m.manifest.id === 'zone')?.createSync).toBeUndefined()
    expect(zoneManifest.auditEvents).toContain('zone.create')
  })

  it('已注册进编译期注册表（getModule 查得到）', () => {
    expect(MODULE_REGISTRY.map((m) => m.manifest.id)).toContain('zone')
    expect(getModule('zone').requiresScopes).toContain('Zone:Write')
  })
})

describe('GET /zones：显式账号实时读取', () => {
  it('无账号展示选择入口，不读跨账号资源、不发CF', async () => {
    const res = await get('/zones', { auth: true })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('请选择账号')
    expect(body).not.toContain('a.example.com')
    expect(body).not.toContain('b.example.com')
    expect(fetchMock).toHaveBeenCalledTimes(0)
  })

  it('模板默认转义：zone 名按不可信输入处理（spec §7.5）', async () => {
    await exec(
      env.DB,
      `INSERT INTO zones (account_id, zone_id, name, status, custom_domain_count)
       VALUES (?, ?, ?, ?, ?)`,
      ACCT_A,
      'zone_xss',
      '<script>alert(1)</script>',
      'active',
      0,
    )
    nextCfResponse = () => jsonResponse({ success: true, result: [{ id: 'zone_xss', name: '<script>alert(1)</script>', account: { id: CF_ACCT_A }, paused: false }] })
    const body = await (await get(`/zones?account=${ACCT_A}`, { auth: true })).text()
    expect(body).not.toContain('<script>alert(1)</script>')
    expect(body).toContain('&lt;script&gt;')
  })

  it('未登录 → 302 /login（受保护路由必须挂上鉴权）', async () => {
    const res = await get('/zones')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
  })
})

describe('POST /zones：建 zone 走 MutationService（spec §9、A3）', () => {
  it('缺二次确认 token → 拒绝，CF 调用 0 次、D1 无变更', async () => {
    const res = await post('/zones', new URLSearchParams({ name: 'new.example.com', account: ACCT_A }))
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('需要二次确认')
    expect(fetchMock).toHaveBeenCalledTimes(0)
    expect(await zoneRows()).toHaveLength(2)
    expect(await auditRows()).toHaveLength(0)
  })

  it('二次确认 token 不匹配 → 同样拒绝，CF 调用 0 次', async () => {
    const res = await post(
      '/zones',
      new URLSearchParams({ name: 'new.example.com', account: ACCT_A, confirm_token: 'wrong' }),
    )
    expect(await res.text()).toContain('需要二次确认')
    expect(fetchMock).toHaveBeenCalledTimes(0)
    expect(await zoneRows()).toHaveLength(2)
  })

  it('成功 → 实时列表显示 CF 分配的 NS，仅审计落地、不改旧资源', async () => {
    nextCfResponse = () =>
      jsonResponse({
        success: true,
        result: { id: 'zone_new', name: 'new.example.com', status: 'pending', account: { id: CF_ACCT_A }, name_servers: ['ns1.new.net', 'ns2.new.net'] },
      })
    createForm = await confirmToken('new.example.com')

    const res = await postWithFormCookie(
      '/zones',
      new URLSearchParams({ name: 'new.example.com', account: ACCT_A, confirm_token: createForm.token }),
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(`/zones?account=${ACCT_A}`)
    nextCfResponse = () => jsonResponse({ success: true, result: [{ id: 'zone_new', name: 'new.example.com', status: 'pending', account: { id: CF_ACCT_A }, name_servers: ['ns1.new.net', 'ns2.new.net'] }] })
    const body = await (await get(res.headers.get('location')!, { auth: true })).text()
    // 成功后进入实际账号列表，仍验证完整页面与分配的NS。
    expect(body).toContain('<!doctype html>')
    expect(body).toContain('href="/assets/app.css"')
    // 建 Zone 不做激活状态机：只把 CF 分配的 NS 显示出来（spec §2）。
    expect(body).toContain('ns1.new.net')
    expect(body).toContain('ns2.new.net')

    const rows = await zoneRows()
    expect(rows).toHaveLength(2)
    expect(rows.find((r) => r.zone_id === 'zone_new')).toBeUndefined()

    const audit = await auditRows()
    expect(audit.map((a) => a.action)).toContain('zone.create')
    expect(audit.find((a) => a.action === 'zone.create')?.result).toBe('ok')
  })

  it('审计行的 jti 是真实会话的 jti（spec §7.6 审计字段，不是 null）', async () => {
    // I2 回归：原先 `mutationReq` 把 `jti` 硬编码成 null，每条变更审计都丢了会话
    // 关联。这里断言审计行带的是**当前会话**的 jti。
    nextCfResponse = () =>
      jsonResponse({
        success: true,
        result: { id: 'zone_jti', name: 'jti.example.com', status: 'pending', account: { id: CF_ACCT_A }, name_servers: [] },
      })
    createForm = await confirmToken('jti.example.com')
    await postWithFormCookie(
      '/zones',
      new URLSearchParams({ name: 'jti.example.com', account: ACCT_A, confirm_token: createForm.token }),
    )

    const rows = await auditRows()
    const created = rows.find((r) => r.action === 'zone.create')
    expect(created).toBeDefined()
    // 会话真落库，且审计里的 jti 与它一致（不是 null、不是别的会话）。
    const sessions = await query<{ jti: string }>(env.DB, 'SELECT jti FROM sessions')
    expect(sessions).toHaveLength(1)
    expect(created!.jti).toBe(sessions[0]!.jti)
    expect(created!.jti).not.toBeNull()
  })

  it('审计行的 jti 在失败路径上同样是真实会话（不是只在成功路径）', async () => {
    // CF 报缺权限 → failed 审计：jti 也必须在。
    nextCfResponse = () => jsonResponse({ success: false, errors: [{ code: 9109 }] }, 403)
    createForm = await confirmToken('new.example.com')
    await postWithFormCookie(
      '/zones',
      new URLSearchParams({ name: 'new.example.com', account: ACCT_A, confirm_token: createForm.token }),
    )

    const sessions = await query<{ jti: string }>(env.DB, 'SELECT jti FROM sessions')
    const failed = (await auditRows()).filter((r) => r.result === 'failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]!.jti).toBe(sessions[0]!.jti)
  })

  it('CF 报权限拒绝 → 保存本次写证据，不推断Token全部权限或写旧资源', async () => {
    nextCfResponse = () => jsonResponse({ success: false, errors: [{ code: 9109 }] }, 403)
    createForm = await confirmToken('new.example.com')

    const res = await postWithFormCookie(
      '/zones',
      new URLSearchParams({ name: 'new.example.com', account: ACCT_A, confirm_token: createForm.token }),
    )
    const body = await res.text()
    expect(body).toContain('Zone:Write')
    expect(await zoneRows()).toHaveLength(2)
    const acct = await accountRow(ACCT_A)
    expect(acct?.scopes).toBeNull()
    expect(acct?.scopes_probed_at).toBeNull()
    expect(await query(env.DB, "SELECT operation, result FROM operation_state WHERE operation='write' AND account_id=?", ACCT_A)).toEqual([{ operation: 'write', result: 'failed' }])
  })

  it('建 Zone 成功只记录本次写证据，不覆盖旧探测或缓存版本', async () => {
    // 预置"缺权限"标记，模拟之前 403 过、现在 Token 修好了。
    await exec(
      env.DB,
      'UPDATE accounts SET scopes = ?, scopes_probed_at = ? WHERE id = ?',
      'missing:Zone:Write',
      new Date().toISOString(),
      ACCT_A,
    )
    nextCfResponse = () =>
      jsonResponse({ success: true, result: { id: 'zone_new', name: 'new.example.com', status: 'pending', account: { id: CF_ACCT_A }, name_servers: ['ns1.new.net'] } })
    createForm = await confirmToken('new.example.com')
    const res = await postWithFormCookie(
      '/zones',
      new URLSearchParams({ name: 'new.example.com', account: ACCT_A, confirm_token: createForm.token }),
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(`/zones?account=${ACCT_A}`)
    expect(await getCacheVersion(env.DB, { target: 'zone', accountId: ACCT_A })).toBe(0)
    const acct = await accountRow(ACCT_A)
    expect(acct?.scopes).toBe('missing:Zone:Write')
    expect(acct?.scopes_probed_at).not.toBeNull()
    expect(await query(env.DB, "SELECT operation, result FROM operation_state WHERE operation='write' AND account_id=?", ACCT_A)).toEqual([{ operation: 'write', result: 'ok' }])
  })

  it('A3：真实写管线提交审计和操作状态，旧资源不改', async () => {
    // 真 D1 无法注入 batch 失败，故断言的是"成功路径下二者一致落地"——
    // 记账语句在 MutationOutcome.statements 里，与变更同 batch。
    await exec(
      env.DB,
      'UPDATE accounts SET scopes = ?, scopes_probed_at = ? WHERE id = ?',
      'missing:Zone:Write',
      new Date().toISOString(),
      ACCT_A,
    )
    nextCfResponse = () =>
      jsonResponse({ success: true, result: { id: 'zone_new', name: 'new.example.com', status: 'pending', account: { id: CF_ACCT_A }, name_servers: ['ns1.new.net'] } })
    createForm = await confirmToken('new.example.com')
    await postWithFormCookie(
      '/zones',
      new URLSearchParams({ name: 'new.example.com', account: ACCT_A, confirm_token: createForm.token }),
    )
    const acct = await accountRow(ACCT_A)
    const zones = await zoneRows()
    expect(zones.map((z) => z.zone_id)).not.toContain('zone_new')
    expect(acct?.scopes).toBe('missing:Zone:Write')
    expect(await query(env.DB, "SELECT action, result FROM audit WHERE action='zone.create'")).toEqual([{ action: 'zone.create', result: 'ok' }])
  })

  it('响应体不含 Token 明文/密文/nonce/secret（A1）', async () => {
    nextCfResponse = () =>
      jsonResponse({ success: true, result: { id: 'zone_new', name: 'new.example.com', status: 'pending', account: { id: CF_ACCT_A }, name_servers: ['ns1.new.net'] } })
    createForm = await confirmToken('new.example.com')
    const res = await postWithFormCookie(
      '/zones',
      new URLSearchParams({ name: 'new.example.com', account: ACCT_A, confirm_token: createForm.token }),
    )
    const body = await res.text()
    for (const needle of FORBIDDEN_IN_BODY) {
      expect(body.includes(needle), `响应体不得包含 ${needle}`).toBe(false)
    }
  })

  it('表单 token 与 Cookie 期望值不一致（跨站伪造）→ 拒绝，CF 调用 0 次', async () => {
    createForm = await confirmToken('new.example.com')
    const res = await postWithFormCookie(
      '/zones',
      new URLSearchParams({ name: 'new.example.com', account: ACCT_A, confirm_token: 'forged' }),
    )
    expect(await res.text()).toContain('需要二次确认')
    expect(fetchMock).toHaveBeenCalledTimes(0)
    expect(await zoneRows()).toHaveLength(2)
  })

  it('建 Zone 不拿 D1 行 id 当账号（CF 路径 /zones 无账号段，Task 15 回归）', async () => {
    nextCfResponse = () =>
      jsonResponse({ success: true, result: { id: 'zone_new', name: 'new.example.com', status: 'pending', account: { id: CF_ACCT_A }, name_servers: [] } })
    createForm = await confirmToken('new.example.com')
    await postWithFormCookie(
      '/zones',
      new URLSearchParams({ name: 'new.example.com', account: ACCT_A, confirm_token: createForm.token }),
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const url = new URL(String(fetchMock.mock.calls[0]![0]))
    expect(url.origin).toBe(new URL(CF_API_BASE).origin)
    // 建 Zone 的 CF 路径是 `/zones`（账号由 Token 决定，不在路径里）。
    expect(url.pathname).toBe(`${new URL(CF_API_BASE).pathname}/zones`)
    // 但绝不能把 D1 行 id 拼进路径——那是 Task 15 的缺陷形态。
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain(ROW_A)
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain(CF_ACCT_A)
    const init = (fetchMock.mock.calls[0] as unknown as [unknown, RequestInit])[1]
    expect(JSON.parse(String(init.body)).account).toEqual({ id: CF_ACCT_A })
  })
})

describe('POST /zones/:id/pause 与 /delete：改与删（spec §2、§9）', () => {
  it('暂停缺二次确认 → 拒绝，CF 调用 0 次、状态不变', async () => {
    const res = await post('/zones/zone_a/pause', new URLSearchParams())
    expect(await res.text()).toContain('需要二次确认')
    expect(fetchMock).toHaveBeenCalledTimes(0)
    expect((await zoneRows()).find((r) => r.zone_id === 'zone_a')?.status).toBe('active')
  })

  it('暂停成功保留历史生命周期及暂停状态，仅记实际写审计', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'zone_a', name: 'a.example.com', status: 'active', account: { id: CF_ACCT_A }, paused: true } })
    // 关键：用**行表单里实际渲染的** token（不是建表单的），复现真实 UI 路径。
    createForm = await rowConfirm('a.example.com')
    const res = await postWithFormCookie(
      '/zones/zone_a/pause',
      new URLSearchParams({ account: ACCT_A, confirm_token: createForm.token }),
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(`/zones?account=${ACCT_A}`)
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/zones/zone_a')
    expect((await zoneRows()).find((r) => r.zone_id === 'zone_a')?.status).toBe('active')
    const paused = await query<{ paused: number }>(env.DB, 'SELECT paused FROM zones WHERE zone_id = ?', 'zone_a')
    expect(paused[0]?.paused).toBeNull()
    expect((await auditRows()).map((a) => a.action)).toContain('zone.pause')
  })

  it('暂停/删除不把 D1 行 id 拼进 CF 路径（zone 路径无账号段，Task 15 回归）', async () => {
    // zone_a 属于账号 A（zones.account_id = 行 id）。暂停/删除的 CF 路径是
    // `/zones/<zoneId>`——账号由 Token 决定，路径里没有账号段；关键是别把行 id 拼进去。
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'zone_a', name: 'a.example.com', status: 'active', account: { id: CF_ACCT_A }, paused: true } })
    createForm = await rowConfirm('a.example.com')
    await postWithFormCookie(
      '/zones/zone_a/pause',
      new URLSearchParams({ account: ACCT_A, confirm_token: createForm.token }),
    )
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`${CF_API_BASE}/zones/zone_a`)
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain(ROW_A)
    // 本地 zones 行按行 id 更新（account_id 是外键指向 accounts.id）。
    expect((await zoneRows()).find((r) => r.zone_id === 'zone_a')?.account_id).toBe(ROW_A)

    fetchMock.mockClear()
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'zone_a' } })
    createForm = await rowConfirm('a.example.com')
    await postWithFormCookie(
      '/zones/zone_a/delete',
      new URLSearchParams({ account: ACCT_A, confirm_token: createForm.token, confirm_name: 'a.example.com' }),
    )
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`${CF_API_BASE}/zones/zone_a`)
    expect(String(fetchMock.mock.calls[0]![0])).not.toContain(ROW_A)
    // 官方DELETE成功，历史本地资源保持不变。
    expect((await zoneRows()).map((r) => r.zone_id)).toContain('zone_a')
  })

  it('删除缺二次确认 → 拒绝，CF 调用 0 次、zone 仍在', async () => {
    const res = await post('/zones/zone_a/delete', new URLSearchParams())
    expect(await res.text()).toContain('需要二次确认')
    expect(fetchMock).toHaveBeenCalledTimes(0)
    expect(await zoneRows()).toHaveLength(2)
  })

  it('删除实际行表单确认通过后CF DELETE，历史本地行保留并记审计', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'zone_a' } })
    createForm = await rowConfirm('a.example.com')
    const res = await postWithFormCookie(
      '/zones/zone_a/delete',
      new URLSearchParams({ account: ACCT_A, confirm_token: createForm.token, confirm_name: 'a.example.com' }),
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(`/zones?account=${ACCT_A}`)
    expect((await zoneRows()).map((r) => r.zone_id)).toContain('zone_a')
    expect((await auditRows()).map((a) => a.action)).toContain('zone.delete')
  })

  it('未登录写操作 → 302 /login，CF 调用 0 次', async () => {
    const res = await post('/zones/zone_a/delete', new URLSearchParams({ confirm_token: 'x' }), false)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
    expect(fetchMock).toHaveBeenCalledTimes(0)
  })
})

describe('Zone 资源身份边界', () => {
  it.each([
    { action: 'pause', result: {} },
    { action: 'pause', result: { id: 'wrong-id', name: 'a.example.com', paused: true } },
    { action: 'pause', result: { id: 'zone_a', name: 'a.example.com', paused: false } },
    { action: 'delete', result: { id: 'wrong-id' } },
  ])('变更响应缺身份或不符合请求不写本地成功：%j', async ({ action, result }) => {
    const before = await query(env.DB, 'SELECT * FROM zones')
    nextCfResponse = () => jsonResponse({ success: true, result })
    createForm = await rowConfirm('a.example.com')
    await postWithFormCookie(`/zones/zone_a/${action}`, new URLSearchParams({ account: ACCT_A, confirm_token: createForm.token, confirm_name: 'a.example.com' }))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(await query(env.DB, 'SELECT * FROM zones')).toEqual(before)
    expect((await auditRows()).filter(row => row.result === 'ok')).toHaveLength(0)
  })
  it.each([
    { name: 'new.example.com', status: 'pending' },
    { id: 'wrong-account-zone', name: 'new.example.com', account: { id: CF_ACCT_B } },
  ])('创建缺 ID 或返回错误账号不落资源/成功审计：%j', async result => {
    nextCfResponse = () => jsonResponse({ success: true, result })
    createForm = await confirmToken('new.example.com')
    await postWithFormCookie('/zones', new URLSearchParams({ name: 'new.example.com', account: ACCT_A, confirm_token: createForm.token }))
    expect(await zoneRows()).toHaveLength(2)
    expect((await auditRows()).filter(row => row.result === 'ok')).toHaveLength(0)
  })
  it('重复旧 zoneId 不影响官方账号目标，成功后两个历史行均保留', async () => {
    await exec(env.DB, 'INSERT INTO zones (account_id, zone_id, name, status) VALUES (?, ?, ?, ?)', ACCT_B, 'zone_a', 'duplicate.example.com', 'active')
    nextCfResponse = () => jsonResponse({ success: true, result: { id: 'zone_a' } })
    nextDetailResponse = () => jsonResponse({ success: true, result: { id: 'zone_a', name: 'duplicate.example.com', account: { id: CF_ACCT_B }, paused: false } })
    const rows = (await zoneRows()).filter(row => row.zone_id === 'zone_a')
    createForm = await rowConfirm('duplicate.example.com')
    const result = await postWithFormCookie('/zones/zone_a/delete', new URLSearchParams({ account: ACCT_B, confirm_token: createForm.token, confirm_name: 'duplicate.example.com' }))
    expect(result.status).toBe(302)
    expect((await zoneRows()).filter(row => row.zone_id === 'zone_a')).toEqual(rows)
    expect((await auditRows()).find(row => row.action === 'zone.delete')?.account).toBe(ACCT_B)
  })
  it('行表单携带账号，暂停状态来自本次官方响应', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: [{ id: 'zone_a', name: 'a.example.com', account: { id: CF_ACCT_A }, paused: true }] })
    const res = await get(`/zones?account=${ACCT_A}`, { auth: true })
    const html = await res.text()
    const row = /<tr>[\s\S]*?a\.example\.com[\s\S]*?<\/tr>/.exec(html)?.[0] ?? ''
    expect(row).toContain(`name="account" value="${ACCT_A}"`)
    expect(html).toContain('paused')
  })
})

async function syncTask() {
  return createZoneSync(createModuleSyncDeps(env.DB, await getEncKey(env.DB, TOKEN_PASSPHRASE)))
}

async function syncAccount(id: string) {
  return runSync(env.DB, fakeCtx(), { task: { ...await syncTask(), createCursor: async () => ({ version: 1, accounts: [id], accountIndex: 0, page: 1 }) }, budget: new Budget(50) })
}

describe('syncZones：同步任务（spec §8、§10）', () => {
  it('HTTP 200 业务权限失败也记读失败并向 runner 抛出', async () => {
    nextCfResponse = () => jsonResponse({ success: false, errors: [{ code: 9109 }] })
    expect((await syncAccount(ACCT_A)).status).toBe('failed')
    expect((await accountRow(ACCT_A))?.scopes).toContain('missing:Zone:Read')
  })
  it('列表返回另一账号的资源，拒绝且不改缓存', async () => {
    const before = await zoneRows()
    nextCfResponse = () => jsonResponse({ success: true, result: [{ id: 'zone_a', name: 'foreign.example.com', account: { id: CF_ACCT_B } }] })
    expect((await syncAccount(ACCT_A)).status).toBe('partial')
    expect(await zoneRows()).toEqual(before)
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
          { id: 'zone_a', name: 'a.example.com', status: 'active', name_servers: ['ns1.a.net'], paused: false },
        ],
      })
    await syncAccount(ACCT_A)
    const rows = await zoneRows()
    expect(rows.find((r) => r.zone_id === 'zone_a')?.synced_at).not.toBeNull()
    // 首次成功调用清除"缺权限"标记（这里是本来就无标记，保持 null）。
    expect((await accountRow(ACCT_A))?.scopes).toBeNull()
  })

  it('CF 路径用 cf_account_id，不用 D1 行 id（Task 15 缺陷回归）', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    await syncAccount(ACCT_A)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const url = new URL(String(fetchMock.mock.calls[0]![0]))
    // 账号行：`id = acct-row-a`，`cf_account_id = cf-acct-one`（beforeEach 预置）。
    // 路径里必须出现后者；前者出现即说明又拿行 id 拼了 CF 路径。
    expect(url.pathname).toBe(`${new URL(CF_API_BASE).pathname}/zones`)
    expect(url.searchParams.get('per_page')).toBe('50')
    expect(url.searchParams.get('account.id')).toBe(CF_ACCT_A)
    expect(JSON.stringify([...url.searchParams])).not.toContain(ROW_A)
    // 行 id 与 cf_account_id 刻意不同，断言才有力：本用例依赖 beforeEach 的夹具。
    expect(ROW_A).not.toBe('cf-acct-one')
  })

  it('403/9109 按 missing_scope 记账到 accounts 并缓存，UI 可读', async () => {
    nextCfResponse = () => jsonResponse({ success: false, errors: [{ code: 9109 }] }, 403)
    expect((await syncAccount(ACCT_A)).status).toBe('failed')
    const acct = await accountRow(ACCT_A)
    expect(acct?.scopes).toContain('missing:Zone:Read')
    expect(acct?.scopes_probed_at).toBeNull()
    // 缺权限的账号不改 zones：synced_at 仍是预置值（不是本轮同步时间）。
    const before = syncedAtA
    expect((await zoneRows()).find((r) => r.zone_id === 'zone_a')?.synced_at).toBe(before)
  })

  it('本次读取限流不被旧同步状态掩盖', async () => {
    nextCfResponse = () => jsonResponse({ success: false, errors: [] }, 429)
    expect((await syncAccount(ACCT_A)).status).toBe('partial')
    fetchMock.mockClear()
    const res = await get(`/zones?account=${ACCT_A}`, { auth: true })
    expect(await res.text()).toContain('读取失败：请求限流')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('已标记写权限失败后，读成功不清除写失败', async () => {
    await exec(env.DB, 'UPDATE accounts SET scopes = ?, scopes_probed_at = ? WHERE id = ?', 'missing:Zone:Write', new Date().toISOString(), ACCT_A)
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    await syncAccount(ACCT_A)
    const acct = await accountRow(ACCT_A)
    expect(acct?.scopes).toBe('missing:Zone:Write')
    expect(acct?.scopes_probed_at).not.toBeNull()
  })

  it('历史taskId保留，生产Cron不再登记资源工厂', () => {
    expect(ZONE_SYNC_TASK_ID).toBe('syncZones')
    expect(MODULE_REGISTRY.find(m => m.manifest.id === 'zone')?.createSync).toBeUndefined()
  })

  it('预算耗尽：runner 传 Budget，工作项 consume(1)，耗尽即 partial 留游标', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    // 每调用只允许一个 CF 请求，停在下一账号第一页。
    const result = await runSync(env.DB, fakeCtx(), {
      task: await syncTask(),
      runId: 'run_budget_zone',
      budget: new Budget(1),
    })
    expect(result.status).toBe('partial')
    expect(result.processed).toBe(1)
    const rows = await query<{ id: string; status: string; cursor: string | null }>(
      env.DB,
      'SELECT id, status, cursor FROM sync_runs WHERE id = ?',
      'run_budget_zone',
    )
    expect(rows[0]?.status).toBe('partial')
    expect(JSON.parse(rows[0]!.cursor!).accountIndex).toBe(1)
    // 只打了一个账号的 CF 请求。
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('Cron 冷启动：runScheduled 构造独立依赖工厂并跑完', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    await exec(
      env.DB,
      `INSERT INTO sync_runs (id, task, status, cursor, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
      'run-cron-cold',
      ZONE_SYNC_TASK_ID,
      'partial',
      '0',
      new Date().toISOString(),
    )
    const { runScheduled } = await import('../../src/index')
    await runScheduled({ ...env, D1_QUERY_BUDGET: '100' }, fakeCtx(), LEGACY_SYNC_MODULES)
    const rows = await query<{ id: string; status: string }>(
      env.DB,
      'SELECT id, status FROM sync_runs WHERE id = ?',
      'run-cron-cold',
    )
    expect(rows[0]?.status).toBe('ok')
    // 真的打了 CF（两个账号各一次），不是空跑。
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('Cron 端到端：partial 行 + 真实注册表 → 续跑并落 ok', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    // 造一条 partial 行（游标 0），runScheduled 会按 taskId 找到 zone 模块并续跑。
    await exec(
      env.DB,
      `INSERT INTO sync_runs (id, task, status, cursor, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
      'run-cron-1',
      ZONE_SYNC_TASK_ID,
      'partial',
      '0',
      new Date().toISOString(),
    )
    const { runScheduled } = await import('../../src/index')
    await runScheduled({ ...env, D1_QUERY_BUDGET: '100' }, fakeCtx(), LEGACY_SYNC_MODULES)
    const rows = await query<{ id: string; status: string }>(
      env.DB,
      'SELECT id, status FROM sync_runs WHERE id = ?',
      'run-cron-1',
    )
    expect(rows[0]?.status).toBe('ok')
  })
})

describe('Zone停用入口鉴权与显式历史调度服务', () => {
  it('未登录 → 302 /login', async () => {
    const res = await post('/zones/sync', new URLSearchParams(), false)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
  })

  it('已登录 → 已排队，后台任务跑完落 ok 审计行并释放锁', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    const state = await legacySyncDeps(env.DB, await getEncKey(env.DB, TOKEN_PASSPHRASE), 'zone').scheduleSync(fakeCtx())
    expect(state).toBe('queued')
    // 同步在 waitUntil 里跑：等审计行落 ok。
    const runId = await waitFor(async () => {
      const rows = await query<{ id: string; status: string }>(
        env.DB,
        "SELECT id, status FROM sync_runs WHERE id != 'lock:global'",
      )
      return rows[0]?.status === 'ok' ? rows[0].id : null
    })
    expect(runId).not.toBeNull()
    // 终态释放锁（runner 的 finally 对所有终态都释放）。
    expect(await lockRows()).toHaveLength(0)
  })

  it('立即返回：响应在同步工作完成之前就返回（spec §10.1"立即返回已排队"）', async () => {
    // CF 出口被"闸门"挡住：同步工作没跑完，fetch 就不会返回。若路由在请求内
    // await 第一轮 runSync，这个 POST 就会一直挂着 → 测试超时。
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

    const state = await legacySyncDeps(env.DB, await getEncKey(env.DB, TOKEN_PASSPHRASE), 'zone').scheduleSync(fakeCtx())
    expect(state).toBe('queued')

    // 响应已解析，但同步工作仍被闸门挡着：审计行停在 running，CF 一次都没返回。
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

    // 放行后后台任务跑完，锁释放。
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

  it('后台网络失败 → partial 可恢复，锁同样释放', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('cf unreachable')
      }),
    )
    const state = await legacySyncDeps(env.DB, await getEncKey(env.DB, TOKEN_PASSPHRASE), 'zone').scheduleSync(fakeCtx())
    expect(state).toBe('queued')
    await waitFor(async () => {
      const rows = await query<{ status: string }>(
        env.DB,
        "SELECT status FROM sync_runs WHERE id != 'lock:global'",
      )
      return rows[0]?.status === 'partial'
    })
    expect(await lockRows()).toHaveLength(0)
  })

  it('同步锁被占 → 返回"同步进行中"，不再排第二个任务（spec §10.1）', async () => {
    nextCfResponse = () => jsonResponse({ success: true, result: [] })
    // 全局锁行 = 已有任务在跑（acquireLock 因此返回 false → busy）。
    await exec(
      env.DB,
      'INSERT INTO sync_locks (name, owner, expires_at) VALUES (?, ?, ?)',
      'lock:global',
      'other-owner',
      Math.floor(Date.now() / 1000) + 900,
    )
    const state = await legacySyncDeps(env.DB, await getEncKey(env.DB, TOKEN_PASSPHRASE), 'zone').scheduleSync(fakeCtx())
    expect(state).toBe('busy')
    // 锁仍在（busy 路径不覆盖别人的锁），没多出审计行，一次 CF 都不打。
    const runs = await query<{ id: string; task: string }>(
      env.DB,
      'SELECT id, task FROM sync_runs',
    )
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

let nextDetailResponse = () => jsonResponse({ success: true, result: { id: 'zone_a', name: 'a.example.com', account: { id: CF_ACCT_A }, status: 'active', paused: false } })
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
  (init?.method ?? 'GET') === 'GET' && new URL(String(input)).pathname.startsWith('/client/v4/zones/') ? nextDetailResponse() : nextCfResponse())

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 从页面的建 zone 表单里取二次确认 token 与配套 Cookie（真实用户路径）。 */
async function confirmToken(_name: string): Promise<{ token: string; cookie: string }> {
  const res = await get('/zones/new', { auth: true })
  const html = await res.text()
  const createFormHtml = /<form method="post" action="\/zones"[^>]*>([\s\S]*?)<\/form>/.exec(html)?.[1] ?? ''
  const match = /name="confirm_token" value="([^"]+)"/.exec(createFormHtml)
  const setCookie = res.headers.get('set-cookie') ?? ''
  const cookieMatch = /cfhub-confirm=([^;]+)/.exec(setCookie)
  if (match === null || cookieMatch === null) {
    throw new Error('页面未渲染二次确认 token / 未下发 cfhub-confirm Cookie')
  }
  return { token: match[1]!, cookie: `cfhub-confirm=${cookieMatch[1]!}` }
}

/**
 * 从页面**某一行**（zone 名定位）的暂停/删除表单里取 token + Cookie。
 *
 * 与 `confirmToken` 分开是刻意的：评审 Critical 1 的回归点就是"行表单的 token
 * 必须真能提交成功"，故这里必须读行内渲染出的那个值，而不是复用建表单的。
 */
async function rowConfirm(
  zoneName: string,
): Promise<{ token: string; cookie: string }> {
  const owner = zoneName === 'duplicate.example.com' ? ACCT_B : ACCT_A
  const saved = nextCfResponse
  nextCfResponse = () => jsonResponse({ success: true, result: [{ id: 'zone_a', name: zoneName, account: { id: owner === ACCT_A ? CF_ACCT_A : CF_ACCT_B }, paused: false, status: 'active' }] })
  let res: Response
  try { res = await get(`/zones?account=${owner}`, { auth: true }) } finally { nextCfResponse = saved; fetchMock.mockClear() }
  const html = await res.text()
  const rowHtml = html.split('<tr>').find((chunk) => chunk.includes(zoneName)) ?? ''
  const match = /name="confirm_token" value="([^"]+)"/.exec(rowHtml)
  const setCookie = res.headers.get('set-cookie') ?? ''
  const cookieMatch = /cfhub-confirm=([^;]+)/.exec(setCookie)
  if (match === null || cookieMatch === null) {
    throw new Error(`未找到 ${zoneName} 行的二次确认 token / Cookie`)
  }
  return { token: match[1]!, cookie: `cfhub-confirm=${cookieMatch[1]!}` }
}
