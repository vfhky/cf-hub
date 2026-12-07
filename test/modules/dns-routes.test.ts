import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest'
import { applyD1Migrations, createExecutionContext, waitOnExecutionContext, env } from 'cloudflare:test'
import worker from '../../src/index'
import { exec, query } from '../../src/db/client'
import { seedSetup, clearMeta } from '../helpers/seed'
import { issueSession } from '../../src/auth/session'
import { getEncKey, getSessionSecret } from '../../src/services/secrets'
import { encryptToken } from '../../src/crypto/token'
import { createSyncCursor } from '../../src/sync/cursor'
import { SYNC_LIMITS } from '../../src/config'
import { Budget } from '../../src/services/budget'
import { withD1Budget } from '../../src/services/d1-budget'
import { loadWorkspaceZone, loadWorkspaceAccounts, listWorkspaceDnsRecords, readWorkspaceOperations } from '../../src/services/workspace'
import { legacySyncDeps } from '../helpers/legacy-sync'
import { readActiveSyncRun } from '../../src/sync/run-state'

const migrations = inject('migrations')
const passphrase = 'fixture-passphrase-for-dns-routes-suite'
let cookie: string
function get(path = '/dns-records?account=a&zone=x') {
  return worker.fetch(new Request(`https://dns-workspace.example.test${path}`, { headers: { cookie } }), env, createExecutionContext())
}
async function post(path: string, values: Record<string, string> = {}, valid = true) {
  const page = await get('/accounts')
  const token = /name="confirm_token" value="([^"]+)"/.exec(await page.text())?.[1] ?? ''
  const confirmation = /cfhub-confirm=([^;]+)/.exec(page.headers.get('set-cookie') ?? '')?.[1] ?? ''
  return worker.fetch(new Request(`https://dns-workspace.example.test${path}`, { method: 'POST',
    headers: { cookie: `${cookie}; cfhub-confirm=${confirmation}`, origin: 'https://dns-workspace.example.test' },
    body: new URLSearchParams({ account: 'a', zone: 'x', expected_type: values.type ?? 'A', expected_name: 'www.x.example.test', ...(valid ? { confirm_token: token } : {}), ...values }),
  }), env, createExecutionContext())
}
const inputs = [
  { type: 'A', content: '192.0.2.1' }, { type: 'AAAA', content: '2001:db8::1' },
  { type: 'CNAME', content: 'target.example.test' }, { type: 'MX', content: 'mail.example.test', priority: '10' },
  { type: 'TXT', content: 'fixture-private-dns-content' },
] as const
function rawRecord(fields: Record<string, unknown> = {}) {
  return { id: 'same', type: 'A', name: 'www.x.example.test', content: '192.0.2.1', ttl: 300,
    proxied: false, proxiable: true, meta: {}, ...fields }
}
async function seedRecord(account = 'a', zone = 'x', fields: Record<string, unknown> = {}) {
  const raw = rawRecord(fields)
  await exec(env.DB, `INSERT INTO dns_records (account_id, zone_id, record_id, type, name, content, ttl, priority, proxied, proxiable, record_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, account, zone, raw.id, raw.type, raw.name, raw.content ?? null, raw.ttl,
    typeof fields.priority === 'number' ? fields.priority : null, Number(raw.proxied), Number(raw.proxiable), JSON.stringify(raw))
  return raw
}
function cf(result: unknown) { return Response.json({ success: true, result }) }
function upstream(current = rawRecord(), options: { owner?: string; recordId?: string; deleteResult?: unknown; responseFields?: Record<string, unknown> } = {}) {
  return vi.fn(async (url: unknown, init?: RequestInit) => {
    const pathname = new URL(String(url)).pathname
    if (pathname === '/client/v4/zones/x') return cf({ id: 'x', name: 'x.example.test', account: { id: options.owner ?? 'cf-a' } })
    if (init?.method === 'DELETE') return cf(options.deleteResult === undefined ? { id: 'same' } : options.deleteResult)
    if (init?.method === 'POST' || init?.method === 'PATCH') {
      const payload = JSON.parse(String(init.body))
      return cf({ ...current, ...payload, id: init.method === 'POST' ? 'created' : 'same', ...options.responseFields })
    }
    if (pathname.endsWith('/dns_records')) return cf([current])
    return cf({ ...current, id: options.recordId ?? current.id })
  })
}
beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  for (const table of ['accounts', 'audit', 'sessions', 'sync_runs', 'sync_locks']) await exec(env.DB, `DELETE FROM ${table}`)
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: 'fixture', password: 'fixture-password-for-dns-routes-suite', passphrase })
  ;(env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE = passphrase
  cookie = (await issueSession(env.DB, 'fixture', await getSessionSecret(env.DB))).cookie.split(';')[0]!
  const key = await getEncKey(env.DB, passphrase)
  for (const account of ['a', 'b']) {
    const sealed = await encryptToken(key, account, 'fixture-cf-token-not-a-real-credential')
    await exec(env.DB, 'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)', account, `${account}-账号`, `cf-${account}`, sealed.cipher, sealed.nonce)
    for (const zone of ['x', 'y']) await exec(env.DB, "INSERT INTO zones (account_id, zone_id, name, status) VALUES (?, ?, ?, 'active')", account, zone, `${zone}.example.test`)
  }
  vi.stubGlobal('fetch', upstream())
})
afterEach(() => vi.unstubAllGlobals())

describe('DNS真实SSR与只读上下文', () => {
  it('无目标DNS页转向统一域名入口，不读取CF', async () => {
    const response = await get('/dns-records')
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/zones')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(await (await get('/zones')).text()).toContain('aria-label="主导航"')
  })
  it('detail/edit/delete-confirm按官方账号+Zone+记录定位，不读取旧记录', async () => {
    await seedRecord(); await seedRecord('b', 'x', { name: 'foreign-b.example.test' }); await seedRecord('a', 'y', { name: 'foreign-y.example.test' })
    for (const path of ['/dns-records?account=a&zone=x', '/dns-records/same?account=a&zone=x', '/dns-records/same/edit?account=a&zone=x', '/dns-records/same/delete-confirm?account=a&zone=x']) {
      const response = await get(path), html = await response.text()
      expect(response.status).toBe(200)
      expect(html).toContain('www.x.example.test')
      expect(html).not.toContain('foreign-b.example.test')
      expect(html).not.toContain('foreign-y.example.test')
      expect(html).not.toContain('fixture-cf-token-not-a-real-credential')
    }
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(8)
  })
  it.each(['/dns-records/same?account=b&zone=x', '/dns-records/same?account=a&zone=y', '/dns-records/same?account=a', '/dns-records?account=a&zone=foreign'])('越界或缺上下文%s拒绝目标，不泄漏记录', async path => {
    await seedRecord()
    const response = await get(path)
    const missing = path === '/dns-records/same?account=a'
    expect(response.status).toBe(missing ? 404 : 200)
    const html = await response.text()
    expect(html).not.toContain('www.x.example.test')
    if (missing) expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    else { expect(html).toContain('响应校验失败'); expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1) }
  })
  it('只读未知类型保留结构化数据并转义，不出现编辑/删除表单', async () => {
    const current = await seedRecord('a', 'x', { type: 'SRV', content: null, data: { target: '<script>fixture</script>', port: 443 } })
    vi.stubGlobal('fetch', upstream(current))
    const html = await (await get('/dns-records/same?account=a&zone=x')).text()
    expect(html).toContain('未返回')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('仅支持只读')
    expect(html).not.toContain('/same/edit')
    expect(html).not.toContain('/same/delete-confirm')
  })
  it('列表稳定每页50条，类型/名称筛选和分页保留三元上下文', async () => {
    const records = Array.from({ length: 57 }, (_, i) => rawRecord({ id: `r${i}`, name: `n${String(i).padStart(3, '0')}.x.example.test` }))
    const detail = upstream()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (!url.pathname.endsWith('/dns_records')) return detail(input, init)
      const rows = records.filter(record => !url.searchParams.get('name.contains') || record.name.includes(url.searchParams.get('name.contains')!))
      const start = (Number(url.searchParams.get('page')) - 1) * 50
      return cf(rows.slice(start, start + 50))
    }))
    const html = await (await get()).text()
    expect((html.match(/<tr>/g) ?? []).length - 1).toBe(50)
    expect(html).toContain('zone=x&amp;page=2')
    const page2 = await (await get('/dns-records?account=a&zone=x&page=2')).text()
    expect((page2.match(/<tr>/g) ?? []).length - 1).toBe(7)
    const filtered = await (await get('/dns-records?account=a&zone=x&q=n056&type=A')).text()
    expect(filtered).toContain('n056.x.example.test')
    expect(filtered).not.toContain('n000.x.example.test')
  })
  it('Zone列表的旧拒绝标签不能冒充当前Zone的DNS读取已被拒绝', async () => {
    await exec(env.DB, "UPDATE accounts SET scopes='missing:Zone:Read', scopes_probed_at='2026-12-01T00:00:00Z' WHERE id='a'")
    const html = await (await get()).text()
    expect(html).toContain('本次查询成功')
    expect(html).not.toContain('Token 缺 Zone:Read')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
  })
  it('历史同步进行中、旧失败、旧成功不冒充当前官方查询证据', async () => {
    expect(await (await get()).text()).toContain('本次查询成功')
    await exec(env.DB, `INSERT INTO sync_runs (id, task, scope_key, status, cursor) VALUES ('dns-running', 'syncDnsRecords', '["a","x"]', 'partial', ?)`, JSON.stringify(createSyncCursor(['a'])))
    expect(await (await get()).text()).not.toContain('等待续跑')
    await exec(env.DB, "DELETE FROM sync_runs WHERE id='dns-running'")
    await seedRecord()
    await exec(env.DB, `INSERT INTO operation_state (module, account_id, scope_id, zone_id, operation, result, kind, stage, http_status, checked_at)
      VALUES ('dns-records', 'a', 'x', 'x', 'read', 'failed', 'rate_limited', 'upstream', 429, '2026-12-01T00:00:00Z')`)
    const html = await (await get()).text()
    expect(html).toContain('本次查询成功')
    expect(html).not.toContain('最近同步失败，显示旧缓存')
    expect(html).not.toContain('请求限流')
    await exec(env.DB, 'DELETE FROM dns_records')
    await exec(env.DB, "UPDATE operation_state SET result='ok', kind=NULL, stage=NULL, http_status=200")
    vi.stubGlobal('fetch', vi.fn(async input => new URL(String(input)).pathname.endsWith('/dns_records') ? cf([]) : cf({ id: 'x', name: 'x.example.test', account: { id: 'cf-a' } })))
    expect(await (await get()).text()).toContain('当前凭据可见范围')
    expect(await query(env.DB, 'SELECT result FROM operation_state')).toEqual([{ result: 'ok' }])
  })
  it('TXT空文本不被无JS表单required误拒绝，保留有效空内容', async () => {
    const html = await (await get('/dns-records/new?account=a&zone=x&type=TXT')).text()
    expect(html).not.toMatch(/<textarea[^>]*name="content"[^>]*required/)
    vi.stubGlobal('fetch', upstream())
    const response = await post('/dns-records?account=a&zone=x', { type: 'TXT', name: '@', content: '', ttl: '300' })
    expect(response.status).toBe(302)
    expect(await query(env.DB, 'SELECT content FROM dns_records')).toEqual([])
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls.at(-1)?.[1]?.body)).content).toBe('')
  })
  it('无JS创建表单可选择五类，MX展示priority、TXT不展示代理', async () => {
    for (const type of ['A', 'AAAA', 'CNAME', 'MX', 'TXT']) {
      const html = await (await get(`/dns-records/new?account=a&zone=x&type=${type}`)).text()
      expect(html).toContain('name="confirm_token"')
      expect(html).toContain(`name="type" value="${type}"`)
      expect(html.includes('name="priority"')).toBe(type === 'MX')
      expect(html.includes('name="proxied"')).toBe(['A', 'AAAA', 'CNAME'].includes(type))
    }
  })
})

describe('真实Mutation管线五类CRUD', () => {
  it.each(inputs)('创建$type：先核对Zone、POST，只提交状态与审计', async input => {
    vi.stubGlobal('fetch', upstream())
    const response = await post('/dns-records?account=a&zone=x', { ...input, name: 'www', ttl: '300' })
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/dns-records?account=a&zone=x')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
    expect(await query(env.DB, 'SELECT account_id, zone_id, record_id, type, content FROM dns_records')).toEqual([])
    expect(await query(env.DB, "SELECT action, result FROM audit")).toEqual([{ action: 'dns_record.create', result: 'ok' }])
    expect(await query(env.DB, "SELECT scope_id, version FROM cache_versions")).toEqual([])
    expect(await query(env.DB, "SELECT module, operation, result FROM operation_state")).toEqual([{ module: 'dns-records', operation: 'write', result: 'ok' }])
    expect(JSON.stringify(await query(env.DB, 'SELECT * FROM audit'))).not.toContain('fixture-private-dns-content')
  })
  it.each(inputs)('编辑$type：实时GET保留高级字段，不以旧缓存替代', async input => {
    const base = { ...input, priority: input.type === 'MX' ? 10 : undefined, proxiable: ['A', 'AAAA', 'CNAME'].includes(input.type), comment: 'cached-comment' }
    await seedRecord('a', 'x', base)
    const live = rawRecord({ ...base, comment: 'live-comment', tags: ['live:tag'], settings: { ipv4_only: false, ipv6_only: true },
      ...(['A', 'AAAA'].includes(input.type) ? { private_routing: true } : {}), modified_on: '2026-12-05T00:00:00Z' })
    vi.stubGlobal('fetch', upstream(live))
    const response = await post('/dns-records/same/update?account=a&zone=x', { ...input, name: 'changed', ttl: '300' })
    expect(response.status).toBe(302)
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(3)
    const payload = JSON.parse(String(vi.mocked(fetch).mock.calls[2]![1]?.body))
    expect(payload.comment).toBe('live-comment')
    expect(payload.tags).toEqual(['live:tag'])
    expect(payload.settings).toEqual({ ipv4_only: false, ipv6_only: true })
    expect(payload).not.toHaveProperty('meta')
    expect(payload).not.toHaveProperty('modified_on')
    expect((await query(env.DB, "SELECT name FROM dns_records WHERE account_id='a' AND zone_id='x'"))[0]).toEqual({ name: 'www.x.example.test' })
    expect(payload.name).toBe('changed.x.example.test')
  })
  it.each(inputs)('删除$type：核对实时ID和类型，保留历史缓存', async input => {
    const fields = { ...input, priority: input.type === 'MX' ? 10 : undefined, proxiable: ['A', 'AAAA', 'CNAME'].includes(input.type) }
    const current = await seedRecord('a', 'x', fields)
    await seedRecord('b', 'x', fields); await seedRecord('a', 'y', fields)
    vi.stubGlobal('fetch', upstream(current))
    const response = await post('/dns-records/same/delete?account=a&zone=x', { expected_type: input.type })
    expect(response.status).toBe(302)
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(3)
    expect(await query(env.DB, 'SELECT account_id, zone_id FROM dns_records ORDER BY account_id, zone_id')).toEqual([{ account_id: 'a', zone_id: 'x' }, { account_id: 'a', zone_id: 'y' }, { account_id: 'b', zone_id: 'x' }])
    expect(await query(env.DB, "SELECT action, result FROM audit")).toEqual([{ action: 'dns_record.delete', result: 'ok' }])
  })
})

describe('DNS fail-closed与失败边界', () => {
  it.each(['/dns-records', '/dns-records/new', '/dns-records/same/edit', '/dns-records/sync'])('DNS入口%s认证仍fail-closed', async path => {
    const response = await worker.fetch(new Request(`https://dns-workspace.example.test${path}`, { method: path.endsWith('/sync') ? 'POST' : 'GET', headers: { origin: 'https://dns-workspace.example.test' } }), env, createExecutionContext())
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/login')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it('跨站Origin拒绝DNS写入且CSP不允许外部/inline脚本', async () => {
    const response = await worker.fetch(new Request('https://dns-workspace.example.test/dns-records', { method: 'POST', headers: { cookie, origin: 'https://outside.example.test' }, body: new URLSearchParams({ account: 'a', zone: 'x' }) }), env, createExecutionContext())
    expect(response.status).toBe(403)
    const csp = response.headers.get('content-security-policy')!
    expect(csp).toContain("script-src 'self'")
    expect(csp).not.toContain('unsafe-inline')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
  it.each(['/dns-records?account=a&zone=x', '/dns-records/same/update?account=a&zone=x', '/dns-records/same/delete?account=a&zone=x'])('缺确认%s：CF0次、无成功审计或缓存变化', async path => {
    await seedRecord()
    const response = await post(path, { type: 'A', name: 'www', content: '192.0.2.1', ttl: '300' }, false)
    expect(await response.text()).toContain('需要二次确认')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(await query(env.DB, "SELECT result FROM audit WHERE result='ok'")).toHaveLength(0)
  })
  it.each([
    ['/dns-records?account=a&zone=x', { account: 'b' }], ['/dns-records/same/update?account=a&zone=x', { zone: 'y' }],
    ['/dns-records/same/delete?account=missing&zone=y', { account: 'missing', zone: 'y' }],
  ] as const)('三元伪造%s在CF前拒绝', async (path, values) => {
    await seedRecord()
    await post(path, { type: 'A', name: 'www', content: '192.0.2.1', ttl: '300', ...values })
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(await query(env.DB, "SELECT result FROM audit WHERE result='ok'")).toHaveLength(0)
    expect(await query(env.DB, 'SELECT record_id FROM dns_records')).toHaveLength(1)
  })
  it('写操作预算不足三次时不得先花掉Zone GET', async () => {
    await seedRecord()
    const configEnv = env as unknown as Record<string, unknown>, previous = configEnv.SUBREQUEST_BUDGET
    configEnv.SUBREQUEST_BUDGET = '2'
    try {
      const response = await post('/dns-records/same/update?account=a&zone=x', { type: 'A', name: 'www', content: '192.0.2.1', ttl: '300' })
      expect(vi.mocked(fetch)).not.toHaveBeenCalled()
      expect(await response.text()).toContain('请求 ID')
    } finally { configEnv.SUBREQUEST_BUDGET = previous }
  })
  it.each(['create', 'update', 'delete'])('跨账号Token实际Zone归属错配停止%s，不发业务写', async action => {
    await seedRecord()
    vi.stubGlobal('fetch', upstream(undefined, { owner: 'cf-b' }))
    const path = action === 'create' ? '/dns-records' : `/dns-records/same/${action}`
    const response = await post(`${path}?account=a&zone=x`, { type: 'A', name: 'www', content: '192.0.2.1', ttl: '300' })
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
    expect(await response.text()).toContain('请求 ID')
    expect(await query(env.DB, 'SELECT record_id FROM dns_records')).toEqual([{ record_id: 'same' }])
  })
  it.each(['comment', 'tags', 'settings', 'private_routing'])('编辑成功响应漏掉已提交高级字段%s不能丢弃旧缓存后宣称成功', async key => {
    const current = await seedRecord('a', 'x', { comment: 'fixture-comment', tags: ['fixture:tag'], settings: { ipv4_only: true }, private_routing: true })
    vi.stubGlobal('fetch', upstream(current, { responseFields: { [key]: undefined } }))
    const response = await post('/dns-records/same/update?account=a&zone=x', { type: 'A', name: 'changed', content: '192.0.2.1', ttl: '300' })
    expect(response.status).toBe(200)
    expect(await query(env.DB, 'SELECT name FROM dns_records')).toEqual([{ name: 'www.x.example.test' }])
    expect(await query(env.DB, "SELECT result FROM audit WHERE result='ok'")).toHaveLength(0)
  })
  it.each(['update', 'delete'])('记录GET错ID停止%s，不能继续写入', async action => {
    await seedRecord()
    vi.stubGlobal('fetch', upstream(undefined, { recordId: 'foreign' }))
    await post(`/dns-records/same/${action}?account=a&zone=x`, { type: 'A', name: 'www', content: '192.0.2.1', ttl: '300' })
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
    expect(await query(env.DB, "SELECT result FROM audit WHERE result='ok'")).toHaveLength(0)
  })
  it.each([{ type: 'SRV', content: null, data: { port: 443 } }, { meta: { auto_added: true } }])('官方未知/平台记录直接POST也不能写 %j', async fields => {
    const current = await seedRecord('a', 'x', fields)
    for (const action of ['update', 'delete']) {
      vi.stubGlobal('fetch', upstream(current))
      await post(`/dns-records/same/${action}?account=a&zone=x`, { type: 'A', name: 'www', content: '192.0.2.1', ttl: '300' })
      expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
      expect(vi.mocked(fetch).mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
    }
    expect(await query(env.DB, "SELECT result FROM audit WHERE result='ok'")).toEqual([])
  })
  it.each([{ type: 'TXT', content: 'fixture' }, { meta: { managed_by_apps: true } }])('实时类型/平台状态变化，拒绝编辑和删除 %j', async fields => {
    await seedRecord()
    vi.stubGlobal('fetch', upstream(rawRecord(fields)))
    await post('/dns-records/same/delete?account=a&zone=x')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
    expect(await query(env.DB, 'SELECT record_id FROM dns_records')).toHaveLength(1)
  })
  it.each([{}, null, { id: 'foreign' }])('删除返回缺失/错误ID %j 不能删缓存或递增版本', async deleteResult => {
    await seedRecord()
    vi.stubGlobal('fetch', upstream(undefined, { deleteResult }))
    await post('/dns-records/same/delete?account=a&zone=x')
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(3)
    expect(await query(env.DB, 'SELECT record_id FROM dns_records')).toHaveLength(1)
    expect(await query(env.DB, 'SELECT version FROM cache_versions')).toHaveLength(0)
  })
  it('失败编辑保留取消代理的表单意图，不从旧缓存重新勾选', async () => {
    await seedRecord('a', 'x', { proxied: true, proxiable: true, ttl: 1 })
    vi.stubGlobal('fetch', upstream(rawRecord({ proxied: true, ttl: 1 }), { owner: 'cf-b' }))
    const response = await post('/dns-records/same/update?account=a&zone=x', { type: 'A', name: 'www', content: '192.0.2.1', ttl: '300' })
    const html = await response.text()
    expect(html).not.toMatch(/name="proxied"[^>]*checked/)
    expect(html).toContain('请求 ID')
  })
  it('不支持类型和非法IPv4创建在CF前拒绝，失败给出手动重开且审计不含输入', async () => {
    for (const values of [{ type: 'SRV', content: 'fixture-private-dns-content' }, { type: 'A', content: '999.0.0.1' }]) {
      const response = await post('/dns-records?account=a&zone=x', { name: 'www', ttl: '300', ...values })
      const html = await response.text()
      expect(vi.mocked(fetch)).not.toHaveBeenCalled()
      expect(html).toContain('请求 ID')
      expect(html).toContain('/dns-records/new?account=a&amp;zone=x')
    }
    expect(JSON.stringify(await query(env.DB, 'SELECT * FROM audit'))).not.toContain('fixture-private-dns-content')
  })
  it('CF成功/D1失败不反向撤销，缓存/版本/成功审计回滚且页面明确失败', async () => {
    vi.stubGlobal('fetch', upstream())
    await exec(env.DB, "CREATE TRIGGER fixture_dns_reject BEFORE INSERT ON audit WHEN NEW.result='ok' BEGIN SELECT RAISE(ABORT, 'fixture-private-dns-content'); END")
    try {
      const response = await post('/dns-records?account=a&zone=x', { type: 'A', name: 'www', content: '192.0.2.1', ttl: '300' })
      expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
      expect(response.status).toBe(200)
      expect(await response.text()).toContain('CF已应用但本地审计未完成，请核实后再操作')
      expect(await query(env.DB, 'SELECT * FROM operation_state')).toEqual([])
      expect(await query(env.DB, 'SELECT record_id FROM dns_records')).toHaveLength(0)
      expect(await query(env.DB, 'SELECT version FROM cache_versions')).toHaveLength(0)
      expect(await query(env.DB, "SELECT result FROM audit WHERE result='ok'")).toHaveLength(0)
      expect(JSON.stringify(await query(env.DB, 'SELECT * FROM audit'))).not.toContain('fixture-private-dns-content')
    } finally { await exec(env.DB, 'DROP TRIGGER fixture_dns_reject') }
  })
  it.each([{ type: 'TXT', content: 'wrong-type' }, { name: 'outside.example.test' }, { content: '198.51.100.1' }, { ttl: 60 }, { proxied: true }])('创建返回与请求不一致 %j 不落缓存或成功审计', async responseFields => {
    vi.stubGlobal('fetch', upstream(undefined, { responseFields }))
    const response = await post('/dns-records?account=a&zone=x', { type: 'A', name: 'www', content: '192.0.2.1', ttl: '300' })
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2)
    expect(response.status).toBe(200)
    expect(await query(env.DB, 'SELECT record_id FROM dns_records')).toHaveLength(0)
    expect(await query(env.DB, "SELECT result FROM audit WHERE result='ok'")).toHaveLength(0)
  })
  it('声明的手动响应预算必须足够完成实际DNS页面全部只读模型', async () => {
    const db = withD1Budget(env.DB, new Budget(SYNC_LIMITS.manualResponseD1))
    const renderModels = async () => {
      await loadWorkspaceZone(db, 'a', 'x')
      await loadWorkspaceAccounts(db, 'a')
      await listWorkspaceDnsRecords(db, { accountId: 'a', zoneId: 'x' })
      await readWorkspaceOperations(db, ['a'], ['dns-records'], 'x')
      await readActiveSyncRun(db, 'syncDnsRecords', { accountId: 'a', zoneId: 'x' })
    }
    await expect(renderModels()).resolves.toBeUndefined()
  })
  it('DNS停用不续跑，历史页面保留真实scope和截止', async () => {
    await exec(env.DB, `INSERT INTO sync_runs (id, task, scope_key, status, cursor, next_attempt_at)
      VALUES ('dns-waiting', 'syncDnsRecords', '["a","x"]', 'partial', ?, '2099-01-01T00:00:00Z')`, JSON.stringify(createSyncCursor(['a'])))
    const response = await worker.fetch(new Request('https://dns-workspace.example.test/dns-records/sync?account=a&zone=x', { method: 'POST', headers: { cookie, origin: 'https://dns-workspace.example.test' }, body: new URLSearchParams({ account: 'a', zone: 'x' }) }), env, createExecutionContext())
    expect(response.status).toBe(410)
    expect(await response.text()).toContain('同步已停用')
    const html = await (await get('/sync-runs?account=a')).text()
    expect(html).toContain('2099-01-01 08:00:00')
    expect(html).not.toContain('2099-01-01T00:00:00Z')
    expect(html).not.toContain('已排队')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(await query(env.DB, 'SELECT id FROM sync_runs')).toEqual([{ id: 'dns-waiting' }])
  })
  it.each([
    SYNC_LIMITS.startD1 + SYNC_LIMITS.pageD1 + SYNC_LIMITS.finishD1 + SYNC_LIMITS.manualResponseD1 - 1,
    SYNC_LIMITS.startD1 + SYNC_LIMITS.pageD1 + SYNC_LIMITS.finishD1 + SYNC_LIMITS.manualResponseD1,
  ])('低D1额度%s历史调度保留响应预算，不越界补查询', async limit => {
    const configEnv = env as unknown as Record<string, unknown>, previous = configEnv.D1_QUERY_BUDGET
    configEnv.D1_QUERY_BUDGET = String(limit)
    vi.stubGlobal('fetch', vi.fn(async url => new URL(String(url)).pathname.endsWith('/dns_records') ? cf([]) : cf({ id: 'x', name: 'x.example.test', account: { id: 'cf-a' } })))
    const ctx = createExecutionContext()
    try {
      const deps = legacySyncDeps(env.DB, await getEncKey(env.DB, passphrase), 'dns-records', 2, limit)
      const state = await deps.scheduleSync(ctx, { accountId: 'a', zoneId: 'x' })
      const minimum = SYNC_LIMITS.startD1 + SYNC_LIMITS.pageD1 + SYNC_LIMITS.finishD1 + SYNC_LIMITS.manualResponseD1
      expect(state).toBe(limit < minimum ? 'budget_insufficient' : 'queued')
      if (limit < minimum) expect(vi.mocked(fetch)).not.toHaveBeenCalled()
      await waitOnExecutionContext(ctx)
      expect(await query(env.DB, 'SELECT name FROM sync_locks')).toHaveLength(0)
      expect(await query(env.DB, "SELECT result FROM operation_state WHERE stage='local'")).toHaveLength(0)
    } finally { if (previous === undefined) delete configEnv.D1_QUERY_BUDGET; else configEnv.D1_QUERY_BUDGET = previous }
  })
  it('历史DNS同步算法仍可达终态，但资源SSR只展示本次实时证据', async () => {
    const ctx = createExecutionContext()
    vi.stubGlobal('fetch', vi.fn(async url => new URL(String(url)).pathname.endsWith('/dns_records') ? cf([]) : cf({ id: 'x', name: 'x.example.test', account: { id: 'cf-a' } })))
    const deps = legacySyncDeps(env.DB, await getEncKey(env.DB, passphrase), 'dns-records')
    expect(await deps.scheduleSync(ctx, { accountId: 'a', zoneId: 'x' })).toBe('queued')
    await waitOnExecutionContext(ctx)
    expect(await query(env.DB, 'SELECT scope_key, status FROM sync_runs')).toEqual([{ scope_key: '["a","x"]', status: 'ok' }])
    expect(await (await get()).text()).toContain('当前凭据可见范围')
  })
})
