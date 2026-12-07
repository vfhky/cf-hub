import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import { applyD1Migrations, createExecutionContext, env } from 'cloudflare:test'
import worker from '../../src/index'
import { exec, query } from '../../src/db/client'
import { clearMeta, seedSetup } from '../helpers/seed'
import { issueSession } from '../../src/auth/session'
import { getEncKey, getSessionSecret } from '../../src/services/secrets'
import { encryptToken } from '../../src/crypto/token'
import { MODULE_REGISTRY } from '../../src/modules/registry'
import { loginPage } from '../../src/views/login'
import { setupPage } from '../../src/views/setup'
import { errorPage } from '../../src/views/error'

const migrations = inject('migrations')
const passphrase = 'fixture-passphrase-for-workspace-view-suite'
let cookie: string
async function layout() {
  const api = await import('../../src/views/layout').catch(() => null)
  expect(api?.workspacePage, '公共工作台壳尚未实现').toBeTypeOf('function')
  if (!api) throw new Error('公共工作台壳尚未实现')
  return api
}
async function navigation() {
  const api = await import('../../src/views/navigation').catch(() => null)
  expect(api?.buildNavigation, '导航SSOT尚未实现').toBeTypeOf('function')
  if (!api) throw new Error('导航SSOT尚未实现')
  return api
}
async function workspace() {
  const api = await import('../../src/services/workspace').catch(() => null)
  expect(api?.listWorkspaceZones, '有界工作台查询尚未实现').toBeTypeOf('function')
  if (!api) throw new Error('有界工作台查询尚未实现')
  return api
}
function get(path: string, loggedIn = true) {
  return worker.fetch(new Request(`https://workspace.example.test${path}`, { headers: loggedIn ? { cookie } : {} }), env, createExecutionContext())
}
beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  for (const table of ['accounts', 'audit', 'sessions', 'sync_runs', 'sync_locks']) await exec(env.DB, `DELETE FROM ${table}`)
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: 'fixture', password: 'fixture-password-for-workspace-view-suite', passphrase })
  ;(env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE = passphrase
  cookie = (await issueSession(env.DB, 'fixture', await getSessionSecret(env.DB))).cookie.split(';')[0]!
  const key = await getEncKey(env.DB, passphrase)
  for (const id of ['a', 'b']) {
    const sealed = await encryptToken(key, id, `fixture-token-${id}`)
    await exec(env.DB, 'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)', id, `${id}-账号`, `cf-${id}`, sealed.cipher, sealed.nonce)
  }
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('页面不得访问CF') }))
})
afterEach(() => vi.unstubAllGlobals())

