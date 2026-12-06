import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext, env } from 'cloudflare:test'
import worker from '../src/index'
import { exec, query } from '../src/db/client'
import { seedSetup, clearMeta } from './helpers/seed'
import { issueSession } from '../src/auth/session'
import { getEncKey, getSessionSecret } from '../src/services/secrets'
import { encryptToken } from '../src/crypto/token'
import { createSyncCursor } from '../src/sync/cursor'

const migrations = inject('migrations')
const passphrase = 'fixture-passphrase-for-workspace-routes-suite'
let cookie: string
function get(path: string) {
  return worker.fetch(new Request(`https://workspace.example.test${path}`, { headers: { cookie } }), env, createExecutionContext())
}
async function post(path: string, fields: Record<string, string>) {
  const page = await get('/accounts')
  const token = /name="confirm_token" value="([^"]+)"/.exec(await page.text())?.[1] ?? ''
  const confirmCookie = /cfhub-confirm=([^;]+)/.exec(page.headers.get('set-cookie') ?? '')?.[1] ?? ''
  return worker.fetch(new Request(`https://workspace.example.test${path}`, { method: 'POST',
    headers: { cookie: `${cookie}; cfhub-confirm=${confirmCookie}`, origin: 'https://workspace.example.test' },
    body: new URLSearchParams({ confirm_token: token, ...fields }),
  }), env, createExecutionContext())
}
function cfResponse(result: unknown) {
  return new Response(JSON.stringify({ success: true, result }), { headers: { 'content-type': 'application/json' } })
}
beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  for (const table of ['accounts', 'audit', 'sessions', 'sync_runs', 'sync_locks']) await exec(env.DB, `DELETE FROM ${table}`)
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: 'fixture', password: 'fixture-password-for-workspace-routes-suite', passphrase })
  ;(env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE = passphrase
  cookie = (await issueSession(env.DB, 'fixture', await getSessionSecret(env.DB))).cookie.split(';')[0]!
  const key = await getEncKey(env.DB, passphrase)
  for (const id of ['a', 'b']) {
    const sealed = await encryptToken(key, id, 'fixture-cf-token-not-a-real-credential')
    await exec(env.DB, 'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)',
      id, `${id}-账号`, `cf-${id}`, sealed.cipher, sealed.nonce)
    await exec(env.DB, 'INSERT INTO zones (account_id, zone_id, name, status, paused, assigned_ns) VALUES (?, ?, ?, ?, 0, ?)',
      id, `zone-${id}`, `only-${id}.example.test`, 'active', 'ns.fixture.example.test')
  }
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('普通页面不得访问CF') }))
})
afterEach(() => vi.unstubAllGlobals())

