/** Workers SSR只展示本次官方结果和最近写入证据；不增加绑定编辑。 */
import { workspacePage, resourceUrl, type WorkspaceContext } from '../../views/layout'
import { panel, statusBadge, field, emptyState, livePagination, liveReadNote, confirmationField } from '../../views/components'
import { escapeHtml } from '../../views/html'
import { moduleOperationNote } from '../../views/operation-note'
import { workersDomainManifest } from './manifest'
import type { AccountRow } from '../../services/cache-types'
import type { OperationState } from '../../services/operation-state'
import type { ResourceFilters } from '../../services/workspace'
import type { CfWorkerDomain, CfZone } from '../../integrations/cf/resources'
import type { LivePage } from '../../integrations/cf/pagination'
import type { LiveResult } from '../../services/live-read'

function selectAccount(context: WorkspaceContext): string {
  return emptyState('请先选择账号', '资源读取只针对明确选择的账号，不默认使用第一个账号。')
    + context.accounts.map(account => `<a class="btn" href="${escapeHtml(resourceUrl(workersDomainManifest.prefix, { accountId: account.id }))}">${escapeHtml(account.name)}</a>`).join('')
}
export function workerDomainCreatePage(context: WorkspaceContext, result: LiveResult<LivePage<CfZone>> | undefined, filters: ResourceFilters, noticeHtml?: string): string {
  const page = result?.status === 'ok' ? result.data : undefined
  return workspacePage({ context, title: '新建自定义域', activePath: workersDomainManifest.prefix,
    breadcrumbs: [{ label: 'Workers 自定义域', href: resourceUrl(workersDomainManifest.prefix, context) }, { label: '新建自定义域' }], noticeHtml,
    content: result === undefined ? selectAccount(context) : liveReadNote(result) + (page === undefined
      ? `<a class="btn" href="${escapeHtml(resourceUrl(`${workersDomainManifest.prefix}/new`, context))}">重新查询Zone</a>`
      : `<form method="get" action="${workersDomainManifest.prefix}/new" class="filters"><input type="hidden" name="account" value="${escapeHtml(context.accountId!)}">${field('搜索Zone', 'q', filters.q ?? '')}<button class="btn" type="submit">筛选Zone</button></form>`
        + panel('新建自定义域', page.items.length === 0 ? emptyState('当前页没有可选Zone', '请调整筛选或页码；本次结果仅反映当前凭据可见范围。')
          : `<div class="panel-body"><form method="post" action="${escapeHtml(resourceUrl(workersDomainManifest.prefix, context))}" data-mutation>
            <input type="hidden" name="account" value="${escapeHtml(context.accountId!)}"><div class="form-grid">${field('域名', 'domain', '', 'text', true)}${field('Worker 名', 'worker_name', '', 'text', true)}
            <div class="field"><label for="worker-zone">所属Zone</label><select id="worker-zone" name="zone" required>${page.items.map(zone => `<option value="${escapeHtml(zone.id)}">${escapeHtml(zone.name)}</option>`).join('')}</select></div></div>
            ${confirmationField(context.confirmToken)}<button class="btn btn-accent" type="submit">创建</button></form>
            <p class="hint">Zone 与 Worker 必须同账号；服务端重新核对官方归属。</p></div>`)
        + livePagination(page, number => resourceUrl(`${workersDomainManifest.prefix}/new`, context, { q: filters.q, page: String(number) }))),
  })
}
export function workerDomainListPage(context: WorkspaceContext, accounts: AccountRow[], result: LiveResult<LivePage<CfWorkerDomain>> | undefined, states: OperationState[], filters: ResourceFilters, noticeHtml?: string): string {
  const page = result?.status === 'ok' ? result.data : undefined, account = accounts.find(row => row.id === context.accountId)
  const rows = page?.items.map(domain => `<tr><td data-label="账号">${escapeHtml(account?.name ?? context.accountId!)}</td><td data-label="域名">${escapeHtml(domain.name)}</td><td data-label="Worker">${escapeHtml(domain.workerName)}</td>
    <td data-label="Zone">${escapeHtml(domain.zoneName ?? '未返回')}</td><td data-label="状态">${statusBadge(domain.status)}</td>
    <td data-label="操作"><form method="post" action="${escapeHtml(resourceUrl(`${workersDomainManifest.prefix}/${encodeURIComponent(domain.name)}/delete`, context))}" data-mutation>
      <input type="hidden" name="account" value="${escapeHtml(context.accountId!)}"><input type="hidden" name="domain_id" value="${escapeHtml(domain.id)}">${confirmationField(context.confirmToken)}
      <button class="btn btn-sm btn-danger" type="submit">删除</button></form></td></tr>`).join('') ?? ''
  return workspacePage({ context, title: 'Workers 自定义域', activePath: workersDomainManifest.prefix, breadcrumbs: [{ label: 'Workers 自定义域' }], noticeHtml,
    actionsHtml: `<a class="btn btn-accent" href="${escapeHtml(resourceUrl(`${workersDomainManifest.prefix}/new`, context))}">新建自定义域</a>`,
    content: result === undefined ? selectAccount(context) : liveReadNote(result) + (page === undefined
      ? `<a class="btn" href="${escapeHtml(resourceUrl(workersDomainManifest.prefix, context))}">重新查询</a>`
      : `<form method="get" action="${workersDomainManifest.prefix}" class="filters"><input type="hidden" name="account" value="${escapeHtml(context.accountId!)}">${field('搜索域名', 'q', filters.q ?? '')}${field('状态', 'status', filters.status ?? '')}<button class="btn" type="submit">筛选</button></form>`
        + panel('Workers 自定义域', page.items.length === 0 ? emptyState('还没有匹配的自定义域', '本次结果仅反映当前凭据可见范围。')
          : `<div class="table-wrap"><table class="resource-table"><thead><tr><th>账号</th><th>域名</th><th>Worker</th><th>Zone</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>`, `共 ${page.total} 条`)
        + livePagination(page, number => resourceUrl(workersDomainManifest.prefix, context, { q: filters.q, status: filters.status, page: String(number) })))
      + panel('最近写入证据', `<div class="panel-body"><p>${escapeHtml(moduleOperationNote(workersDomainManifest, account, states.filter(state => state.operation === 'write')))}</p></div>`),
  })
}
