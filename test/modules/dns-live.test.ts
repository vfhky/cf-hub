/** 实时DNS端到端：无资源播种，仅CF外部请求离线替身。 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { env } from 'cloudflare:test'
import { query, exec } from '../../src/db/client'
import { setupLiveWorkspace, type LiveWorkspace } from '../helpers/live-workspace'

const types: readonly Record<string, string>[] = [
  { type: 'A', content: '192.0.2.1' }, { type: 'AAAA', content: '2001:db8::1' },
  { type: 'CNAME', content: 'target.example.test' }, { type: 'MX', content: 'mail.example.test', priority: '10' },
  { type: 'TXT', content: '  "fixture text"  ' },
] as const
const rawRecord = (fields: Record<string, unknown> = {}) => ({ id: 'same', type: 'A', name: 'www.x.example.test', content: '192.0.2.1', ttl: 300, proxied: false, proxiable: true, meta: {}, ...fields })
const cf = (result: unknown, result_info?: unknown) => Response.json({ success: true, result, ...(result_info === undefined ? {} : { result_info }) })
let w: LiveWorkspace, current: ReturnType<typeof rawRecord>
let calls: { url: URL; method: string; payload?: Record<string, unknown> }[]
let owner: string, listInfo: unknown, writtenFields: Record<string, unknown>, records: unknown[]
function upstream() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET'
    const payload = init?.body === undefined ? undefined : JSON.parse(String(init.body)) as Record<string, unknown>
    calls.push({ url, method, payload })
    if (url.pathname === '/client/v4/zones/x') return cf({ id: 'x', name: 'x.example.test', status: 'active', paused: false, account: { id: owner } })
    if (method === 'DELETE') return cf({ id: 'same', ...writtenFields })
    if (method !== 'GET') return cf({ ...current, ...payload, id: method === 'POST' ? 'created' : current.id, ...writtenFields })
    return url.pathname.endsWith('/dns_records') ? cf(records, listInfo) : cf(current)
  })
}
beforeEach(async () => {
  w = await setupLiveWorkspace(); current = rawRecord(); records = [current]; calls = []
  owner = 'cf-a'; listInfo = undefined; writtenFields = {}
  vi.stubGlobal('fetch', upstream())
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
function fields(type = current.type) { return { account: 'a', zone: 'x', expected_type: type, expected_name: 'www.x.example.test' } }

describe('实时DNS读取、筛选、单Zone计数', () => {
  it('dns_form_and_record_do_not_require_cache：空缓存详情/编辑/删除确认可用', async () => {
    for (const suffix of ['', '/edit', '/delete-confirm']) {
      const res = await w.get(`/dns-records/same${suffix}?account=a&zone=x`)
      expect(res.status).toBe(200); expect(await res.text()).toContain('www.x.example.test')
    }
    expect(calls.map(call => call.method)).toEqual(Array(6).fill('GET'))
    expect(await query(env.DB, 'SELECT record_id FROM dns_records')).toEqual([])
  })
  it('新建表单仅读取官方Zone，MX与TXT无JS字段完整', async () => {
    for (const type of ['MX', 'TXT']) {
      const html = await (await w.get(`/dns-records/new?account=a&zone=x&type=${type}`)).text()
      expect(html).toContain(`name="type" value="${type}"`)
      expect(html.includes('name="priority"')).toBe(type === 'MX')
      if (type === 'TXT') expect(html).not.toMatch(/<textarea[^>]*required/)
    }
    expect(calls).toHaveLength(2); expect(calls.every(call => call.url.pathname === '/client/v4/zones/x')).toBe(true)
  })
  it('缺Zone重定向统一选择入口，仅保留合法账号/页码，不保留DNS筛选', async () => {
    const res = await w.get('/dns-records?account=a&page=2&q=stale&type=A')
    expect(res.status).toBe(302); expect(res.headers.get('location')).toBe('/zones?account=a&page=2'); expect(calls).toEqual([])
    expect((await w.get('/dns-records?account=missing')).status).toBe(404)
    expect((await w.get('/dns-records?zone=x')).status).toBe(404)
  })
  it('名称包含用name.contains，类型独立；过滤元信息不当作筛选总数', async () => {
    listInfo = { page: 1, per_page: 50, count: 1, total_count: 500, total_pages: 10 }
    const html = await (await w.get('/dns-records?account=a&zone=x&q=www&type=A')).text()
    expect(calls[1]?.url.searchParams.get('name.contains')).toBe('www')
    expect(calls[1]?.url.searchParams.get('type')).toBe('A')
    expect(calls[1]?.url.searchParams.has('search')).toBe(false)
    expect(html).toContain('总数未知'); expect(html).not.toContain('共 500 条'); expect(html).not.toContain('下一页')
  })
  it.each([undefined, { page: 1, per_page: 1, count: 1, total_count: 14 }, { page: 1, per_page: 1, count: 0, total_count: 0 }])('count静态路由只读Zone及无筛选小页，不落状态：%j', async info => {
    listInfo = info
    if (info?.total_count === 0) records = []
    const res = await w.get('/dns-records/count?account=a&zone=x&q=ignored&type=TXT', 'json')
    expect(res.headers.get('content-type')).toContain('application/json')
    const body = await res.json()
    expect(body).toMatchObject({ accountId: 'a', result: { status: 'ok', source: 'live', data: { zoneId: 'x', count: info?.total_count ?? null } } })
    expect(calls).toHaveLength(2)
    expect(calls[1]?.url.pathname).toBe('/client/v4/zones/x/dns_records')
    expect([...calls[1]!.url.searchParams.entries()]).toEqual([['page', '1'], ['per_page', '1']])
    expect(res.headers.get('cache-control')).toBe('no-store'); expect(res.headers.get('vary')).toContain('Accept')
    for (const table of ['dns_records', 'operation_state', 'audit']) expect(await query(env.DB, `SELECT * FROM ${table}`)).toEqual([])
  })
  it('无JS计数SSR使用相同能力，未知不标0', async () => {
    const html = await (await w.get('/dns-records/count?account=a&zone=x')).text()
    expect(html).toContain('数量未知'); expect(html).not.toContain('共 0 条'); expect(calls).toHaveLength(2)
  })
  it('归属不匹配不读取DNS或回显上游资源', async () => {
    owner = 'cf-b'
    const html = await (await w.get('/dns-records?account=a&zone=x')).text()
    expect(html).toContain('响应校验失败'); expect(html).not.toContain('www.x.example.test'); expect(calls).toHaveLength(1)
  })
  it.each([{ rows: [rawRecord(), rawRecord()] }, { rows: [{}] }])('重复ID或畸形记录不能变成成功空列表', async ({ rows }) => {
    records = rows
    const html = await (await w.get('/dns-records?account=a&zone=x')).text()
    expect(html).toContain('响应校验失败'); expect(html).not.toContain('没有匹配的DNS记录')
  })
  it.each([{ type: 'SRV', content: null, data: { target: '<script>bad</script>' } }, { locked: true }, { settings: { future_flag: true } }])('不可无损写入记录仍可查看但无编辑或删除操作：%j', async extra => {
    current = rawRecord(extra)
    const html = await (await w.get('/dns-records/same?account=a&zone=x')).text()
    expect(html).toContain('仅支持只读'); expect(html).not.toContain('/same/edit'); expect(html).not.toContain('/same/delete-confirm'); expect(html).not.toContain('<script>bad')
  })
})

describe('无缓存DNS严格业务写', () => {
  for (const action of ['update', 'delete'] as const) it.each(types)(`comment为null的${action} $type可写，不发送null注释`, async input => {
    current = rawRecord({ ...input, priority: input.type === 'MX' ? Number(input.priority) : undefined,
      proxiable: ['A', 'AAAA', 'CNAME'].includes(input.type), comment: null, tags: [], settings: {}, meta: {} })
    const html = await (await w.get('/dns-records/same/edit?account=a&zone=x')).text()
    expect(html).toContain('确认保存')
    calls = []
    const res = await w.post(`/dns-records/same/${action}?account=a&zone=x`, { ...fields(input.type), ...input, name: 'www', ttl: '300' })
    expect(res.status).toBe(302)
    expect(calls.map(call => call.method)).toEqual(['GET', 'GET', action === 'update' ? 'PATCH' : 'DELETE'])
    if (action === 'update') {
      expect(calls[2]?.payload).not.toHaveProperty('comment')
      expect(calls[2]?.payload).toMatchObject({ tags: [], settings: {} })
    }
    expect(await query(env.DB, 'SELECT action, result FROM audit')).toEqual([{ action: `dns_record.${action}`, result: 'ok' }])
    expect(await query(env.DB, 'SELECT * FROM dns_records')).toEqual([])
  })
  for (const action of ['create', 'update', 'delete'] as const) it.each(types)(`${action} $type 保留业务校验与高级字段，只落审计和写证据`, async input => {
    current = rawRecord({ ...input, priority: input.type === 'MX' ? 10 : undefined, comment: 'live-comment', tags: ['live:tag'], settings: { ipv4_only: true }, ...(['A', 'AAAA'].includes(input.type) ? { private_routing: true } : {}) })
    const res = await w.post(`/dns-records${action === 'create' ? '' : `/same/${action}`}?account=a&zone=x`, { ...fields(input.type), ...input, name: 'www', ttl: '300' })
    expect(res.status, JSON.stringify({ notice: /<div class="error">([^<]*)/.exec(await res.clone().text())?.[1], methods: calls.map(call => call.method), audit: await query(env.DB, 'SELECT action, result FROM audit') })).toBe(302); expect(res.headers.get('location')).toBe('/dns-records?account=a&zone=x')
    expect(calls.map(call => call.method)).toEqual(action === 'create' ? ['GET', 'POST'] : ['GET', 'GET', action === 'update' ? 'PATCH' : 'DELETE'])
    expect(await query(env.DB, 'SELECT * FROM dns_records')).toEqual([]); expect(await query(env.DB, 'SELECT * FROM cache_versions')).toEqual([])
    expect(await query(env.DB, 'SELECT action, result FROM audit')).toEqual([{ action: `dns_record.${action}`, result: 'ok' }])
    if (action === 'update') {
      expect(calls[2]?.payload).toMatchObject({ comment: 'live-comment', tags: ['live:tag'], settings: { ipv4_only: true }, content: input.content })
      expect(calls[2]?.payload).not.toHaveProperty('meta')
    }
  })
  it.each(['', ' ', '"quoted"'])('TXT内容%s不裁剪、可为空', async content => {
    const res = await w.post('/dns-records?account=a&zone=x', { ...fields(), type: 'TXT', name: '@', content, ttl: '300' })
    expect(res.status).toBe(302); expect(calls[1]?.payload?.content).toBe(content)
  })
  it.each(['1', '30', '86400'])('TTL边界%s有效且官方响应须匹配', async ttl => {
    expect((await w.post('/dns-records?account=a&zone=x', { ...fields(), type: 'A', name: 'www', content: '192.0.2.1', ttl })).status).toBe(302)
  })
  it.each([{ ttl: '29' }, { ttl: '86401' }, { type: 'A', content: '999.1.1.1' }, { type: 'AAAA', content: 'bad' }, { name: 'bad..name' }, { type: 'MX', priority: '-1', content: 'mail.example.test' }, { expected_type: '' }] as Record<string, string>[])('非法纯字段零CF（含失败页面）：%j', async extra => {
    await w.post('/dns-records/same/update?account=a&zone=x', { ...fields(), type: 'A', name: 'www', content: '192.0.2.1', ttl: '300', ...extra })
    expect(calls).toEqual([]); expect(await query(env.DB, "SELECT * FROM audit WHERE result='ok'")).toEqual([])
  })
  it.each([{ expected_name: 'old.x.example.test' }, { expected_type: 'TXT' }])('当前身份与确认页不同不PATCH/DELETE：%j', async extra => {
    for (const action of ['update', 'delete']) {
      calls = []
      await w.post(`/dns-records/same/${action}?account=a&zone=x`, { ...fields(), type: 'A', name: 'www', content: '192.0.2.1', ttl: '300', ...extra })
      expect(calls.map(call => call.method)).toEqual(['GET', 'GET'])
    }
    expect(await query(env.DB, "SELECT * FROM audit WHERE result='ok'")).toEqual([])
  })
  it('确认失败所有CF零调用，失败仅提供手动重开链接', async () => {
    const html = await (await w.post('/dns-records/same/update?account=a&zone=x', { ...fields(), type: 'A', name: 'www', content: '192.0.2.1', ttl: '300' }, false)).text()
    expect(html).toContain('需要二次确认'); expect(html).toContain('/same/edit?account=a&amp;zone=x'); expect(calls).toEqual([])
  })
  it('失败页保留首50个账号之外的合法深链接，不补读CF', async () => {
    await exec(env.DB, "UPDATE accounts SET name='zzzz-selected' WHERE id='a'")
    for (let i = 0; i < 51; i++) await exec(env.DB, 'INSERT INTO accounts (id,name,cf_account_id,token_cipher,nonce) VALUES (?,?,?,?,?)', `extra-${i}`, `fixture-${i}`, `cf-extra-${i}`, 'fixture-cipher', 'fixture-nonce')
    const html = await (await w.post('/dns-records/same/update?account=a&zone=x', { ...fields(), type: 'A', name: 'www', content: 'invalid-ip', ttl: '300' })).text()
    expect(html).toContain('/same/edit?account=a&amp;zone=x')
    expect(calls).toEqual([])
  })
  it('旧缓存记录存在不能覆盖当前类型/只读证据', async () => {
    await exec(env.DB, "INSERT INTO zones (account_id,zone_id,name,status) VALUES ('a','x','x.example.test','active')")
    await exec(env.DB, "INSERT INTO dns_records (account_id,zone_id,record_id,type,name,ttl,record_json) VALUES ('a','x','same','A','www.x.example.test',300,?)", JSON.stringify(rawRecord()))
    current = rawRecord({ locked: true })
    await w.post('/dns-records/same/delete?account=a&zone=x', fields())
    expect(calls.map(call => call.method)).toEqual(['GET', 'GET']); expect(await query(env.DB, "SELECT * FROM audit WHERE result='ok'")).toEqual([])
  })
  it.each([{ id: 'wrong' }, { content: '198.51.100.1' }, { ttl: 60 }, { comment: undefined }])('写响应不符或丢失高级字段不记成功：%j', async extra => {
    writtenFields = extra
    current = rawRecord({ comment: 'live-comment' })
    const res = await w.post('/dns-records/same/update?account=a&zone=x', { ...fields(), type: 'A', name: 'www', content: '192.0.2.1', ttl: '300' })
    expect(res.status).toBe(200); expect(await query(env.DB, "SELECT * FROM audit WHERE result='ok'")).toEqual([])
    expect(calls.map(call => call.method)).toEqual(['GET', 'GET', 'PATCH'])
  })
})
