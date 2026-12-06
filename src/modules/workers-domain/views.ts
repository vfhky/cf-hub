/** Workers自定义域SSR；列表只显示本模块的读写证据，不增加绑定编辑。 */
import { workspacePage, resourceUrl, type WorkspaceContext } from '../../views/layout'
import { panel, statusBadge, field, emptyState, pagination, accountField, confirmationField } from '../../views/components'
import { escapeHtml } from '../../views/html'
import { moduleOperationNote } from '../../views/operation-note'
import { workersDomainManifest } from './manifest'
import type { AccountRow, WorkerDomainRow } from '../../services/cache-types'
import type { OperationState } from '../../services/operation-state'
import type { Page, ResourceFilters } from '../../services/workspace'

export interface WorkerDomainFormValues { domain?: string; worker_name?: string; zone?: string }
export function workerDomainCreatePage(context: WorkspaceContext, values: WorkerDomainFormValues = {}, noticeHtml?: string): string {
  return workspacePage({ context, title: '新建自定义域', activePath: workersDomainManifest.prefix,
    breadcrumbs: [{ label: 'Workers 自定义域', href: resourceUrl(workersDomainManifest.prefix, context) }, { label: '新建自定义域' }],
    noticeHtml, content: panel('新建自定义域', `<div class="panel-body"><form method="post" action="${escapeHtml(resourceUrl(workersDomainManifest.prefix, context))}" data-mutation>
      <div class="form-grid">${accountField(context.accounts, context.accountId)}${field('域名', 'domain', values.domain ?? '', 'text', true)}
      ${field('Worker 名', 'worker_name', values.worker_name ?? '', 'text', true)}${field('Zone 域名', 'zone', values.zone ?? '', 'text', true)}</div>
      ${confirmationField(context.confirmToken)}<button class="btn btn-accent" type="submit">创建</button></form>
      <p class="hint">Zone 与 Worker 必须同账号；服务端重新核对归属。</p></div>`),
  })
}
export function workerDomainListPage(context: WorkspaceContext, accounts: AccountRow[], page: Page<WorkerDomainRow>, states: OperationState[], filters: ResourceFilters, noticeHtml?: string): string {
  const rows = page.rows.map(domain => {
    const account = accounts.find(row => row.id === domain.account_id)
    return `<tr><td data-label="账号">${escapeHtml(account?.name ?? domain.account_id)}</td><td data-label="域名">${escapeHtml(domain.domain)}</td>
      <td data-label="Worker">${escapeHtml(domain.worker_name)}</td><td data-label="Zone">${escapeHtml(domain.zone ?? '未返回')}</td>
      <td data-label="状态">${statusBadge(domain.status)}</td><td data-label="实际操作状态">${escapeHtml(moduleOperationNote(workersDomainManifest, account, states))}</td>
      <td data-label="操作"><form method="post" action="${escapeHtml(resourceUrl(`${workersDomainManifest.prefix}/${encodeURIComponent(domain.domain)}/delete`, { accountId: domain.account_id }))}" data-mutation>
      <input type="hidden" name="account" value="${escapeHtml(domain.account_id)}">${confirmationField(context.confirmToken)}
      <button class="btn btn-sm btn-danger" type="submit">删除</button></form></td></tr>`
  }).join('')
  const notes = accounts.filter(account => context.accountId === undefined || context.accountId === account.id)
    .map(account => `<p>${escapeHtml(account.name)}：${escapeHtml(moduleOperationNote(workersDomainManifest, account, states))}</p>`).join('')
  return workspacePage({ context, title: 'Workers 自定义域', activePath: workersDomainManifest.prefix, breadcrumbs: [{ label: 'Workers 自定义域' }],
    actionsHtml: `<a class="btn btn-accent" href="${escapeHtml(resourceUrl(`${workersDomainManifest.prefix}/new`, context))}">新建自定义域</a>`, noticeHtml,
    content: `<form method="get" action="${workersDomainManifest.prefix}" class="filters"><input type="hidden" name="account" value="${escapeHtml(context.accountId ?? '')}">
      ${field('搜索域名', 'q', filters.q ?? '')}${field('状态', 'status', filters.status ?? '')}<button class="btn" type="submit">筛选</button></form>`
      + panel('Workers 自定义域', page.rows.length === 0 ? emptyState('还没有匹配的自定义域', '先选择账号并同步；空缓存不证明Cloudflare资源为空。')
        : `<div class="table-wrap"><table class="resource-table"><thead><tr><th>账号</th><th>域名</th><th>Worker</th><th>Zone</th><th>状态</th><th>实际操作状态</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>`, `共 ${page.total} 条`)
      + pagination(page, number => resourceUrl(workersDomainManifest.prefix, context, { q: filters.q, status: filters.status, page: String(number) }))
      + panel('实际调用状态', `<div class="panel-body">${notes}<form method="post" action="${escapeHtml(resourceUrl(`${workersDomainManifest.prefix}/sync`, context))}">
        <input type="hidden" name="account" value="${escapeHtml(context.accountId ?? '')}">${confirmationField(context.confirmToken)}<button class="btn" type="submit">同步</button></form></div>`),
  })
}
