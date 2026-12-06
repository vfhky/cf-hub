import { describe, expect, it } from 'vitest'
import { zoneListPage } from '../../src/modules/zone/views'
import { workerDomainListPage } from '../../src/modules/workers-domain/views'
import { overviewPage } from '../../src/views/overview'
import { basicWorkspaceContext } from '../../src/views/layout'
import { WORKSPACE_PAGE_SIZE } from '../../src/config'
import type { OperationState } from '../../src/services/operation-state'
import type { AccountRow, ZoneRow, WorkerDomainRow } from '../../src/services/cache-types'

const accounts = [{ id: 'a', name: 'fixture', cf_account_id: 'cf-a', scopes: 'missing:Workers Scripts:Write', scopes_probed_at: '2026-01-01T00:00:00Z' }]
const zones = [{ account_id: 'a', zone_id: 'z', name: 'example.test', status: 'active', paused: 0, assigned_ns: null }]
const domains = [{ account_id: 'a', domain: 'app.example.test', domain_id: 'd', worker_name: 'fixture-worker', zone: 'example.test', status: 'enabled' }]
function renderZonePage(accountRows: AccountRow[], rows: ZoneRow[], token: string, notice?: string, states: OperationState[] = []): string {
  return zoneListPage(basicWorkspaceContext(accountRows, token), accountRows, {
    rows, total: rows.length, page: 1, pageSize: WORKSPACE_PAGE_SIZE,
  }, states, {}, notice)
}
function renderWorkerDomainPage(accountRows: AccountRow[], rows: WorkerDomainRow[], token: string, notice?: string, states: OperationState[] = []): string {
  return workerDomainListPage(basicWorkspaceContext(accountRows, token), accountRows, {
    rows, total: rows.length, page: 1, pageSize: WORKSPACE_PAGE_SIZE,
  }, states, {}, notice)
}
const failure: OperationState = { module: 'zone', account_id: 'a', scope_id: '', zone_id: null, operation: 'read',
  result: 'failed', kind: 'rate_limited', stage: 'upstream', http_status: 429, checked_at: '2026-01-01T00:00:00Z' }

describe('只读页面操作证据', () => {
  it('Zone 资源行不显示 Workers 写权限警告', () => {
    const html = renderZonePage(accounts, zones, 'fixture-token')
    const resource = [...html.matchAll(/<tr>[\s\S]*?<\/tr>/g)].find(row => row[0].includes('example.test'))![0]
    expect(resource).not.toContain('Workers Scripts:Write')
  })
  it('无资源时也显示失败，不用旧成功时间掩盖限流', () => {
    const html = overviewPage(basicWorkspaceContext(accounts, 'fixture-token'), {
      rows: accounts.map(account => ({ ...account, zoneCount: 0, workerDomainCount: 0, dnsRecordCount: 0 })),
      total: 1, page: 1, pageSize: WORKSPACE_PAGE_SIZE,
    }, { accounts: 1, zones: 0, workerDomains: 0, dnsRecords: 0 }, [failure])
    expect(html).toContain('请求限流')
  })
  it('读取与写入、不同模块分别显示，失败不冒充缺权限', () => {
    const html = renderZonePage(accounts, zones, 'fixture-token', undefined, [failure])
    expect(html).toContain('读取：请求限流')
    expect(html).not.toContain('读取：权限不足')
    const workerHtml = renderWorkerDomainPage(accounts, domains, 'fixture-token', undefined, [failure])
    const resource = [...workerHtml.matchAll(/<tr>[\s\S]*?<\/tr>/g)].find(row => row[0].includes('app.example.test'))![0]
    expect(resource).not.toContain('请求限流')
  })
  it('未见 Zone 保留在列表，并说明权限范围变化的可能性', () => {
    expect(renderZonePage(accounts, [{ ...zones[0]!, visibility: 'unseen' }], 'fixture-token'))
      .toContain('可能已删除或权限范围变化，保留旧缓存')
  })
  it('本地与响应校验失败有明确分类', () => {
    for (const [stage, expected] of [['local', '本地提交失败'], ['validation', '响应校验失败']] as const) {
      const state: OperationState = { ...failure, kind: 'other', stage }
      expect(renderZonePage(accounts, zones, 'fixture-token', undefined, [state])).toContain(expected)
    }
  })
})
