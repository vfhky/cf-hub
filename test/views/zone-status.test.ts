import { describe, expect, it } from 'vitest'
import { zoneListPage } from '../../src/modules/zone/views'
import { basicWorkspaceContext } from '../../src/views/layout'
import type { CfZone } from '../../src/integrations/cf/resources'
import type { LiveResult } from '../../src/services/live-read'
import type { LivePage } from '../../src/integrations/cf/pagination'

const account = { id: 'a', name: '账号A', cf_account_id: 'cf-a', scopes: null, scopes_probed_at: null }
const context = basicWorkspaceContext([account], 'fixture-confirm', 'a')
const result: LiveResult<LivePage<CfZone>> = { status: 'ok', source: 'live', queriedAt: '2026-12-08T00:00:00Z', data: {
  items: [{ id: 'zone-a', name: 'example.test', status: 'future-status', accountId: 'cf-a', paused: false }],
  page: 1, pageSize: 50, total: null, nextPage: 2, outOfRange: false,
} }
const render = (status?: string) => zoneListPage(context, [account], result, [], { status })

describe('Zone生命周期查询控件', () => {
  it.each(['initializing', 'pending', 'active', 'moved'])('%s由原生下拉选择且翻页保持当前筛选，不创建状态写入表单', status => {
    const html = render(status)
    const control = html.match(/<select id="status" name="status"[^>]*>[\s\S]*?<\/select>/)?.[0] ?? ''
    expect(control).toContain(`<option value="${status}" selected>`)
    for (const value of ['', 'initializing', 'pending', 'active', 'moved']) expect(control).toContain(`value="${value}"`)
    expect(html).not.toContain('<input id="status"')
    expect(html).toContain(`href="/zones?account=a&amp;status=${status}&amp;page=2"`)
    for (const [form] of html.matchAll(/<form method="post"[^>]*>[\s\S]*?<\/form>/g)) expect(form).not.toContain('name="status"')
    expect(html).toContain('future-status')
  })
  it('默认全部状态无需手输枚举', () => {
    expect(render()).toMatch(/<select id="status" name="status"[^>]*>[\s\S]*?<option value="" selected>全部状态<\/option>/)
  })
  it('未知深链接筛选保留选中值并转义，不能静默放开为全部', () => {
    const html = render('<future>')
    expect(html).toContain('<option value="&lt;future&gt;" selected>')
    expect(html).not.toContain('<future>')
    expect(html).not.toContain('<option value="" selected>')
  })
})
