import { describe, expect, it } from 'vitest'
import { zoneListPage } from '../../src/modules/zone/views'
import { workerDomainListPage } from '../../src/modules/workers-domain/views'
import { overviewPage } from '../../src/views/overview'
import { basicWorkspaceContext } from '../../src/views/layout'
import { WORKSPACE_PAGE_SIZE } from '../../src/config'
import type { OperationState } from '../../src/services/operation-state'
import type { AccountRow } from '../../src/services/cache-types'
import type { CfZone, CfWorkerDomain } from '../../src/integrations/cf/resources'
import type { LivePage } from '../../src/integrations/cf/pagination'
import type { LiveResult } from '../../src/services/live-read'

const accounts = [{ id: 'a', name: 'fixture', cf_account_id: 'cf-a', scopes: 'missing:Workers Scripts:Write', scopes_probed_at: '2026-01-01T00:00:00Z' }]
const zones: CfZone[] = [{ id: 'z', name: 'example.test', status: 'active', paused: false, accountId: 'cf-a' }]
const domains: CfWorkerDomain[] = [{ id: 'd', name: 'app.example.test', workerName: 'fixture-worker', zoneName: 'example.test', zoneId: 'z', status: 'enabled' }]
function renderZonePage(rows: CfZone[], states: OperationState[] = [], result?: LiveResult<LivePage<CfZone>>): string {
  return zoneListPage(basicWorkspaceContext(accounts, 'fixture-token', 'a'), accounts, result ?? {
    status: 'ok', source: 'live', queriedAt: '2026-01-02T00:00:00Z', data: {
      items: rows, total: rows.length, page: 1, pageSize: WORKSPACE_PAGE_SIZE, nextPage: null, outOfRange: false,
    },
  }, states, {})
}
function renderWorkerDomainPage(accountRows: AccountRow[], rows: CfWorkerDomain[], token: string, notice?: string, states: OperationState[] = []): string {
  return workerDomainListPage(basicWorkspaceContext(accountRows, token, 'a'), accountRows, {
    status: 'ok', source: 'live', queriedAt: '2026-01-02T00:00:00Z', data: { items: rows, total: rows.length, page: 1, pageSize: WORKSPACE_PAGE_SIZE, nextPage: null, outOfRange: false },
  }, states, {}, notice)
}
const failure: OperationState = { module: 'zone', account_id: 'a', scope_id: '', zone_id: null, operation: 'read',
  result: 'failed', kind: 'rate_limited', stage: 'upstream', http_status: 429, checked_at: '2026-01-01T00:00:00Z' }

describe('只读页面操作证据', () => {
  it('Zone 资源行不显示 Workers 写权限警告', () => {
    const html = renderZonePage(zones)
    const resource = [...html.matchAll(/<tr>[\s\S]*?<\/tr>/g)].find(row => row[0].includes('example.test'))![0]
    expect(resource).not.toContain('Workers Scripts:Write')
  })
  it('无资源时也显示失败，不用旧成功时间掩盖限流', () => {
    const html = overviewPage(basicWorkspaceContext(accounts, 'fixture-token'), {
      rows: accounts,
      total: 1, page: 1, pageSize: WORKSPACE_PAGE_SIZE,
    }, { accounts: 1 }, [failure])
    expect(html).toContain('data-label="历史记录"')
    expect(html).toContain('未查询')
    expect(html).toContain('请求限流')
  })
  it('本次读取失败独立显示，不被旧读取状态冒充或传给其他模块', () => {
    const html = renderZonePage([], [failure], { status: 'error', source: 'live', queriedAt: '2026-01-02T00:00:00Z', error: { kind: 'rate_limited', httpStatus: 429 } })
    expect(html).toContain('读取失败：请求限流'); expect(html).toContain('数量未知')
    expect(html).not.toContain('读取：权限不足')
    const workerHtml = renderWorkerDomainPage(accounts, domains, 'fixture-token', undefined, [failure])
    const resource = [...workerHtml.matchAll(/<tr>[\s\S]*?<\/tr>/g)].find(row => row[0].includes('app.example.test'))![0]
    expect(resource).not.toContain('请求限流')
  })
  it('本次官方空集合不追加旧未见资源，不声称旧缓存是真相', () => {
    const html = renderZonePage([], [failure])
    expect(html).not.toContain('example.test')
    expect(html).not.toContain('保留旧缓存')
    expect(html).not.toContain('读取：请求限流')
    expect(html).toContain('还没有匹配的 Zone')
  })
  it('写入本地与响应校验失败有明确分类，不冒充当前读取失败', () => {
    for (const [stage, expected] of [['local', '本地提交失败'], ['validation', '响应校验失败']] as const) {
      const state: OperationState = { ...failure, operation: 'write', kind: 'other', stage }
      expect(renderZonePage(zones, [state])).toContain(expected)
    }
  })
})