describe('公共布局与导航SSOT', () => {
  it('five_categories_share_layout：DNS归域名且同步历史退出主导航', async () => {
    const { workspacePage } = await layout()
    const { buildNavigation } = await navigation()
    const items = buildNavigation(MODULE_REGISTRY.map(module => module.manifest))
    const html = workspacePage({ title: '工作台', context: { accounts: [{ id: 'a', name: '账号A' }],
      accountId: 'a', confirmToken: 'fixture-confirm', navigation: items }, breadcrumbs: [], content: '<p>正文</p>' })
    for (const label of ['总览', '账号管理', '域名管理', 'Workers 自定义域', '审计日志']) expect(html).toContain(label)
    expect(items.map(item => item.prefix)).toEqual(['/dashboard', '/accounts', '/zones', '/worker-domains', '/audit'])
    expect(html).not.toContain('DNS 解析')
    expect(html).not.toContain('同步任务')
    expect(html).toContain('aria-label="主导航"')
    expect(html).toContain('href="#main-content"')
    expect(html).toContain('id="main-content"')
    expect(html).toContain('method="post" action="/logout"')
  })
  it('account_switch_clears_zone：切换账号走模块根GET，清除记录/分页/Zone上下文', async () => {
    const { workspacePage, resourceUrl, basicWorkspaceContext } = await layout()
    const context = basicWorkspaceContext([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], 'fixture-confirm', 'a')
    const html = workspacePage({ title: 'DNS', context, activePath: '/dns-records', breadcrumbs: [], content: '' })
    const form = html.match(/<form[^>]*id="account-context"[\s\S]*?<\/form>/)?.[0]
    expect(form).toContain('method="get" action="/zones"')
    expect(form).toContain('name="account"')
    expect(form).toContain('<button class="btn btn-sm" type="submit">切换</button>')
    expect(form).not.toMatch(/name="(?:zone|record|page|q|type)"/)
    expect(html.match(/<a[^>]*aria-current="page"[^>]*>/g)).toEqual(['<a href="/zones?account=a" aria-current="page">'])
    expect(resourceUrl('/zones', context, { q: 'a & b', page: '2' })).toBe('/zones?account=a&q=a+%26+b&page=2')
    expect(() => resourceUrl('//outside.example.test', context)).toThrow()
    expect(() => resourceUrl('https://outside.example.test', context)).toThrow()
  })
  it.each(['/zones', '/worker-domains', '/dns-records'])('%s顶栏明确单账号选择，不将未选状态标成全部账号', async activePath => {
    const { workspacePage, basicWorkspaceContext } = await layout()
    const html = workspacePage({ title: '资源', context: basicWorkspaceContext([{ id: 'a', name: 'A' }], 'fixture-confirm'), activePath, breadcrumbs: [], content: '' })
    const form = html.match(/<form[^>]*id="account-context"[\s\S]*?<\/form>/)?.[0] ?? ''
    expect(form).toContain('<option value="">请选择账号</option>')
    expect(form).not.toContain('全部账号')
  })
  it.each(['/dashboard', '/accounts', '/audit'])('%s顶栏仍允许全部账号范围', async activePath => {
    const { workspacePage, basicWorkspaceContext } = await layout()
    const html = workspacePage({ title: '核心页', context: basicWorkspaceContext([], 'fixture-confirm'), activePath, breadcrumbs: [], content: '' })
    expect(html).toContain('<option value="">全部账号</option>')
  })
  it('账号选择提示来自导航元信息，不绑定具体模块路径', async () => {
    const { workspacePage } = await layout()
    const html = workspacePage({ title: '资源', context: { accounts: [], confirmToken: '', navigation: [{ id: 'fixture', prefix: '/fixture-resource', label: '资源', icon: 'list', order: 1, accountRequired: true }] }, activePath: '/fixture-resource', breadcrumbs: [], content: '' })
    expect(html).toContain('<option value="">请选择账号</option>')
  })
  it.each(['/zones?q=alpha&status=active&page=2', '/worker-domains?q=alpha', '/worker-domains/new?q=alpha'])('%s未选账号只引导顶部选择，不显示无效搜索或重复账号入口', async path => {
    const html = await (await get(path)).text()
    const main = html.match(/<main id="main-content"[\s\S]*?<\/main>/)?.[0] ?? ''
    expect(main).toContain('请在页面顶部选择账号')
    expect(main).not.toContain('class="filters"')
    expect(main).not.toContain('<table')
    expect(main).not.toMatch(/href="\/worker-domains\?account=/)
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it('untrusted_names_are_escaped：账号、标题和面包屑不能变成活动HTML', async () => {
    const { workspacePage } = await layout()
    const name = '<img src=x onerror="alert(1)">'
    const html = workspacePage({ title: name, context: { accounts: [{ id: '\"><script>bad</script>', name }],
      confirmToken: 'fixture-confirm', navigation: [] }, breadcrumbs: [{ label: name, href: '/zones' }], content: '<p>受信内容</p>' })
    expect(html).not.toContain(name)
    expect(html).not.toContain('<script>bad')
    expect(html).toContain('&lt;img')
  })
  it('no_inline_or_external_assets：公共壳只链接本地资产，原生账号表单不依赖JS', async () => {
    const { workspacePage } = await layout()
    const html = workspacePage({ title: '控制台', context: { accounts: [], confirmToken: '', navigation: [] }, breadcrumbs: [], content: '' })
    expect(html).toContain('href="/assets/app.css"')
    expect(html).toContain('src="/assets/app.js"')
    expect(html).not.toMatch(/<style\b|\sstyle=|\sonclick=|<script(?![^>]*src=)/i)
    expect(html).not.toMatch(/(?:src|href)="https?:/)
    expect(html).toContain('type="submit"')
  })
  it('面包屑保留已规范生成的账号查询URL，不接受外部跳转', async () => {
    const { workspacePage, resourceUrl } = await layout()
    const href = resourceUrl('/zones', { accountId: 'a' })
    const html = workspacePage({ title: '详情', context: { accounts: [], confirmToken: '', navigation: [] },
      breadcrumbs: [{ label: '域名', href }], content: '' })
    expect(html).toContain('href="/zones?account=a"')
    expect(() => workspacePage({ title: '详情', context: { accounts: [], confirmToken: '', navigation: [] },
      breadcrumbs: [{ label: '危险地址', href: 'javascript:alert(1)' }], content: '' })).toThrow()
  })
  it.each([
    ['登录', () => loginPage()], ['初始化', () => setupPage()], ['错误', () => errorPage({ title: '错误', message: '固定错误' })],
  ] as const)('%s复用公共文档/表单样式，不显示工作台导航', (_name, render) => {
    const html = render()
    expect(html).toContain('class="public-page"')
    expect(html).toContain('src="/assets/app.js"')
    expect(html).not.toContain('aria-label="主导航"')
    expect(html).not.toMatch(/<style\b|\sstyle=|\sonclick=/)
  })
  it.each(['/zones', '/worker-domains'])('%s真实页面复用侧栏与账号顶栏，不是仅有孤立壳组件', async path => {
    const response = await get(path)
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(html).toContain('aria-label="主导航"')
    expect(html).toContain('id="account-context"')
    expect(html).toContain('id="main-content"')
  })
  it.each(['/zones', '/worker-domains'])('%s真实GET按URL账号筛选，页面与顶栏保留同一上下文', async path => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO zones (account_id, zone_id, name, status) VALUES ('a', 'zone-a', 'only-a.example.test', 'active')"),
      env.DB.prepare("INSERT INTO zones (account_id, zone_id, name, status) VALUES ('b', 'zone-b', 'only-b.example.test', 'active')"),
      env.DB.prepare("INSERT INTO worker_domains (account_id, domain, worker_name, status, domain_id) VALUES ('a', 'only-a.example.test', 'fixture', 'enabled', 'domain-a')"),
      env.DB.prepare("INSERT INTO worker_domains (account_id, domain, worker_name, status, domain_id) VALUES ('b', 'only-b.example.test', 'fixture', 'enabled', 'domain-b')"),
    ])
    if (path === '/zones') vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, result: [{ id: 'zone-b', name: 'only-b.example.test', account: { id: 'cf-b' }, status: 'active', paused: false }] })))
    else vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, result: [{ id: 'domain-b', hostname: 'only-b.example.test', service: 'fixture', enabled: true }] })))
    const response = await get(`${path}?account=b`)
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(html).toContain('only-b.example.test')
    expect(html).not.toContain('only-a.example.test')
    expect(html).toContain('<option value="b" selected>')
    expect(html).toContain('href="/zones?account=b"')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })
  it('/accounts是实际只读列表及确认表单入口，不再重定向总览', async () => {
    const response = await get('/accounts')
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(html).toContain('aria-label="主导航"')
    expect(html).toContain('href="/accounts/new"')
    expect(await (await get('/accounts/new')).text()).toContain('method="post" action="/accounts"')
    expect(html).toMatch(/name="confirm_token" value="[^"]+"/)
    expect(response.headers.get('set-cookie')).toContain('cfhub-confirm=')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it('/accounts按URL账号上下文筛选，分页链接不清除账号', async () => {
    const html = await (await get('/accounts?account=b')).text()
    const table = html.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0] ?? ''
    expect(table).toContain('cf-b')
    expect(table).not.toContain('cf-a')
    expect(html).toContain('<option value="b" selected>')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it.each(['/accounts', '/accounts/a', '/dashboard'])('%s只读本地账号，禁止查询旧资源表或展示副本计数', async path => {
    await exec(env.DB, "INSERT INTO zones (account_id, zone_id, name, status) VALUES ('a', 'old', 'old.example.test', 'active')")
    await exec(env.DB, "INSERT INTO operation_state (module, account_id, scope_id, operation, result, http_status, checked_at) VALUES ('zone','a','','read','ok',200,'2026-01-01T00:00:00Z')")
    const blocked: string[] = []
    const db = new Proxy(env.DB, { get(target, property) {
      if (property === 'prepare') return (sql: string) => {
        if (/\b(?:FROM|JOIN)\s+(?:zones|dns_records|worker_domains)\b/i.test(sql)) {
          blocked.push(sql); throw new Error('旧资源查询被禁止')
        }
        return target.prepare(sql)
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    } })
    const response = await worker.fetch(new Request(`https://workspace.example.test${path}`, { headers: { cookie } }), { ...env, DB: db }, createExecutionContext())
    const html = await response.text()
    expect(blocked).toEqual([])
    expect(response.status).toBe(200)
    expect(html).not.toContain('old.example.test')
    expect(html).not.toContain('Zone 缓存')
    if (path !== '/accounts') expect(html).toContain('未查询')
    expect(html).not.toMatch(/data-label="(?:Zone|Workers|DNS)">\d/)
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it.each(['/dns-records?account=a&zone=zone-a', '/dns-records/record-a?account=a&zone=zone-a', '/dns-records/record-a/edit?account=a&zone=zone-a', '/dns-records/new?account=a&zone=zone-a'])('DNS页面%s只高亮域名分类并保留清晰面包屑', async path => {
    const record = { id: 'record-a', type: 'A', name: 'www.example.test', content: '192.0.2.1', ttl: 1, proxied: false, proxiable: true }
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => Response.json({ success: true, result: String(url).includes('/dns_records')
      ? (String(url).includes('/dns_records/record-a') ? record : [record])
      : { id: 'zone-a', name: 'example.test', account: { id: 'cf-a' }, status: 'active', paused: false } })))
    const response = await get(path), html = await response.text()
    expect(response.status).toBe(200)
    expect(html.match(/<a[^>]*aria-current="page"[^>]*>/g)).toEqual(['<a href="/zones?account=a" aria-current="page">'])
    expect(html.match(/<form[^>]*id="account-context"[\s\S]*?<\/form>/)?.[0]).toContain('action="/zones"')
    expect(html.match(/<nav class="breadcrumbs"[\s\S]*?<\/nav>/)?.[0]).toContain('域名管理')
  })
  it('域名名称默认打开DNS，设置旧深链接独立保留', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, result: [{ id: 'zone-a', name: 'example.test', account: { id: 'cf-a' }, status: 'active', paused: false }] })))
    const html = await (await get('/zones?account=a')).text()
    expect(html).toContain('<a href="/dns-records?account=a&amp;zone=zone-a">example.test</a>')
    expect(html).toContain('href="/zones/zone-a?account=a">域名设置</a>')
  })
  it.each(['/sync-runs', '/logout', '/dns-records', '/dns-records/count?account=a&zone=zone-a'])('隐藏菜单不取消%s鉴权', async path => {
    const response = await get(path, false)
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/login')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it('总览显示聚合统计和账号跳转，不含资源写表单或加载全部记录', async () => {
    await exec(env.DB, "INSERT INTO zones (account_id, zone_id, name, status) VALUES ('a', 'one', 'hidden-resource.example.test', 'active')")
    const response = await get('/dashboard')
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(html).toContain('资源总览')
    expect(html).toContain('href="/accounts/a"')
    expect(html).not.toContain('hidden-resource.example.test')
    expect(html).not.toMatch(/action="\/(?:accounts|zones|worker-domains)(?:"|\/)/)
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
})

