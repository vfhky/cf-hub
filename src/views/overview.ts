/** 轻量SSR只展示本地账号；资源占位与历史记录不冒充实时查询结果。 */
import { escapeHtml } from './html'
import { workspacePage, resourceUrl, type WorkspaceContext } from './layout'
import { emptyState, panel, pagination } from './components'
import { accountOperationNote } from './operation-note'
import type { OverviewTotals, Page } from '../services/workspace'
import type { AccountRow } from '../services/cache-types'
import type { OperationState } from '../services/operation-state'
import { liveResourcePlaceholder, liveAccountActions } from './live-summary'

export function overviewPage(context: WorkspaceContext, page: Page<AccountRow>, totals: OverviewTotals, states: OperationState[]): string {
  const stats = [['账号', totals.accounts], ['Zone', '未查询'], ['Workers 自定义域', '未查询'], ['DNS 记录', '未查询']] as const
  const rows = page.rows.map(account => `<tr data-live-account="${escapeHtml(account.id)}" data-live-label="${escapeHtml(account.name)}">
<td data-label="账号"><a href="/accounts/${encodeURIComponent(account.id)}">${escapeHtml(account.name)}</a></td>
<td data-label="Zone">${liveResourcePlaceholder('zones')}</td><td data-label="Workers">${liveResourcePlaceholder('workers')}</td><td data-label="DNS">${liveResourcePlaceholder('dns')}</td>
<td data-label="历史记录">${escapeHtml(accountOperationNote(account, states) ?? '权限未验证')}</td>
<td data-label="工作台"><div class="cell-actions"><a class="btn btn-sm" href="${escapeHtml(resourceUrl('/zones', { accountId: account.id }))}">管理域名</a>${liveAccountActions(account.id)}</div></td></tr>`).join('')
  const accounts = panel('账号工作台', page.rows.length === 0 ? emptyState('尚未添加账号', '添加账号后可直接打开资源页查询，无需先同步。', '<a class="btn btn-accent" href="/accounts">账号管理</a>')
    : `<div class="table-wrap"><table class="resource-table"><thead><tr><th>账号</th><th>Zone</th><th>Workers</th><th>DNS</th><th>历史记录</th><th>工作台</th></tr></thead><tbody>${rows}</tbody></table></div>`, '本地账号')
  return workspacePage({ context, title: '资源总览', activePath: '/dashboard', breadcrumbs: [{ label: '总览' }],
    lede: '先展示本地账号；资源数量尚未查询，历史记录不代表当前权限或完整可见范围。',
    content: `<dl class="stats" data-live-totals data-live-account-total="${totals.accounts}">${stats.map(([label, value], i) => `<div class="stat"><dt>${escapeHtml(label)}</dt><dd${i === 0 ? '' : ` data-live-total="${['zones', 'workers', 'dns'][i - 1]}" aria-live="polite" aria-atomic="true"`}><span class="stat-value"${i === 0 ? '' : ' data-live-total-number'}>${value}</span>${i === 0 ? '<span class="stat-meta">本地账号</span>' : '<span class="stat-meta" data-live-total-meta>按需实时查询</span>'}</dd></div>`).join('')}</dl>${accounts}${pagination(page, number => resourceUrl('/dashboard', context, { page: String(number) }))}`,
  })
}
