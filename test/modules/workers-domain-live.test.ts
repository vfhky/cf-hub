import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { env } from 'cloudflare:test'
import { query, exec } from '../../src/db/client'
import { setupLiveWorkspace, type LiveWorkspace } from '../helpers/live-workspace'

const cf = (result: unknown, info?: unknown) => Response.json({ success: true, result, ...(info === undefined ? {} : { result_info: info }) })
const domain = (id = 'binding', hostname = 'app.x.example.test', extra: Record<string, unknown> = {}) => ({ id, hostname, service: 'fixture-worker', zone_id: 'x', zone_name: 'x.example.test', enabled: true, ...extra })
let w: LiveWorkspace, domains: unknown, info: unknown, owner: string, writeFields: Record<string, unknown>
let calls: { url: URL; method: string; payload?: Record<string, unknown> }[]
beforeEach(async () => {
  w = await setupLiveWorkspace(); domains = [domain()]; info = undefined; owner = 'cf-a'; writeFields = {}; calls = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET'
    const payload = init?.body === undefined ? undefined : JSON.parse(String(init.body)) as Record<string, unknown>
    calls.push({ url, method, payload })
    if (url.pathname === '/client/v4/zones/x') return cf({ id: 'x', name: 'x.example.test', account: { id: owner } })
    if (url.pathname === '/client/v4/zones') return cf([{ id: 'x', name: 'x.example.test', account: { id: owner } }])
    if (method === 'PUT') return cf({ ...domain(), ...payload, ...writeFields })
    if (method === 'DELETE') return cf({ id: 'binding', ...writeFields })
    return cf(domains, info)
  }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
const input = { account: 'a', zone: 'x', domain: 'app.x.example.test', worker_name: 'fixture-worker' }
const target = { account: 'a', domain_id: 'binding' }

describe('Workers SinglePage实时读取', () => {
  it('无缓存也能展示官方资源，表单携带官方Domain ID，GET不持久化', async () => {
    const html = await (await w.get('/worker-domains?account=a')).text()
    expect(html).toContain('app.x.example.test'); expect(html).toContain('name="domain_id" value="binding"')
    expect(calls).toHaveLength(1); expect(calls[0]?.url.pathname).toBe('/client/v4/accounts/cf-a/workers/domains')
    expect(calls[0]?.url.search).toBe('')
    for (const table of ['zones', 'worker_domains', 'operation_state', 'audit']) expect(await query(env.DB, `SELECT * FROM ${table}`)).toEqual([])
  })
  it('无账号明确选择，本地非法账号零CF', async () => {
    expect(await (await w.get('/worker-domains')).text()).toContain('请先选择账号')
    expect((await w.get('/worker-domains?account=missing')).status).toBe(404)
    expect(calls).toEqual([])
  })
  it.each([51, 101])('完整%s条先排序筛选再50条分页，不发offset参数', async size => {
    domains = Array.from({ length: size }, (_, i) => domain(`d${i}`, `n${String(i).padStart(3, '0')}.x.example.test`, { enabled: i % 2 === 0 })).reverse()
    const first = await (await w.get('/worker-domains?account=a')).text()
    expect((first.match(/<tr>/g) ?? []).length - 1).toBe(50); expect(first).toContain('n000.x.example.test'); expect(first).not.toContain('n050.x.example.test')
    const last = await (await w.get(`/worker-domains?account=a&page=${Math.ceil(size / 50)}`)).text()
    expect((last.match(/<tr>/g) ?? []).length - 1).toBe(1)
    const filtered = await (await w.get('/worker-domains?account=a&q=n050&status=enabled')).text()
    expect(filtered).toContain('n050.x.example.test'); expect(filtered).not.toContain('n000.x.example.test')
    expect(calls.every(call => call.url.search === '')).toBe(true)
  })
  it('超界页根据当前完整集合末页展示，不请求另一页', async () => {
    const html = await (await w.get('/worker-domains?account=a&page=999')).text()
    expect(html).toContain('app.x.example.test'); expect(calls).toHaveLength(1)
  })
  it.each([{ result: {} }, { result: [domain(), domain()] }, { result: [domain(), domain('other')] }, { result: [domain(), domain('binding', 'other.x.example.test')] }, { result: [domain()], info: { total_count: 2 } }, { result: [domain()], info: { total_pages: 2 } }, { result: [domain()], info: { page: 2 } }, { result: [domain()], info: { cursor: 'next' } }, { result: [domain()], info: { count: -1 } }])('畸形/重复/不完整SinglePage不伪装成功或空集合：%j', async fixture => {
    domains = fixture.result; info = fixture.info
    const html = await (await w.get('/worker-domains?account=a')).text()
    expect(html).toContain('响应校验失败'); expect(html).not.toContain('还没有匹配的自定义域'); expect(html).toContain('数量未知')
  })
  it.each([{ enabled: false, expected: 'disabled' }, { enabled: undefined, expected: 'unknown' }])('enabled状态%s不虚构证书状态', async ({ enabled, expected }) => {
    domains = [domain('binding', 'app.x.example.test', { enabled })]
    const html = await (await w.get('/worker-domains?account=a')).text()
    expect(html).toContain(expected); expect(html).not.toContain('证书已生效')
  })
  it('新建页选账号后只读取官方Zone当前页，选项值为ID', async () => {
    const html = await (await w.get('/worker-domains/new?account=a&q=example&page=1')).text()
    expect(html).toContain('<select'); expect(html).toContain('name="zone"'); expect(html).toContain('value="x"'); expect(html).toContain('x.example.test')
    expect(calls).toHaveLength(1); expect(calls[0]?.url.searchParams.get('account.id')).toBe('cf-a')
    expect(calls[0]?.url.searchParams.get('name')).toBe('contains:example'); expect(calls[0]?.url.searchParams.get('per_page')).toBe('50')
    calls = []; await w.get('/worker-domains/new'); expect(calls).toEqual([])
  })
})

describe('Workers实时归属与安全写入', () => {
  it('无缓存创建：Zone GET后PUT，仅审计与写入证据', async () => {
    const res = await w.post('/worker-domains?account=a', input)
    expect(res.status).toBe(302); expect(res.headers.get('location')).toBe('/worker-domains?account=a')
    expect(calls.map(call => call.method)).toEqual(['GET', 'PUT'])
    expect(calls[1]?.payload).toEqual({ hostname: input.domain, service: input.worker_name, zone_id: 'x' })
    expect(calls[1]?.url.pathname).toBe('/client/v4/accounts/cf-a/workers/domains')
    for (const table of ['zones', 'worker_domains', 'cache_versions']) expect(await query(env.DB, `SELECT * FROM ${table}`)).toEqual([])
    expect(await query(env.DB, 'SELECT account, action, result FROM audit')).toEqual([{ account: 'a', action: 'worker_domain.create', result: 'ok' }])
  })
  it('changed_worker_domain_id_is_not_deleted：陈旧确认ID不能删除新的绑定', async () => {
    domains = [domain('new-binding')]
    await w.post('/worker-domains/app.x.example.test/delete?account=a', { ...target, domain_id: 'old-binding' })
    expect(calls.map(call => call.method)).toEqual(['GET'])
    expect(await query(env.DB, "SELECT * FROM audit WHERE result='ok'")).toEqual([])
  })
  it('无缓存删除以当前hostname+ID定位，官方路径不用hostname或本地账号ID', async () => {
    const res = await w.post('/worker-domains/app.x.example.test/delete?account=a', target)
    expect(res.status).toBe(302); expect(calls.map(call => call.method)).toEqual(['GET', 'DELETE'])
    expect(calls[1]?.url.pathname).toBe('/client/v4/accounts/cf-a/workers/domains/binding')
    expect(await query(env.DB, 'SELECT account, action, result FROM audit')).toEqual([{ account: 'a', action: 'worker_domain.delete', result: 'ok' }])
    expect(await query(env.DB, 'SELECT * FROM worker_domains')).toEqual([])
  })
  it('旧资源与权限探测不被创建/删除改写', async () => {
    await exec(env.DB, "INSERT INTO worker_domains (account_id,domain,domain_id,worker_name,status) VALUES ('a','app.x.example.test','old-binding','old-worker','unknown')")
    await exec(env.DB, "UPDATE accounts SET scopes='missing:Workers Scripts:Write' WHERE id='a'")
    await w.post('/worker-domains?account=a', input)
    await w.post('/worker-domains/app.x.example.test/delete?account=a', target)
    expect(await query(env.DB, 'SELECT domain_id,worker_name FROM worker_domains')).toEqual([{ domain_id: 'old-binding', worker_name: 'old-worker' }])
    expect(await query(env.DB, "SELECT scopes FROM accounts WHERE id='a'")).toEqual([{ scopes: 'missing:Workers Scripts:Write' }])
    expect(await query(env.DB, 'SELECT * FROM cache_versions')).toEqual([])
  })
  it('Zone归属错仅允许必要GET，不PUT且不回显上游', async () => {
    owner = 'cf-b'
    const html = await (await w.post('/worker-domains?account=a', input)).text()
    expect(calls.map(call => call.method)).toEqual(['GET']); expect(html).toContain('请求 ID')
    expect(await query(env.DB, "SELECT * FROM audit WHERE result='ok'")).toEqual([])
  })
  it.each([{ domain: 'bad..name' }, { domain: 'https://app.x.example.test' }, { domain: '' }, { worker_name: '' }, { zone: '' }, { account: 'missing' }, { account: 'b' }])('非法本地创建字段/URL不一致零CF：%j', async extra => {
    await w.post('/worker-domains?account=a', { ...input, ...extra }); expect(calls).toEqual([])
  })
  it.each([{ domain_id: '' }, { account: 'missing' }, { account: 'b' }])('非法本地删除目标零CF：%j', async extra => {
    await w.post('/worker-domains/app.x.example.test/delete?account=a', { ...target, ...extra }); expect(calls).toEqual([])
  })
  it('缺确认创建和删除均零CF，失败页不补列表', async () => {
    for (const [path, fields] of [['/worker-domains?account=a', input], ['/worker-domains/app.x.example.test/delete?account=a', target]] as const) {
      const html = await (await w.post(path, fields, false)).text()
      expect(html).toContain('需要二次确认'); expect(calls).toEqual([])
    }
  })
  it.each([{ id: '' }, { hostname: 'other.x.example.test' }, { service: 'other-worker' }, { zone_id: 'y' }])('创建响应不一致不记成功：%j', async extra => {
    writeFields = extra
    const res = await w.post('/worker-domains?account=a', input)
    expect(res.status).toBe(200); expect(calls.map(call => call.method)).toEqual(['GET', 'PUT'])
    expect(await query(env.DB, "SELECT * FROM audit WHERE result='ok'")).toEqual([])
  })
  it('删除响应ID不符不能记成功', async () => {
    writeFields = { id: 'other' }
    const res = await w.post('/worker-domains/app.x.example.test/delete?account=a', target)
    expect(res.status).toBe(200); expect(calls.map(call => call.method)).toEqual(['GET', 'DELETE'])
    expect(await query(env.DB, "SELECT * FROM audit WHERE result='ok'")).toEqual([])
  })
  it('预留两次CF额度，不足时不能先读目标', async () => {
    const config = env as unknown as Record<string, unknown>, previous = config.SUBREQUEST_BUDGET
    config.SUBREQUEST_BUDGET = '1'
    try { await w.post('/worker-domains?account=a', input); expect(calls).toEqual([]) }
    finally { if (previous === undefined) delete config.SUBREQUEST_BUDGET; else config.SUBREQUEST_BUDGET = previous }
  })
})
