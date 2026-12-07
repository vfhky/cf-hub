import { describe, expect, it } from 'vitest'
import { liveAccountActions, liveSummaryPage } from '../../src/views/live-summary'
import { basicWorkspaceContext } from '../../src/views/layout'
import type { AccountLiveSummary } from '../../src/services/live-summary'

const queriedAt = '2026-12-07T00:00:00Z'
function render(zones: AccountLiveSummary['zones'], accountId = 'a') {
  return liveSummaryPage(basicWorkspaceContext([{ id: accountId, name: 'fixture-account' }], 'fixture-confirm', accountId), {
    accountId, zones, workers: { status: 'ok', data: 0, source: 'live', queriedAt },
  })
}

describe('账号资源统计的数量与明细入口', () => {
  it('页面与查询入口明确表示资源统计，保留原summary深链接', () => {
    const html = render({ status: 'ok', data: 7, source: 'live', queriedAt })
    expect(html).toContain('<h1>账号资源统计</h1>')
    expect(html).toContain('共 7 个')
    expect(html).toContain('DNS尚未统计')
    expect(html).toContain('>重新查询统计</a>')
    expect(liveAccountActions('a')).toContain('href="/accounts/a/summary">查询账号统计</a>')
  })
  it.each([
    { status: 'ok', data: 7, source: 'live', queriedAt },
    { status: 'ok', data: 0, source: 'live', queriedAt },
    { status: 'ok', data: null, source: 'live', queriedAt },
    { status: 'error', error: { kind: 'missing_scope', httpStatus: 403 }, source: 'live', queriedAt },
  ] satisfies AccountLiveSummary['zones'][])('数量状态$status/$data都提供当前账号的Zone明细入口', zones => {
    const html = render(zones, 'b')
    const zonePanel = html.match(/<section class="panel"><div class="panel-head"><h2>Zone<\/h2>[\s\S]*?<\/section>/)?.[0] ?? ''
    expect(zonePanel).toContain('href="/zones?account=b">查看域名</a>')
    const main = html.match(/<main id="main-content"[\s\S]*?<\/main>/)?.[0] ?? ''
    expect(main.match(/href="\/zones\?account=b"/g)).toHaveLength(1)
    expect(html).not.toContain('<table')
    if (zones.status === 'error' || zones.data === null) {
      expect(zonePanel).toContain('数量未知')
      expect(zonePanel).not.toContain('共 0 个')
    }
  })
})
