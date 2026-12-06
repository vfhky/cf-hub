/** 总览仅展示聚合缓存数量及账号入口；不装配资源写表单或声称已完整验证CF。 */
import { escapeHtml } from './html'
import { workspacePage, resourceUrl, type WorkspaceContext } from './layout'
import { emptyState, panel, pagination } from './components'
import { accountOperationNote } from './operation-note'
import type { AccountOverview, OverviewTotals, Page } from '../services/workspace'
import type { OperationState } from '../services/operation-state'

export function overviewPage(context: WorkspaceContext, page: Page<AccountOverview>, totals: OverviewTotals, states: OperationState[]): string {
  const stats = [['账号', totals.accounts], ['Zone 缓存', totals.zones], ['Workers 自定义域', totals.workerDomains], ['DNS 记录缓存', totals.dnsRecords]] as const
  const rows = page.rows.map(account => `<tr>
<td data-label="账号"><a href="/accounts/${encodeURIComponent(account.id)}">${escapeHtml(account.name)}</a></td>
<td data-label="Zone">${account.zoneCount}</td><td data-label="Workers">${account.workerDomainCount}</td><td data-label="DNS">${account.dnsRecordCount}</td>
<td data-label="实际调用状态">${escapeHtml(accountOperationNote(account, states) ?? '权限未验证')}</td>
<td data-label="工作台"><a class="btn btn-sm" href="${escapeHtml(resourceUrl('/zones', { accountId: account.id }))}">管理域名</a></td></tr>`).join('')
  const accounts = panel('账号工作台', page.rows.length === 0 ? emptyState('尚未添加账号', '先配置账号，再显式同步所需资源。', '<a class="btn btn-accent" href="/accounts">账号管理</a>')
    : `<div class="table-wrap"><table class="resource-table"><thead><tr><th>账号</th><th>Zone</th><th>Workers</th><th>DNS</th><th>实际调用状态</th><th>工作台</th></tr></thead><tbody>${rows}</tbody></table></div>`, '只读 D1')
  return workspacePage({ context, title: '资源总览', activePath: '/dashboard', breadcrumbs: [{ label: '总览' }],
    lede: '缓存数量与实际调用证据分开显示；空缓存不代表完整同步或全部权限已验证。',
    content: `<dl class="stats">${stats.map(([label, value]) => `<div class="stat"><dt>${escapeHtml(label)}</dt><dd>${value}</dd></div>`).join('')}</dl>${accounts}${pagination(page, number => resourceUrl('/dashboard', context, { page: String(number) }))}`,
  })
}