describe('只读模型、有界分页与真实页面', () => {
  it('bounded_query_and_stable_pagination：相同名称仍按复合键稳定分页，账号筛选绑定', async () => {
    const api = await workspace()
    const statements = Array.from({ length: 107 }, (_, i) => env.DB.prepare(`INSERT INTO zones (account_id, zone_id, name, status)
      VALUES ('a', ?, 'same.example.test', 'active')`).bind(`z-${String(i).padStart(3, '0')}`))
    await env.DB.batch(statements)
    await exec(env.DB, "INSERT INTO zones (account_id, zone_id, name, status) VALUES ('b', 'z-000', 'same.example.test', 'active')")
    const page = await api.listWorkspaceZones(env.DB, { accountId: 'a', page: 2 })
    expect(page.pageSize).toBe(50)
    expect(page.total).toBe(107)
    expect(page.rows.map(row => row.zone_id)).toEqual(Array.from({ length: 50 }, (_, i) => `z-${String(i + 50).padStart(3, '0')}`))
    expect(await api.listWorkspaceZones(env.DB, { accountId: 'a', page: 2 })).toEqual(page)
    expect((await api.listWorkspaceZones(env.DB, { q: "' OR 1=1 --" })).rows).toHaveLength(0)
    expect((await api.listWorkspaceZones(env.DB, { q: '%' })).rows).toHaveLength(0)
    expect(await query(env.DB, 'SELECT id FROM accounts')).toHaveLength(2)
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it.each(['/zones', '/worker-domains'])('%s真实列表每页50条，分页保留筛选且资源账号名不被顶栏截断', async path => {
    await env.DB.batch(Array.from({ length: 55 }, (_, i) => env.DB.prepare(`INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce)
      VALUES (?, ?, ?, 'fixture-cipher-not-a-secret', 'fixture-nonce')`).bind(`extra-${i}`, `extra-${String(i).padStart(3, '0')}`, `cf-extra-${i}`)))
    const sealed = await encryptToken(await getEncKey(env.DB, passphrase), 'tail', 'fixture-token-tail')
    await exec(env.DB, "INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES ('tail', 'zz-last-account', 'cf-tail', ?, ?)", sealed.cipher, sealed.nonce)
    await env.DB.batch(Array.from({ length: 107 }, (_, i) => path === '/zones'
      ? env.DB.prepare("INSERT INTO zones (account_id, zone_id, name, status) VALUES ('tail', ?, ?, 'active')").bind(`z-${i}`, `resource-${String(i).padStart(3, '0')}.example.test`)
      : env.DB.prepare("INSERT INTO worker_domains (account_id, domain, worker_name, status, domain_id) VALUES ('tail', ?, 'fixture', 'enabled', ?)").bind(`resource-${String(i).padStart(3, '0')}.example.test`, `d-${i}`)))
    if (path === '/zones') vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, result: Array.from({ length: 50 }, (_, i) => ({ id: `z-${i + 50}`, name: `resource-${String(i + 50).padStart(3, '0')}.example.test`, account: { id: 'cf-tail' }, status: 'active', paused: false })) })))
    else vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, result: Array.from({ length: 107 }, (_, i) => ({ id: `d-${i}`, hostname: `resource-${String(i).padStart(3, '0')}.example.test`, service: 'fixture', enabled: true })) })))
    const html = await (await get(`${path}?account=tail&q=resource&page=2`)).text()
    const rows = [...html.matchAll(/<tr>[\s\S]*?<\/tr>/g)].filter(row => row[0].includes('.example.test'))
    expect(rows).toHaveLength(50)
    expect(rows[0]![0]).toContain('resource-050.example.test')
    expect(rows.at(-1)![0]).toContain('resource-099.example.test')
    expect(rows.every(row => row[0].includes('zz-last-account'))).toBe(true)
    expect(html).toContain('<option value="tail" selected>')
    expect(html).toContain(`href="${path}?account=tail&amp;q=resource&amp;page=3"`)
    if (path === '/worker-domains') {
      const global = await (await get(`${path}?q=resource&page=3`)).text()
      expect(global).toContain('请选择账号')
    } else {
      expect(await (await get('/zones?q=resource&page=3')).text()).toContain('请选择账号')
    }
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
  })
  it('账号概要由D1聚合，不加载凭据或用空列表伪造完整读取成功', async () => {
    const api = await workspace()
    const overview = await api.loadAccountOverview(env.DB, 'a')
    expect(overview).not.toHaveProperty('zoneCount')
    expect(overview).not.toHaveProperty('workerDomainCount')
    expect(overview).not.toHaveProperty('dnsRecordCount')
    expect(overview).not.toHaveProperty('token_cipher')
    expect(overview).not.toHaveProperty('nonce')
    expect(await api.loadAccountOverview(env.DB, 'missing')).toBeUndefined()
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it('同步与审计列表受分页和白名单筛选约束，原始值只作为数据', async () => {
    const api = await workspace()
    const writes = Array.from({ length: 65 }, (_, i) => env.DB.prepare(`INSERT INTO sync_runs (id, task, scope_key, status, started_at)
      VALUES (?, 'fixture', '["a"]', 'partial', '2026-12-05T12:00:00.000Z')`).bind(`run-${String(i).padStart(3, '0')}`))
    await env.DB.batch(writes)
    await exec(env.DB, "INSERT INTO audit (ts, account, action, target, result) VALUES (?, 'cf-a', ?, ?, 'failed')", '2026-12-05T12:00:00.000Z', '<script>action</script>', '<b>target</b>')
    const page = await api.listSyncRuns(env.DB, { accountId: 'a', page: 1 })
    expect(page.total).toBe(65)
    expect(page.rows).toHaveLength(50)
    expect(new Set(page.rows.map(row => row.id)).size).toBe(50)
    expect((await api.listSyncRuns(env.DB, { accountId: 'b' })).rows).toHaveLength(0)
    expect((await api.listAudit(env.DB, { accountId: 'a' })).rows).toHaveLength(1)
    expect((await api.listAudit(env.DB, { action: "' OR 1=1 --" })).rows).toHaveLength(0)
  })
  it.each(['/sync-runs', '/audit', '/sync-runs/unknown', '/audit/unknown'])('new_core_routes_require_session：未登录%s不暴露页面', async path => {
    const response = await get(path, false)
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/login')
  })
  it.each(['/login', '/assets/app.css', '/assets/app.js'])('public_auth_assets_work_without_session：%s公开且可用', async path => {
    const response = await get(path, false)
    expect(response.status).toBe(200)
    if (path.endsWith('.js')) expect(response.headers.get('content-type')).toContain('javascript')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
})