describe('账号和 Zone 只读工作台', () => {
  it('account_detail_is_scoped：账号详情只展示自己的统计、状态和资源入口', async () => {
    await exec(env.DB, "INSERT INTO operation_state (module, account_id, scope_id, operation, result, kind, stage, http_status, checked_at) VALUES ('zone', 'b', '', 'read', 'failed', 'rate_limited', 'upstream', 429, '2026-12-05T12:00:00Z')")
    const response = await get('/accounts/a')
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(html).toContain('cf-a')
    expect(html).toContain('href="/zones?account=a"')
    expect(html).toContain('href="/worker-domains?account=a"')
    expect(html).not.toContain('读取：请求限流')
    expect(html).not.toContain('fixture-cf-token-not-a-real-credential')
    expect(html).toContain('权限未验证')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it('zone_detail_is_scoped：名称、生命周期、暂停、NS分开显示并保留归属', async () => {
    const response = await get('/zones/zone-a?account=a')
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(html).toContain('only-a.example.test')
    expect(html).not.toContain('only-b.example.test')
    expect(html).toContain('生命周期')
    expect(html).toContain('暂停状态')
    expect(html).toContain('ns.fixture.example.test')
    expect(html).toContain('href="/dns-records?account=a&amp;zone=zone-a"')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it.each(['/zones/zone-a?account=b', '/zones/zone-a', '/accounts/missing', '/zones?account=missing'])('zone_detail_wrong_owner_rejected_without_cf：%s', async path => {
    const response = await get(path)
    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain('only-a.example.test')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
})

describe('独立创建入口与显式归属', () => {
  it.each(['/accounts', '/zones', '/worker-domains'])('%s列表不再内嵌创建表单，独立/new可用且不默认首账号', async path => {
    const list = await (await get(path)).text()
    expect(list).not.toContain(`method="post" action="${path}"`)
    expect(list).toContain(`href="${path}/new"`)
    const response = await get(`${path}/new`)
    const html = await response.text()
    expect(response.status).toBe(200)
    const form = html.match(new RegExp(`<form method="post" action="${path}"[^>]*>[\\s\\S]*?<\\/form>`))?.[0] ?? ''
    expect(form).not.toBe('')
    expect(form).toContain('name="confirm_token"')
    if (path !== '/accounts') {
      expect(form).toContain('<option value="">请选择账号</option>')
      expect(form).not.toMatch(/<option value="[ab]" selected>/)
    }
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it('账号创建失败保留非秘密字段，但不回填Token', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: false }), { status: 403 })))
    const response = await post('/accounts', { name: 'new-account-fixture', cf_account_id: 'cf-new-fixture', token: 'fixture-new-token-not-a-credential' })
    const html = await response.text()
    expect(html).toContain('value="new-account-fixture"')
    expect(html).toContain('value="cf-new-fixture"')
    expect(html).not.toContain('fixture-new-token-not-a-credential')
  })
  it.each(['/zones', '/worker-domains'])('all_account_create_requires_explicit_owner：%s无账号不发CF并保留字段', async path => {
    const response = await post(path, { name: 'new.example.test', domain: 'new.example.test', worker_name: 'fixture', zone: 'only-a.example.test' })
    const html = await response.text()
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(html).toContain('账号无效')
    expect(html).toContain('value="new.example.test"')
    expect(await query(env.DB, "SELECT action FROM audit WHERE result='ok'")).toHaveLength(0)
  })
  it.each(['/zones', '/worker-domains'])('%s创建成功仅重定向到服务端确定的账号列表，不接受return URL', async path => {
    vi.stubGlobal('fetch', vi.fn(async () => cfResponse(path === '/zones'
      ? { id: 'created-zone', name: 'new.example.test', status: 'pending', paused: false, account: { id: 'cf-b' }, name_servers: ['ns.fixture.example.test'] }
      : { id: 'created-domain', hostname: 'new.example.test', service: 'fixture', zone_id: 'zone-b' })))
    const response = await post(path, { account: 'b', name: 'new.example.test', domain: 'new.example.test', worker_name: 'fixture', zone: 'only-b.example.test', return: 'https://outside.example.test' })
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(`${path}?account=b`)
    const list = await (await get(response.headers.get('location')!)).text()
    expect(list).toContain('new.example.test')
  })
  it('域名列表与详情均提供按实际暂停状态的恢复操作，不嵌入删除提交', async () => {
    await exec(env.DB, "UPDATE zones SET paused=1 WHERE account_id='a'")
    for (const path of ['/zones?account=a', '/zones/zone-a?account=a']) {
      const html = await (await get(path)).text()
      expect(html).toContain('action="/zones/zone-a/resume?account=a"')
      expect(html).toContain('href="/zones/zone-a/delete-confirm?account=a"')
      expect(html).not.toContain('action="/zones/zone-a/delete')
    }
  })
})

describe('既有写操作安全接入', () => {
  it('账号删除确认失败留在账号列表，不跳入添加表单', async () => {
    const response = await post('/accounts/a/delete', { confirm_token: 'fixture-invalid-confirmation' })
    const html = await response.text()
    expect(html).toContain('需要二次确认')
    expect(html).toContain('action="/accounts/a/delete"')
    expect(html).not.toContain('method="post" action="/accounts"')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(await query(env.DB, 'SELECT id FROM accounts')).toHaveLength(2)
  })
  it.each(['/zones?account=b', '/worker-domains?account=b', '/zones/zone-a/pause?account=b', '/zones/zone-a/delete?account=b'])('URL与表单归属不符在CF前拒绝：%s', async path => {
    vi.stubGlobal('fetch', vi.fn(async () => cfResponse({ id: 'zone-a', name: 'new.example.test', paused: true, account: { id: 'cf-a' } })))
    await post(path, { account: 'a', name: 'new.example.test', domain: 'new.example.test', worker_name: 'fixture', zone: 'only-a.example.test', confirm_name: 'only-a.example.test' })
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(await query(env.DB, "SELECT action FROM audit WHERE result='ok'")).toHaveLength(0)
  })
  it('pause_resume_preserve_lifecycle：暂停与恢复不改生命周期，复核响应paused并递增缓存版本', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const paused = JSON.parse(String(init?.body)).paused
      return cfResponse({ id: 'zone-a', name: 'only-a.example.test', account: { id: 'cf-a' }, status: 'active', paused })
    }))
    for (const [action, expected] of [['pause', 1], ['resume', 0]] as const) {
      const response = await post(`/zones/zone-a/${action}?account=a`, { account: 'a' })
      expect(response.status).toBe(200)
      expect(await response.text()).toContain(action === 'pause' ? '已暂停' : '已恢复')
      expect((await query(env.DB, "SELECT paused, status FROM zones WHERE account_id='a' AND zone_id='zone-a'"))[0]).toEqual({ paused: expected, status: 'active' })
    }
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
    expect((await query(env.DB, "SELECT version FROM cache_versions WHERE target='zone' AND account_id='a'"))[0]).toEqual({ version: 2 })
    expect(await query(env.DB, "SELECT action FROM audit WHERE result='ok' ORDER BY rowid")).toEqual([{ action: 'zone.pause' }, { action: 'zone.resume' }])
  })
  it.each(['', 'wrong.example.test'])('delete_name_confirmation_enforced：缺失/错误名称 %s 在CF前拒绝', async confirmName => {
    vi.stubGlobal('fetch', vi.fn(async () => cfResponse({ id: 'zone-a' })))
    const response = await post('/zones/zone-a/delete?account=a', { account: 'a', confirm_name: confirmName })
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(await response.text()).toContain('名称确认不匹配')
    expect(await query(env.DB, "SELECT zone_id FROM zones WHERE account_id='a'")).toHaveLength(1)
    expect(await query(env.DB, "SELECT action FROM audit WHERE result='ok'")).toHaveLength(0)
  })
  it('Zone删除确认页展示影响且有效名称才允许真实管线删除夹具', async () => {
    const confirmation = await get('/zones/zone-a/delete-confirm?account=a')
    const html = await confirmation.text()
    expect(confirmation.status).toBe(200)
    expect(html).toContain('name="confirm_name"')
    expect(html).toContain('不可撤销')
    vi.stubGlobal('fetch', vi.fn(async () => cfResponse({ id: 'zone-a' })))
    const response = await post('/zones/zone-a/delete?account=a', { account: 'a', confirm_name: 'only-a.example.test' })
    expect(await response.text()).toContain('已删除')
    expect(await query(env.DB, "SELECT zone_id FROM zones WHERE account_id='a'")).toHaveLength(0)
    expect(await query(env.DB, "SELECT zone_id FROM zones WHERE account_id='b'")).toHaveLength(1)
  })
  it.each([{ id: 'other-domain' }, {}, null])('Workers删除响应必须匹配实际ID，畸形成功不删缓存 %j', async result => {
    await exec(env.DB, "INSERT INTO worker_domains (account_id, domain, worker_name, domain_id, status) VALUES ('a', 'app.example.test', 'fixture', 'domain-a', 'enabled')")
    vi.stubGlobal('fetch', vi.fn(async () => cfResponse(result)))
    const response = await post('/worker-domains/app.example.test/delete?account=a', { account: 'a' })
    expect(await query(env.DB, "SELECT domain_id FROM worker_domains WHERE account_id='a'")).toHaveLength(1)
    expect(await response.text()).toContain('变更失败')
    expect(await query(env.DB, "SELECT action FROM audit WHERE result='ok'")).toHaveLength(0)
    expect(await query(env.DB, "SELECT version FROM cache_versions WHERE account_id='a'")).toHaveLength(0)
  })
})

