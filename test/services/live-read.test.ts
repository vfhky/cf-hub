import { afterEach, describe, expect, it, vi } from 'vitest'
import { env } from 'cloudflare:test'
import { CfError } from '../../src/integrations/cf/errors'
import { Budget, BudgetError } from '../../src/services/budget'
import { readCfResult } from '../../src/integrations/cf/response'
import { setupLiveWorkspace } from '../helpers/live-workspace'
import * as components from '../../src/views/components'

async function reads() {
  const api = await import('../../src/integrations/cf/read').catch(() => null)
  expect(api?.createCfReadRequest, '实时读取包装尚未实现').toBeTypeOf('function')
  return api!
}
async function results() {
  const api = await import('../../src/services/live-read').catch(() => null)
  expect(api?.captureLive, '脱敏实时读取结果尚未实现').toBeTypeOf('function')
  return api!
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
const account = { rowId: 'a', accountId: 'cf-a' }

describe('有界实时读取', () => {
  it('仅GET并返回本次查询时间，不审计普通读取', async () => {
    const w = await setupLiveWorkspace()
    const { createCfReadRequest } = await reads()
    const { captureLive } = await results()
    const request = vi.fn(async (_account: typeof account, _path: string, init?: RequestInit) => {
      expect(init?.method).toBe('GET'); expect(init?.signal).toBeInstanceOf(AbortSignal)
      return Response.json({ success: true, result: ['live'] })
    })
    const result = await captureLive(() => createCfReadRequest(request, 8000)(account, '/zones', r => readCfResult(r, value => value)))
    expect(result).toMatchObject({ status: 'ok', data: ['live'], source: 'live' })
    expect(Number.isFinite(Date.parse(result.queriedAt))).toBe(true)
    expect((await w.get('/accounts')).status).toBe(200)
  })
  it('响应头已到但body阻塞，8000毫秒仍中止并报告超时', async () => {
    const { createCfReadRequest } = await reads(); const { captureLive } = await results()
    vi.useFakeTimers()
    let aborted = false
    const request = vi.fn(async (_account: typeof account, _path: string, init?: RequestInit) => new Response(new ReadableStream({
      start(controller) { init!.signal!.addEventListener('abort', () => { aborted = true; controller.error(new Error('fixture-private-upstream-canary')) }) },
    })))
    const pending = captureLive(() => createCfReadRequest(request, 8000)(account, '/zones', r => readCfResult(r, value => value)))
    await vi.advanceTimersByTimeAsync(7999)
    expect(aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const result = await pending
    expect(aborted).toBe(true)
    expect(result).toMatchObject({ status: 'error', error: { kind: 'timeout', httpStatus: null } })
    expect(JSON.stringify(result)).not.toContain('fixture-private-upstream-canary')
    expect(vi.getTimerCount()).toBe(0)
  })
  it.each([[401, 'unauthorized'], [403, 'missing_scope'], [429, 'rate_limited'], [502, 'upstream']] as const)(
    'HTTP %s保留失败分类且不泄漏body', async (status, kind) => {
      const { createCfReadRequest } = await reads(); const { captureLive } = await results()
      const request = async () => new Response('fixture-private-upstream-canary', { status })
      const result = await captureLive(() => createCfReadRequest(request, 8000)(account, '/zones', r => readCfResult(r, value => value)))
      expect(result).toMatchObject({ status: 'error', error: { kind, httpStatus: status } })
      expect(JSON.stringify(result)).not.toContain('canary')
    })
  it('畸形成功响应不变空集合，网络错误无cause', async () => {
    const { createCfReadRequest } = await reads(); const { captureLive } = await results()
    const read = createCfReadRequest(async () => new Response('fixture-private-upstream-canary'), 8000)
    expect(await captureLive(() => read(account, '/zones', r => readCfResult(r, value => value))))
      .toMatchObject({ status: 'error', error: { kind: 'validation', httpStatus: 200 } })
    expect(await captureLive(async () => { throw new CfError('other', null) }))
      .toMatchObject({ status: 'error', error: { kind: 'network', httpStatus: null } })
  })
  it('预算及本地上下文失败不降级为上游未知', async () => {
    const { captureLive, loadLiveAccount } = await results(); await setupLiveWorkspace()
    await expect(captureLive(async () => { throw new BudgetError('budget') })).rejects.toThrow(BudgetError)
    await expect(loadLiveAccount(env.DB, 'missing')).rejects.toThrow('目标不存在或归属不符')
    await expect(loadLiveAccount(env.DB, undefined)).rejects.toThrow('目标不存在或归属不符')
    expect(await loadLiveAccount(env.DB, 'a')).toEqual(account)
  })
  it('装配读取复用调用级预算且不暴露真实D1或密钥', async () => {
    await setupLiveWorkspace()
    const api = await import('../../src/services/module-deps')
    expect(api).toHaveProperty('createLiveReadDeps')
    const { getEncKey } = await import('../../src/services/secrets')
    const key = await getEncKey(env.DB, 'fixture-passphrase-for-live-workspace-suite')
    const budget = new Budget(1)
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, result: [] })))
    const deps = api.createLiveReadDeps(env.DB, key, budget, { CF_READ_TIMEOUT_MS: 8000, DNS_COUNT_PAGE_SIZE: 1 })
    await deps.readCf(account, '/zones', r => readCfResult(r, value => value))
    await expect(deps.readCf(account, '/zones', r => readCfResult(r, value => value))).rejects.toThrow(BudgetError)
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
    expect('batch' in deps.db).toBe(false); expect('key' in deps).toBe(false)
  })
  it('未知总数的原生分页不虚构末页，超界提供回首页', () => {
    expect(components).toHaveProperty('livePagination')
    const { livePagination } = components
    expect(livePagination({ page: 2, pageSize: 50, nextPage: 3, total: null, outOfRange: false }, p => `/zones?page=${p}`))
      .toContain('href="/zones?page=3"')
    const html = livePagination({ page: 999999, pageSize: 50, nextPage: null, total: null, outOfRange: true }, p => `/zones?page=${p}`)
    expect(html).toContain('回首页'); expect(html).not.toContain('共 0 条')
  })
})
