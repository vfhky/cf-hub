import { describe, expect, it } from 'vitest'
import type { CfReadRequest } from '../../src/integrations/cf/read'
import { CfError } from '../../src/integrations/cf/errors'

async function summaryApi() {
  const api = await import('../../src/services/live-summary').catch(() => null)
  expect(api?.loadLiveSummary, '轻量分项摘要尚未实现').toBeTypeOf('function')
  if (!api) throw new Error('轻量分项摘要尚未实现')
  return api
}
function reader(workersFail = false, total?: number): CfReadRequest {
  return async (_account, path, parse) => {
    if (path.includes('/workers/domains')) {
      if (workersFail) throw new CfError('missing_scope', 403)
      return parse(Response.json({ success: true, result: [{ id: 'd', hostname: 'app.example.test', service: 'fixture', enabled: true }] }))
    }
    const params = new URLSearchParams(path.split('?')[1])
    expect(params.get('per_page')).toBe('50')
    expect(params.get('page')).toBe('1')
    expect(params.get('account.id')).toBe('cf-a')
    expect(params.has('name')).toBe(false)
    expect(path).not.toContain('dns_records')
    return parse(Response.json({ success: true, result: total === 0 ? [] : [{ id: 'z', name: 'example.test', account: { id: 'cf-a' }, status: 'active', paused: false }],
      ...(total === undefined ? {} : { result_info: { page: 1, per_page: 50, count: total === 0 ? 0 : 1, total_count: total } }) }))
  }
}
describe('分项轻量摘要', () => {
  it('Workers失败不抹去成功的Zone数量', async () => {
    const { loadLiveSummary } = await summaryApi()
    // 全量7条需返回7条第一页以满足官方分页自洽约束。
    const read: CfReadRequest = async (account, path, parse) => path.includes('/workers/domains')
      ? reader(true)(account, path, parse)
      : parse(Response.json({ success: true, result: Array.from({ length: 7 }, (_, i) => ({ id: `z-${i}`, name: `${i}.example.test`, account: { id: 'cf-a' }, status: 'active', paused: false })), result_info: { page: 1, per_page: 50, count: 7, total_count: 7 } }))
    const summary = await loadLiveSummary(read, { rowId: 'a', accountId: 'cf-a' })
    expect(summary.accountId).toBe('a')
    expect(summary.zones).toMatchObject({ status: 'ok', data: 7, source: 'live' })
    expect(summary.workers).toMatchObject({ status: 'error', error: { kind: 'missing_scope', httpStatus: 403 } })
  })
  it('无可信Zone元信息为未知，不用当前页长度冒充总数', async () => {
    const { loadLiveSummary } = await summaryApi()
    const paths: string[] = [], upstream = reader()
    const read: CfReadRequest = (account, path, parse) => { paths.push(path); return upstream(account, path, parse) }
    const summary = await loadLiveSummary(read, { rowId: 'a', accountId: 'cf-a' })
    expect(summary.zones).toMatchObject({ status: 'ok', data: null })
    expect(summary.workers).toMatchObject({ status: 'ok', data: 1 })
    expect(paths).toHaveLength(2)
    expect(paths.some(path => path.includes('dns_records'))).toBe(false)
  })
  it('可信空集合数量为零，与未查询或失败区分', async () => {
    const { loadLiveSummary } = await summaryApi()
    const summary = await loadLiveSummary(reader(false, 0), { rowId: 'a', accountId: 'cf-a' })
    expect(summary.zones).toMatchObject({ status: 'ok', data: 0 })
  })
  it('Zone响应归属校验失败不阻塞Workers成功', async () => {
    const { loadLiveSummary } = await summaryApi()
    const read: CfReadRequest = async (account, path, parse) => path.includes('/workers/domains') ? reader()(account, path, parse)
      : parse(Response.json({ success: true, result: [{ id: 'z', name: 'example.test', account: { id: 'other' } }] }))
    const summary = await loadLiveSummary(read, { rowId: 'a', accountId: 'cf-a' })
    expect(summary.zones).toMatchObject({ status: 'error', error: { kind: 'validation' } })
    expect(summary.workers).toMatchObject({ status: 'ok', data: 1 })
  })
})