describe('同步与审计只读页面', () => {
  it.each(['/zones', '/worker-domains'])('%s预算不足也返回完整文档，不为补页面越界查询', async path => {
    const configEnv = env as unknown as Record<string, unknown>
    const previous = configEnv.D1_QUERY_BUDGET
    configEnv.D1_QUERY_BUDGET = '20'
    try {
      const response = await worker.fetch(new Request(`https://workspace.example.test${path}/sync?account=b`, {
        method: 'POST', headers: { cookie, origin: 'https://workspace.example.test' }, body: new URLSearchParams({ account: 'b' }),
      }), env, createExecutionContext())
      const html = await response.text()
      expect(response.status).toBe(200)
      expect(html).toContain('同步预算不足')
      expect(html).toContain('<!doctype html>')
      expect(html).toContain(`href="${path}?account=b"`)
      expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    } finally {
      if (previous === undefined) delete configEnv.D1_QUERY_BUDGET
      else configEnv.D1_QUERY_BUDGET = previous
    }
  })
  it.each([['/zones', 'syncZones'], ['/worker-domains', 'syncWorkerDomains']] as const)('%s等待重试响应保留公共布局、账号和实际时间', async (path, task) => {
    await exec(env.DB, `INSERT INTO sync_runs (id, task, scope_key, status, cursor, next_attempt_at) VALUES ('waiting', ?, '["b"]', 'partial', ?, '2099-01-01T00:00:00Z')`, task, JSON.stringify(createSyncCursor(['b'])))
    const response = await worker.fetch(new Request(`https://workspace.example.test${path}/sync?account=b`, {
      method: 'POST', headers: { cookie, origin: 'https://workspace.example.test' }, body: new URLSearchParams({ account: 'b' }),
    }), env, createExecutionContext())
    const html = await response.text()
    expect(html).toContain('2099-01-01T00:00:00Z')
    expect(html).toContain('aria-label="主导航"')
    expect(html).toContain('<option value="b" selected>')
    expect(html).not.toContain('已排队')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(await query(env.DB, 'SELECT id FROM sync_runs')).toEqual([{ id: 'waiting' }])
  })
  it.each(['/zones', '/worker-domains'])('%s工作台同步仅排队选中账号，不混用global活动轮次', async path => {
    vi.stubGlobal('fetch', vi.fn(async () => cfResponse([])))
    const ctx = createExecutionContext()
    const response = await worker.fetch(new Request(`https://workspace.example.test${path}/sync?account=b`, {
      method: 'POST', headers: { cookie, origin: 'https://workspace.example.test' }, body: new URLSearchParams({ account: 'b' }),
    }), env, ctx)
    expect(response.status).toBe(200)
    await waitOnExecutionContext(ctx)
    const rows = await query(env.DB, 'SELECT scope_key, status FROM sync_runs')
    expect(rows).toEqual([{ scope_key: '["b"]', status: 'ok' }])
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
    const url = String(vi.mocked(fetch).mock.calls[0]![0])
    expect(path === '/zones' ? new URL(url).searchParams.get('account.id') : new URL(url).pathname).toContain('cf-b')
  })
  it.each([['/sync-runs', 'task', 'status'], ['/audit', 'action', 'result']] as const)('%s提供原生GET筛选，不依赖手写URL', async (path, first, second) => {
    const html = await (await get(`${path}?account=a`)).text()
    const form = html.match(new RegExp(`<form method="get" action="${path}"[\\s\\S]*?<\\/form>`))?.[0] ?? ''
    expect(form).toContain(`name="${first}"`)
    expect(form).toContain(`name="${second}"`)
    expect(form).toContain('name="account" value="a"')
  })
  it('同步列表显示作用域、实际截止和版本重启，不原样输出游标', async () => {
    const cursor = { ...createSyncCursor(['a']), restartReason: 'cache_changed' }
    await exec(env.DB, `INSERT INTO sync_runs (id, task, scope_key, status, cursor, started_at, next_attempt_at)
      VALUES ('run-a', 'syncZones', '["a"]', 'partial', ?, '2026-12-05T12:00:00Z', '2026-12-05T12:01:00Z')`, JSON.stringify(cursor))
    await exec(env.DB, `INSERT INTO sync_runs (id, task, scope_key, status, cursor) VALUES ('run-b', 'syncZones', '["b"]', 'failed', ?)`, '<script>private-cursor</script>')
    const response = await get('/sync-runs?account=a')
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(html).toContain('run-a')
    expect(html).not.toContain('run-b')
    expect(html).toContain('资源已变更，重新同步')
    expect(html).toContain('2026-12-05T12:01:00Z')
    expect(html).toContain('href="/zones?account=a"')
    expect(html).not.toContain('"accountIndex"')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it('审计页面分页与筛选且转义目标；不带CF调用或任意返回URL', async () => {
    await exec(env.DB, `INSERT INTO audit (ts, account, action, target, result) VALUES ('2026-12-05T12:00:00Z', 'cf-a', 'zone.pause', '<img src=x onerror=alert(1)>', 'failed')`)
    await exec(env.DB, `INSERT INTO audit (ts, account, action, target, result) VALUES ('2026-12-05T12:00:00Z', 'cf-b', 'zone.delete', 'other-account-target', 'ok')`)
    const response = await get('/audit?account=a&result=failed')
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(html).toContain('zone.pause')
    expect(html).toContain('&lt;img')
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('other-account-target')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(await query(env.DB, 'SELECT rowid FROM audit')).toHaveLength(2)
  })
})
