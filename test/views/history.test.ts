import { describe, expect, it } from 'vitest'
import { auditPage, syncRunsPage } from '../../src/views/history'
import { basicWorkspaceContext } from '../../src/views/layout'
import { WORKSPACE_PAGE_SIZE } from '../../src/config'
import type { AuditRow, Page, WorkspaceSyncRun } from '../../src/services/workspace'

const context = basicWorkspaceContext([], 'fixture-confirm')
function render(ts: string) {
  const page: Page<AuditRow> = { rows: [{ row_id: 1, ts, account: null, action: 'fixture.time_display', target: null, result: 'ok', request_id: null }], total: 1, page: 1, pageSize: WORKSPACE_PAGE_SIZE }
  const html = auditPage(context, page, {})
  expect(page.rows[0]!.ts).toBe(ts)
  return html
}
function displayedTime(html: string) {
  return html.match(/<tbody><tr><td[^>]*>([^<]*)<\/td>/)?.[1]
}

describe('审计日志北京时间显示', () => {
  it.each([
    ['2026-12-07T14:00:00Z', '2026-12-07 22:00:00'],
    ['2026-12-07T14:00:00.916Z', '2026-12-07 22:00:00'],
    ['2026-12-07T18:30:45Z', '2026-12-08 02:30:45'],
    ['2026-12-31T16:00:00Z', '2027-01-01 00:00:00'],
    ['2024-02-28T16:00:00Z', '2024-02-29 00:00:00'],
    ['2026-12-07T22:00:00+08:00', '2026-12-07 22:00:00'],
  ])('%s在SSR中按上海时区显示为%s，不修改原始时间', (ts, expected) => {
    const html = render(ts)
    expect(displayedTime(html)).toBe(expected)
    expect(html).toContain('<th>时间</th>')
    expect(html).toContain('data-label="时间"')
  })
  it.each(['', 'invalid-time', '<script>alert(1)</script>'])('无效历史时间%s显示占位符，不中断或注入页面', ts => {
    const html = render(ts)
    expect(displayedTime(html)).toBe('—')
    expect(html).not.toContain('<script>alert(1)</script>')
  })
  it('空审计列表仍可渲染', () => {
    const html = auditPage(context, { rows: [], total: 0, page: 1, pageSize: WORKSPACE_PAGE_SIZE }, {})
    expect(html).toContain('没有匹配的审计记录')
    expect(html).not.toContain('<tbody>')
  })
})

describe('同步历史北京时间显示', () => {
  it.each([
    ['2026-12-31T16:00:01Z', '2027-01-01 00:00:01'],
    [null, '—'],
    ['invalid-time', '—'],
  ])('截止时间%s在SSR中显示为%s，原始历史不变', (nextAttemptAt, expected) => {
    const row: WorkspaceSyncRun = { id: 'fixture-run', task: 'fixture', scope_key: '[null]', status: 'partial', cursor: null,
      started_at: null, finished_at: null, last_attempt_at: null, next_attempt_at: nextAttemptAt }
    const html = syncRunsPage(context, { rows: [row], total: 1, page: 1, pageSize: WORKSPACE_PAGE_SIZE }, [], {})
    expect(html).toContain(`data-label="下次可执行">${expected}</td>`)
    expect(html).toContain('<th>下次可执行</th>')
    expect(row.next_attempt_at).toBe(nextAttemptAt)
  })
})
