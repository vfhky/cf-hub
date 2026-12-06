/** 真实Worker/会话/D1，仅官方CF出口离线替身；旧资源表不是目标真相源。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { env } from 'cloudflare:test'
import { exec, query } from '../../src/db/client'
import { setupLiveWorkspace, type LiveWorkspace } from '../helpers/live-workspace'

const zone = (id = 'x', account = 'cf-a') => ({ id, name: `${id}.example.test`, account: { id: account }, status: 'active', paused: false, name_servers: ['ns.example.test'] })
const response = (result: unknown, result_info?: unknown) => Response.json({ success: true, result, ...(result_info === undefined ? {} : { result_info }) })
let w: LiveWorkspace
let calls: { path: string; params: URLSearchParams; method: string; body?: string }[]
let upstream: (url: URL, init?: RequestInit) => Response | Promise<Response>
beforeEach(async () => {
  w = await setupLiveWorkspace(); calls = []
  upstream = url => url.pathname === '/client/v4/zones' ? response([zone()]) : response(zone())
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push({ path: url.pathname, params: url.searchParams, method: init?.method ?? 'GET', body: init?.body === undefined ? undefined : String(init.body) })
    return upstream(url, init)
  }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

async function assertNoSuccess() {
  expect(await query(env.DB, "SELECT action FROM audit WHERE result='ok'")).toEqual([])
  expect(calls.filter(call => call.method !== 'GET')).toEqual([])
}

describe('Zone实时只读与分页', () => {
  it('zone_live_without_cached_row：空缓存合法官方资源直接展示且不持久化读取', async () => {
    const res = await w.get('/zones?account=a')
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('x.example.test'); expect(html).toContain('ns.example.test')
    expect(html).toContain('实时读取'); expect(html).not.toContain('先选择账号并同步')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.params.get('account.id')).toBe('cf-a')
    expect(calls[0]?.params.get('per_page')).toBe('50')
    for (const table of ['zones', 'operation_state', 'cache_versions', 'audit']) expect(await query(env.DB, `SELECT * FROM ${table}`)).toEqual([])
  })
  it('无账号不默认第一个、不发CF，提供明确选择入口', async () => {
    const html = await (await w.get('/zones')).text()
    expect(html).toContain('请选择账号'); expect(html).not.toContain('x.example.test'); expect(calls).toEqual([])
  })
  it.each(['/zones?account=missing', '/zones/x', '/zones/x?account=missing'])('本地上下文非法CF零调用：%s', async path => {
    expect((await w.get(path)).status).toBe(404); expect(calls).toEqual([])
  })
  it('名称包含使用已核实官方name=contains:值，不本地筛选或使用通用search', async () => {
    // 官方cloudflare/api-schemas openapi.yaml：/zones.get name示例 contains:.org。
    upstream = () => response([zone()], { page: 1, per_page: 50, count: 1, total_count: 500, total_pages: 10 })
    const html = await (await w.get('/zones?account=a&q=x%26%3A.org&status=active')).text()
    expect(calls[0]?.params.get('name')).toBe('contains:x&:.org')
    expect(calls[0]?.params.get('status')).toBe('active')
    expect(calls[0]?.params.has('search')).toBe(false)
    expect(html).toContain('总数未知'); expect(html).not.toContain('共 500 条')
    expect(html).not.toContain('下一页')
  })
  it('51条资源只查询当前页，原生翻页保留账号', async () => {
    upstream = url => {
      const page = Number(url.searchParams.get('page'))
      return response(page === 1 ? Array.from({ length: 50 }, (_, i) => zone(`x${i}`)) : [zone('last')], { page, per_page: 50, count: page === 1 ? 50 : 1, total_count: 51, total_pages: 2 })
    }
    const first = await (await w.get('/zones?account=a')).text()
    expect(first).toContain('下一页'); expect(first).toContain('account=a&amp;page=2')
    expect(first).not.toContain('last.example.test'); expect(calls).toHaveLength(1)
    const last = await (await w.get('/zones?account=a&page=2')).text()
    expect(last).toContain('last.example.test'); expect(last).not.toContain('下一页'); expect(calls).toHaveLength(2)
  })
  it.each([true, false])('可信超界最多重查末页一次（有total_count=%s）', async withTotal => {
    upstream = url => {
      const page = Number(url.searchParams.get('page'))
      return response(page === 2 ? [zone('last')] : [], { page, per_page: 50, count: page === 2 ? 1 : 0, total_pages: 2, ...(withTotal ? { total_count: 51 } : {}) })
    }
    const html = await (await w.get('/zones?account=a&page=999999')).text()
    expect(calls.map(call => call.params.get('page'))).toEqual(['999999', '2'])
    expect(html).toContain('last.example.test'); expect(html).toContain('第 2 页')
  })
  it('重查时再次变化不继续扫描或假报空全集', async () => {
    upstream = url => response([], { page: Number(url.searchParams.get('page')), per_page: 50, count: 0, total_count: 0, total_pages: 0 })
    let n = 0
    upstream = url => response([], { page: Number(url.searchParams.get('page')), per_page: 50, count: 0, total_count: n++ === 0 ? 51 : 0, total_pages: n === 1 ? 2 : 0 })
    const html = await (await w.get('/zones?account=a&page=99')).text()
    expect(calls).toHaveLength(2); expect(html).toContain('此页无结果或数据已变更'); expect(html).toContain('回首页')
  })
  it('无可信末页不自动重查，提供回首页', async () => {
    upstream = () => response([])
    const html = await (await w.get('/zones?account=a&page=99')).text()
    expect(calls).toHaveLength(1); expect(html).toContain('回首页'); expect(html).toContain('总数未知')
  })
  it.each([response([zone('x', 'cf-b')]), response([{ ...zone(), account: undefined }]), response([zone(), zone()]), response({})])('归属、重复ID或非列表响应拒绝而不展示假空数据', async reply => {
    upstream = () => reply.clone()
    const html = await (await w.get('/zones?account=a')).text()
    expect(html).toContain('响应校验失败'); expect(html).not.toContain('x.example.test'); expect(html).not.toContain('还没有匹配')
  })
  it.each([401, 403, 429, 502])('失败状态%s数量未知、不回显上游内容、不落读取状态', async status => {
    upstream = () => Response.json({ success: false, errors: [{ message: 'upstream-secret-canary' }] }, { status })
    const html = await (await w.get('/zones?account=a')).text()
    expect(html).toContain('读取失败'); expect(html).not.toContain('upstream-secret-canary'); expect(html).not.toContain('共 0 条')
    expect(await query(env.DB, 'SELECT * FROM operation_state')).toEqual([])
  })
  it('详情只读官方资源，暂停状态未知不会渲染错误写按钮', async () => {
    upstream = () => response({ ...zone(), paused: undefined, status: undefined, name_servers: undefined })
    const html = await (await w.get('/zones/x?account=a')).text()
    expect(html).toContain('未知'); expect(html).not.toContain('action="/zones/x/pause'); expect(html).not.toContain('先同步')
    expect(await query(env.DB, 'SELECT * FROM zones')).toEqual([])
  })
  it.each([zone('other'), { ...zone(), account: undefined }, zone('x', 'cf-b')])('详情严格官方ID与账号，不展示其他资源：%j', async value => {
    upstream = () => response(value)
    const html = await (await w.get('/zones/x?account=a')).text()
    expect(html).toContain('响应校验失败'); expect(html).not.toContain('x.example.test')
  })
})

describe('无缓存Zone安全写', () => {
  it.each([
    ['/zones', { account: 'missing', name: 'new.example.test' }],
    ['/zones', { account: 'a', name: '' }],
    ['/zones?account=b', { account: 'a', name: 'new.example.test' }],
    ['/zones/x/pause?account=b', { account: 'a' }],
    ['/zones/x/delete?account=b', { account: 'a', confirm_name: 'x.example.test' }],
  ] as const)('本地输入错误%s不发任何CF包括失败渲染', async (path, fields) => {
    const html = await (await w.post(path, fields)).text()
    expect(html).toContain('error'); expect(calls).toEqual([]); await assertNoSuccess()
  })
  it.each(['/zones', '/zones/x/pause', '/zones/x/delete'])('确认失败%s所有CF零调用', async path => {
    const html = await (await w.post(path, { account: 'a', name: 'new.example.test', confirm_name: 'x.example.test' }, false)).text()
    expect(html).toContain('需要二次确认'); expect(calls).toEqual([])
  })
  it.each([zone('x', 'cf-b'), { ...zone(), account: undefined }])('官方归属无法证明，不发PATCH或DELETE：%j', async value => {
    upstream = () => response(value)
    for (const action of ['pause', 'delete']) {
      calls = []
      await w.post(`/zones/x/${action}?account=a`, { account: 'a', confirm_name: 'x.example.test' })
      expect(calls).toHaveLength(1); await assertNoSuccess()
    }
  })
  it('删除确认名与当前官方名称不同只定位1次GET，不使用旧名称放行', async () => {
    await exec(env.DB, "INSERT INTO zones (account_id, zone_id, name, status) VALUES ('a','x','old.example.test','active')")
    const html = await (await w.post('/zones/x/delete?account=a', { account: 'a', confirm_name: 'old.example.test' })).text()
    expect(html).toContain('名称确认不匹配'); expect(calls).toHaveLength(1); await assertNoSuccess()
  })
  it.each(['pause', 'resume', 'delete', 'create'])('成功%s仅审计和写证据，不写旧资源或缓存版本', async action => {
    await exec(env.DB, "INSERT INTO zones (account_id, zone_id, name, status, paused) VALUES ('a','x','stale.example.test','moved',0)")
    const before = await query(env.DB, 'SELECT * FROM zones')
    upstream = (_url, init) => response(init?.method === 'DELETE' ? { id: 'x' } : { ...zone(), ...(init?.method === 'PATCH' ? { paused: action === 'pause' } : {}) })
    const path = action === 'create' ? '/zones?account=a' : `/zones/x/${action}?account=a`
    const res = await w.post(path, { account: 'a', name: 'x.example.test', confirm_name: 'x.example.test', return: 'https://outside.example.test' })
    expect(res.status).toBe(302); expect(res.headers.get('location')).toBe('/zones?account=a')
    expect(calls.map(call => call.method)).toEqual(action === 'create' ? ['POST'] : ['GET', action === 'delete' ? 'DELETE' : 'PATCH'])
    expect(await query(env.DB, 'SELECT * FROM zones')).toEqual(before)
    expect(await query(env.DB, 'SELECT * FROM cache_versions')).toEqual([])
    expect(await query(env.DB, 'SELECT action, result, account FROM audit')).toEqual([{ action: `zone.${action}`, result: 'ok', account: 'a' }])
    expect(await query(env.DB, "SELECT operation, result FROM operation_state WHERE module='zone'")).toEqual([{ operation: 'write', result: 'ok' }])
  })
  it.each([{ ...zone(), id: 'wrong' }, { ...zone(), paused: false }, { id: 'x' }])('暂停写响应未验证不记成功：%j', async value => {
    upstream = (_url, init) => response(init?.method === 'GET' ? zone() : value)
    const res = await w.post('/zones/x/pause?account=a', { account: 'a' })
    expect(res.status).toBe(200); expect(await res.text()).toContain('变更失败')
    expect(calls.map(call => call.method)).toEqual(['GET', 'PATCH'])
    expect(await query(env.DB, "SELECT * FROM audit WHERE result='ok'")).toEqual([])
  })
  it('预留读取及写入预算，不在写前半途耗尽', async () => {
    const config = env as unknown as Record<string, unknown>, previous = config.SUBREQUEST_BUDGET
    config.SUBREQUEST_BUDGET = '1'
    try {
      await w.post('/zones/x/pause?account=a', { account: 'a' })
      expect(calls).toEqual([]); await assertNoSuccess()
    } finally { if (previous === undefined) delete config.SUBREQUEST_BUDGET; else config.SUBREQUEST_BUDGET = previous }
  })
})
