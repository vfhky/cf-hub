/** Zone SSR消费本次官方读取结果；动态内容转义，失败与空资源分开展示。 */
import { workspacePage, resourceUrl, type WorkspaceContext } from '../../views/layout'
import { panel, statusBadge, field, selectField, emptyState, livePagination, liveReadNote, accountField, confirmationField, accountSelectionPrompt } from '../../views/components'
import type { ResourceFilters } from '../../services/workspace'
import type { LivePage } from '../../integrations/cf/pagination'
import type { LiveResult } from '../../services/live-read'
import type { CfZone } from '../../integrations/cf/resources'
import { escapeHtml } from '../../views/html'
import { moduleOperationNote } from '../../views/operation-note'
import { zoneManifest } from './manifest'
import { dnsManifest } from '../dns/manifest'
import { joinNs, ZONE_STATUS_FILTERS } from './shared'
import type { AccountRow } from '../../services/cache-types'
import type { OperationState } from '../../services/operation-state'

export function zoneCreatePage(context: WorkspaceContext, values: { name?: string } = {}, noticeHtml?: string): string {
  return workspacePage({ context, title: '新建 Zone', activePath: zoneManifest.prefix,
    breadcrumbs: [{ label: '域名管理', href: resourceUrl(zoneManifest.prefix, context) }, { label: '新建 Zone' }],
    noticeHtml, content: panel('新建 Zone', `<div class="panel-body"><form method="post" action="${escapeHtml(resourceUrl(zoneManifest.prefix, context))}" data-mutation>
      ${context.accountId ? `<input type="hidden" name="account" value="${escapeHtml(context.accountId)}"><p>当前账号：${escapeHtml(context.accounts.find(account => account.id === context.accountId)?.name ?? context.accountId)}；如需更换，请在顶部选择。</p>` : accountField(context.accounts)}
      <div class="form-grid">${field('域名', 'name', values.name ?? '', 'text', true)}</div>
      ${confirmationField(context.confirmToken)}<button class="btn btn-accent" type="submit">创建</button></form>
      <p class="hint">创建后显示 Cloudflare 分配的 NS；激活由 Cloudflare 处理。</p></div>`),
  })
}
function zoneActions(context: WorkspaceContext, zone: CfZone): string {
  const action = zone.paused ? 'resume' : 'pause'
  return `<div class="cell-actions"><a class="btn btn-sm" href="${escapeHtml(resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.id)}`, context))}">域名设置</a>
    <a class="btn btn-sm" href="${escapeHtml(resourceUrl(`${dnsManifest.prefix}/count`, context, { zone: zone.id }))}">查询DNS数量</a>${zone.paused === null ? '' : `<form method="post" action="${escapeHtml(resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.id)}/${action}`, context))}" data-mutation>
    <input type="hidden" name="account" value="${escapeHtml(context.accountId ?? '')}">${confirmationField(context.confirmToken)}
    <button class="btn btn-sm" type="submit">${action === 'resume' ? '恢复' : '暂停'}</button></form>`}
    <a class="btn btn-sm btn-danger" href="${escapeHtml(resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.id)}/delete-confirm`, context))}">删除</a></div>`
}
export function zoneListPage(context: WorkspaceContext, accounts: AccountRow[], result: LiveResult<LivePage<CfZone>> | undefined,
  states: OperationState[], filters: ResourceFilters, noticeHtml?: string): string {
  const account = accounts.find(row => row.id === context.accountId)
  const page = result?.status === 'ok' ? result.data : undefined
  const rows = page?.items.map(zone => `<tr><td data-label="账号">${escapeHtml(account?.name ?? '')}</td>
    <td data-label="Zone"><a href="${escapeHtml(resourceUrl(dnsManifest.prefix, context, { zone: zone.id }))}">${escapeHtml(zone.name)}</a></td>
    <td data-label="生命周期">${statusBadge(zone.status)}</td><td data-label="暂停状态">${zone.paused === null ? '暂停状态未知' : zone.paused ? 'paused · 已暂停' : 'unpaused · 未暂停'}</td>
    <td data-label="分配的 NS">${escapeHtml(joinNs(zone.name_servers) ?? '未返回')}</td>
    <td data-label="操作">${zoneActions(context, zone)}</td></tr>`).join('') ?? ''
  const content = result === undefined ? accountSelectionPrompt()
    : liveReadNote(result) + (page === undefined ? `<a class="btn" href="${escapeHtml(resourceUrl(zoneManifest.prefix, context))}">重新查询</a>`
      : panel('Zone', page.items.length === 0 ? emptyState(page.outOfRange ? '此页无结果或数据已变更' : '还没有匹配的 Zone', '查询仅反映当前凭据的可见范围。')
        : `<div class="table-wrap"><table class="resource-table"><thead><tr><th>账号</th><th>Zone</th><th>生命周期</th><th>暂停状态</th><th>分配的 NS</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>`, `本页 ${page.items.length} 条`)
      + livePagination(page, number => resourceUrl(zoneManifest.prefix, context, { q: filters.q, status: filters.status, page: String(number) })))
  return workspacePage({ context, title: '域名管理', activePath: zoneManifest.prefix, breadcrumbs: [{ label: '域名管理' }],
    lede: '资源来自本次官方查询；翻页期间数据可能变化。',
    actionsHtml: `<a class="btn btn-accent" href="${escapeHtml(resourceUrl(`${zoneManifest.prefix}/new`, context))}">新建 Zone</a>`, noticeHtml,
    content: (result === undefined ? '' : `<form method="get" action="${zoneManifest.prefix}" class="filters"><input type="hidden" name="account" value="${escapeHtml(context.accountId ?? '')}">
      ${field('搜索域名', 'q', filters.q ?? '')}${selectField('生命周期状态', 'status', ZONE_STATUS_FILTERS, filters.status ?? '')}<button class="btn" type="submit">筛选</button></form>`) + content
      + (account === undefined ? '' : panel('最近写入证据', `<div class="panel-body"><p>${escapeHtml(moduleOperationNote(zoneManifest, account, states.filter(state => state.operation === 'write')))}</p></div>`)),
  })
}

