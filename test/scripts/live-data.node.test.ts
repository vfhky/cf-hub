import { describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { runInNewContext } from 'node:vm'
import { fileURLToPath, URL } from 'node:url'

async function script(minify = false) {
  const compiled = await build({ entryPoints: [fileURLToPath(new URL('../../src/views/live-data.ts', import.meta.url))], bundle: true, write: false, platform: 'node', format: 'cjs', minify, logLevel: 'silent' }).catch(() => null)
  expect(compiled, '页面内实时脚本尚未实现').not.toBeNull()
  const module = { exports: {} as { liveDataScript: (concurrency: number) => string } }
  runInNewContext(compiled!.outputFiles[0]!.text, { module, exports: module.exports })
  return module.exports.liveDataScript(3)
}
class Element {
  dataset: Record<string, string> = {}
  textContent = ''
  listeners: Record<string, ((event: { preventDefault(): void }) => void)[]> = {}
  children: Record<string, Element> = {}
  attributes: Record<string, string> = {}
  setAttribute(name: string, value: string) { this.attributes[name] = value }
  querySelector(selector: string) { return this.children[selector] ?? null }
  addEventListener(type: string, listener: (event: { preventDefault(): void }) => void) { (this.listeners[type] ??= []).push(listener) }
  emit(type: string) { this.listeners[type]?.forEach(listener => listener({ preventDefault() {} })) }
}
function scriptHarness(source: string, accountIds: readonly string[]) {
  const blocks = accountIds.map(id => {
    const block = new Element(); block.dataset = { liveAccount: id, liveLabel: `账号${id.toUpperCase()}` }
    for (const resource of ['zones', 'workers', 'dns']) block.children[`[data-live-value="${resource}"]`] = new Element()
    block.children['[data-live-count]'] = new Element()
    return block
  })
  const total = new Element(); total.dataset.liveAccountTotal = '9'
  for (const resource of ['zones', 'workers', 'dns']) {
    const value = new Element()
    const number = new Element(); number.textContent = '未查询'
    value.children['[data-live-total-number]'] = number
    value.children['[data-live-total-meta]'] = new Element()
    total.children[`[data-live-total="${resource}"]`] = value
  }
  const select = new Element(), events = new Element()
  const pending: { url: string; resolve(value: unknown): void; settled: boolean }[] = []
  let active = 0, peak = 0
  const fetch = (url: string, init: { signal: AbortSignal; headers: Record<string, string>; cache: string }) => {
    expect(init.headers.Accept).toBe('application/json'); expect(init.cache).toBe('no-store')
    expect(new URL(url, 'https://script.example.test').origin).toBe('https://script.example.test')
    active++; peak = Math.max(peak, active)
    return new Promise((resolve, reject) => {
      const request = { url, settled: false, resolve: (body: unknown) => { if (!request.settled) active--; request.settled = true; resolve({ ok: true, json: async () => body }) } }
      pending.push(request)
      init.signal.addEventListener('abort', () => { if (!request.settled) active--; request.settled = true; reject(new Error('aborted')) })
    })
  }
  const document = { querySelectorAll: (selector: string) => selector === '[data-live-account]' ? blocks : selector === '[data-account-switch]' ? [select] : [],
    querySelector: (selector: string) => selector === '[data-live-totals]' ? total : null, addEventListener: events.addEventListener.bind(events) }
  let now = '2026-12-07T15:59:59.916Z'
  class HarnessDate extends Date { constructor(value?: string) { super(value ?? now) } }
  runInNewContext(source, { document, window: { addEventListener: events.addEventListener.bind(events) }, fetch, URL, URLSearchParams, AbortController, Date: HarnessDate, location: { origin: 'https://script.example.test' } })
  return {
    setTime(value: string) { now = value },
    startCount(id: string) { blocks.find(block => block.dataset.liveAccount === id)!.children['[data-live-count]']!.emit('click') },
    switchAccount(_id: string) { select.emit('change') }, leave() { events.emit('pagehide') }, resume() { events.emit('pageshow') },
    resolve(url: string, body: unknown) { const request = pending.find(value => value.url === url && !value.settled); expect(request, url).toBeDefined(); request!.resolve(body) },
    urls: () => pending.filter(value => !value.settled).map(value => value.url), active: () => active, peak: () => peak,
    text(id: string) { return Object.values(blocks.find(block => block.dataset.liveAccount === id)!.children).map(child => child.textContent).join(' ') },
    total(resource: string) { return Object.values(total.children[`[data-live-total="${resource}"]`]!.children).map(child => child.textContent).join(' ').trim() },
    totalNumber(resource: string) { return total.children[`[data-live-total="${resource}"]`]!.children['[data-live-total-number]']!.textContent },
    label(id: string, resource: string) { return blocks.find(block => block.dataset.liveAccount === id)!.children[`[data-live-value="${resource}"]`]!.attributes['aria-label'] },
    totals() { return Object.values(total.children).flatMap(child => Object.values(child.children).map(value => value.textContent)).join(' ') },
  }
}
async function flush() { for (let i = 0; i < 30; i++) await Promise.resolve() }
const ok = (data: unknown) => ({ status: 'ok', data, source: 'live', queriedAt: '2026-12-06T00:00:00Z' })
const fail = () => ({ status: 'error', error: { kind: 'missing_scope', httpStatus: 403 }, source: 'live', queriedAt: '2026-12-06T00:00:00Z' })
const summary = (accountId: string) => ({ accountId, zones: ok(2), workers: ok(1) })
const page = (ids: string[], nextPage: number | null = null, total: number | null = ids.length, current = 1) => ({ accountId: 'a', result: ok({ items: ids.map(id => ({ id })), page: current, pageSize: 50, total, nextPage, outOfRange: false }) })
async function ready() {
  const h = scriptHarness(await script(), ['a']); h.resolve('/accounts/a/summary', summary('a')); await flush(); h.startCount('a'); await flush(); return h
}
describe('动态统计的信息分层', () => {
  it('数字与未完成说明分别更新，不在大字区域填入整段文案；可见cell不重复账号而可访问名称保留上下文', async () => {
    const h = scriptHarness(await script(), ['a'])
    h.resolve('/accounts/a/summary', summary('a')); await flush()
    expect(h.totalNumber('zones')).toBe('2')
    expect(h.total('zones')).toContain('已知小计 · 未完成账号：8')
    expect(h.text('a')).not.toContain('账号A')
    expect(h.label('a', 'zones')).toContain('账号A · Zone：2')
    h.leave()
  })
})
describe('页面内动态北京时间显示', () => {
  it.each([false, true])('minify=%s的真实生成脚本将成功和失败查询时间转换为北京时间', async minify => {
    const h = scriptHarness(await script(minify), ['a'])
    const result = { accountId: 'a', zones: ok(7), workers: fail() }
    h.resolve('/accounts/a/summary', result); await flush()
    expect(h.text('a').match(/查询时间：2026-12-06 08:00:00/g) ?? []).toHaveLength(2)
    expect(h.text('a')).not.toContain('2026-12-06T00:00:00Z')
    expect(result.zones.queriedAt).toBe('2026-12-06T00:00:00Z')
    expect(result.workers.queriedAt).toBe('2026-12-06T00:00:00Z')
    h.leave()
  })
  it('DNS统计开始与结束都使用北京时间，保留查询中状态并正确跨日', async () => {
    const h = await ready()
    expect(h.text('a')).toContain('时间范围：2026-12-07 23:59:59 — 查询中')
    h.resolve('/zones?account=a&page=1', page(['x'])); await flush()
    h.setTime('2026-12-07T16:00:01.100Z')
    h.resolve('/dns-records/count?account=a&zone=x', { accountId: 'a', result: ok({ zoneId: 'x', count: 3 }) }); await flush()
    expect(h.text('a')).toContain('时间范围：2026-12-07 23:59:59 — 2026-12-08 00:00:01')
    expect(h.text('a')).not.toContain('T15:59:59')
    expect(h.text('a')).not.toContain('T16:00:01')
    expect(h.text('a')).toContain('完整总数：3')
  })
})
describe('页面内共享读取池与过期结果隔离', () => {
  it('当前可见摘要与多个统计共用最多三个槽，不遍历其他账号页', async () => {
    const h = scriptHarness(await script(), ['a', 'b', 'c', 'd']); await flush()
    expect(h.active()).toBe(3); expect(h.peak()).toBe(3)
    h.startCount('a'); h.startCount('b'); await flush()
    expect(h.peak()).toBe(3)
    h.resolve('/accounts/a/summary', summary('a')); await flush()
    expect(h.peak()).toBe(3)
    expect(h.urls().some(url => url.includes('/accounts?page'))).toBe(false)
    expect(h.totals()).toContain('未完成账号：8')
    h.leave(); await flush(); expect(h.active()).toBe(0)
  })
  it('切换账号后旧响应不能污染新上下文，离开时取消全部任务', async () => {
    const h = scriptHarness(await script(), ['a', 'b']); const before = h.text('b')
    h.resolve('/accounts/a/summary', { ...summary('a'), accountId: 'b', zones: ok('账号A统计结果') })
    h.switchAccount('b'); await flush()
    expect(h.text('b')).toBe(before); expect(h.text('b')).not.toContain('账号A统计结果')
    h.leave(); await flush(); expect(h.active()).toBe(0); expect(h.urls()).toEqual([])
  })
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('读取交付的微任务边界%s后切换仍隔离旧摘要', async ticks => {
    const h = scriptHarness(await script(), ['a'])
    h.resolve('/accounts/a/summary', summary('a'))
    for (let i = 0; i < ticks; i++) await Promise.resolve()
    const before = h.text('a')
    h.switchAccount('b'); await flush()
    expect(h.text('a')).toBe(before)
    expect(h.active()).toBe(0)
  })
  it('未触发DNS统计时即使摘要完成，DNS仍为未查询而不是零小计', async () => {
    const h = scriptHarness(await script(), ['a'])
    h.resolve('/accounts/a/summary', summary('a')); await flush()
    expect(h.total('dns')).toBe('未查询')
    h.leave()
  })
  it.each([['unauthorized', '认证失败'], ['missing_scope', '操作被拒绝，具体原因未确定'], ['rate_limited', '请求限流'], ['timeout', '读取超时'], ['network', '网络失败'], ['validation', '响应校验失败']])('摘要%s显示固定分类而非上游自由文本', async (kind, label) => {
    const h = scriptHarness(await script(), ['a'])
    h.resolve('/accounts/a/summary', { accountId: 'a', zones: ok(7), workers: { ...fail(), error: { kind, httpStatus: null, message: '<img src=x>' } } }); await flush()
    expect(h.text('a')).toContain(label)
    expect(h.text('a')).not.toContain('<img')
    h.leave()
  })
  it('摘要分项失败显示未知，不插入HTML或抹去另一个成功数量', async () => {
    const h = scriptHarness(await script(), ['a'])
    h.resolve('/accounts/a/summary', { accountId: 'a', zones: ok(7), workers: fail() }); await flush()
    expect(h.text('a')).toContain('Zone：7'); expect(h.text('a')).toContain('Workers：数量未知')
    expect(h.totalNumber('zones')).toBe('7'); expect(h.totals()).not.toContain('完整总数')
    h.leave()
  })
})
describe('按需完整Zone枚举与可信DNS计数', () => {
  it('离页取消后恢复原页面，用户可重新统计且结果只来自新请求', async () => {
    const h = await ready()
    h.resolve('/zones?account=a&page=1', page(['x'])); await flush()
    expect(h.urls()).toEqual(['/dns-records/count?account=a&zone=x'])
    h.leave(); await flush(); expect(h.active()).toBe(0)
    h.resume(); h.startCount('a'); await flush()
    expect(h.urls()).toEqual(['/zones?account=a&page=1'])
    h.resolve('/zones?account=a&page=1', page(['y'])); await flush()
    h.resolve('/dns-records/count?account=a&zone=y', { accountId: 'a', result: ok({ zoneId: 'y', count: 7 }) }); await flush()
    expect(h.text('a')).toContain('完整总数：7'); expect(h.text('a')).toContain('已统计Zone：1/1')
    expect(h.active()).toBe(0); expect(h.peak()).toBeLessThanOrEqual(3)
  })
  it('枚举所有Zone再计数，完整总数不下载DNS记录页', async () => {
    const h = await ready()
    h.resolve('/zones?account=a&page=1', page(['x', 'y'])); await flush()
    expect(h.urls().sort()).toEqual(['/dns-records/count?account=a&zone=x', '/dns-records/count?account=a&zone=y'])
    h.resolve('/dns-records/count?account=a&zone=x', { accountId: 'a', result: ok({ zoneId: 'x', count: 3 }) })
    h.resolve('/dns-records/count?account=a&zone=y', { accountId: 'a', result: ok({ zoneId: 'y', count: 5 }) }); await flush()
    expect(h.text('a')).toContain('完整总数：8'); expect(h.text('a')).toContain('已统计Zone：2/2')
    expect(h.text('a')).toContain('时间范围：'); expect(h.active()).toBe(0)
  })
  it.each([['null', ok({ zoneId: 'x', count: null })], ['403', fail()], ['wrong-zone', ok({ zoneId: 'other', count: 10 })], ['unsafe', ok({ zoneId: 'x', count: Number.MAX_SAFE_INTEGER + 1 })]])('%s计数未知，不能加入零或完整总数', async (_label, result) => {
    const h = await ready(); h.resolve('/zones?account=a&page=1', page(['x'])); await flush()
    h.resolve('/dns-records/count?account=a&zone=x', { accountId: 'a', result }); await flush()
    expect(h.text('a')).toContain('已知小计：0'); expect(h.text('a')).not.toContain('完整总数')
    expect(h.text('a')).toContain('未知Zone：1')
  })
  it('安全整数累加溢出保留已知小计并标未知', async () => {
    const h = await ready(); h.resolve('/zones?account=a&page=1', page(['x', 'y'])); await flush()
    h.resolve('/dns-records/count?account=a&zone=x', { accountId: 'a', result: ok({ zoneId: 'x', count: Number.MAX_SAFE_INTEGER }) }); await flush()
    h.resolve('/dns-records/count?account=a&zone=y', { accountId: 'a', result: ok({ zoneId: 'y', count: 1 }) }); await flush()
    expect(h.text('a')).not.toContain('完整总数'); expect(h.text('a')).toContain(`已知小计：${Number.MAX_SAFE_INTEGER}`)
  })
  it.each(['duplicate', 'changed-total', 'no-progress', 'wrong-page', 'wrong-account'])('%s枚举矛盾立即终止且不无限重启', async kind => {
    const h = await ready(); h.resolve('/zones?account=a&page=1', page(['x'], 2, 2)); await flush()
    const response = kind === 'duplicate' ? page(['x'], null, 2, 2) : kind === 'changed-total' ? page(['y'], null, 3, 2)
      : kind === 'no-progress' ? page(['y'], 2, 2, 2) : kind === 'wrong-page' ? page(['y'], null, 2, 1) : { ...page(['y'], null, 2, 2), accountId: 'b' }
    h.resolve('/zones?account=a&page=2', response); await flush()
    for (const url of h.urls()) if (url.includes('/count')) {
      const zoneId = new URL(url, 'https://script.example.test').searchParams.get('zone')
      h.resolve(url, { accountId: 'a', result: ok({ zoneId, count: 1 }) })
    }
    await flush(); expect(h.text('a')).toContain('枚举未完成'); expect(h.text('a')).not.toContain('完整总数'); expect(h.active()).toBe(0)
  })
  it('429不自动重试，失败仍有明确未完成状态', async () => {
    const h = await ready(); h.resolve('/zones?account=a&page=1', { accountId: 'a', result: { ...fail(), error: { kind: 'rate_limited', httpStatus: 429 } } }); await flush()
    expect(h.active()).toBe(0); expect(h.text('a')).toContain('枚举未完成'); expect(h.text('a')).not.toContain('完整总数')
  })
})