export function zoneDeleteConfirmPage(context: WorkspaceContext, account: AccountRow, zone: CfZone, noticeHtml?: string): string {
  return workspacePage({ context, title: '删除 Zone', activePath: zoneManifest.prefix,
    breadcrumbs: [{ label: account.name, href: `/accounts/${encodeURIComponent(account.id)}` },
      { label: zone.name, href: resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.id)}`, context) }, { label: '删除确认' }],
    noticeHtml, content: panel('确认删除', `<div class="panel-body"><p>将删除 ${escapeHtml(account.name)} 的 ${escapeHtml(zone.name)}。此操作不可撤销，可能影响解析与关联服务；旧历史数据不会在本地清除。</p>
      <form method="post" action="${escapeHtml(resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.id)}/delete`, context))}" data-mutation>
      <input type="hidden" name="account" value="${escapeHtml(account.id)}">${confirmationField(context.confirmToken)}
      ${field(`输入当前域名 ${zone.name} 确认`, 'confirm_name', '', 'text', true)}
      <div class="cell-actions"><button class="btn btn-danger" type="submit">确认删除</button>
      <a class="btn" href="${escapeHtml(resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.id)}`, context))}">取消</a></div></form></div>`),
  })
}

export function zoneDetailPage(context: WorkspaceContext, account: AccountRow, zone: CfZone, states: OperationState[], queriedAt: string): string {
  const detailUrl = resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.id)}`, context)
  const paused = zone.paused === null ? '未知' : zone.paused ? '已暂停' : '未暂停'
  return workspacePage({ context, title: zone.name, activePath: zoneManifest.prefix,
    breadcrumbs: [{ label: account.name, href: `/accounts/${encodeURIComponent(account.id)}` },
      { label: '域名管理', href: resourceUrl(zoneManifest.prefix, context) }, { label: zone.name }],
    lede: '生命周期与暂停状态独立显示；资源来自本次官方查询。',
    content: `<nav class="cell-actions" aria-label="域名详情标签"><a class="btn" href="${escapeHtml(detailUrl)}">域名设置</a>
      <a class="btn" href="${escapeHtml(resourceUrl('/dns-records', context, { zone: zone.id }))}">DNS 记录</a></nav>`
      + liveReadNote({ status: 'ok', data: zone, source: 'live', queriedAt })
      + panel('域名设置', `<div class="panel-body"><dl><dt>名称</dt><dd>${escapeHtml(zone.name)}</dd>
      <dt>生命周期</dt><dd>${statusBadge(zone.status)}</dd><dt>暂停状态</dt><dd>${escapeHtml(paused)}</dd>
      <dt>分配的 NS</dt><dd>${escapeHtml(joinNs(zone.name_servers) ?? '未返回')}</dd></dl>
      <p>${escapeHtml(moduleOperationNote(zoneManifest, account, states.filter(state => state.operation === 'write')))}</p>${zoneActions(context, zone)}</div>`),
  })
}
