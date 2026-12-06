/** Zone SSR内容；上下文经服务端归属核对，所有动态文案转义。 */
import { workspacePage, resourceUrl, type WorkspaceContext } from '../../views/layout'
import { panel, statusBadge, field, emptyState, pagination, accountField, confirmationField } from '../../views/components'
import type { Page, ResourceFilters } from '../../services/workspace'
import { escapeHtml } from '../../views/html'
import { moduleOperationNote } from '../../views/operation-note'
import { zoneManifest } from './manifest'
import type { AccountRow, ZoneRow } from '../../services/cache-types'
import type { OperationState } from '../../services/operation-state'

export function zoneCreatePage(context: WorkspaceContext, values: { name?: string } = {}, noticeHtml?: string): string {
  return workspacePage({ context, title: '新建 Zone', activePath: zoneManifest.prefix,
    breadcrumbs: [{ label: '域名管理', href: resourceUrl(zoneManifest.prefix, context) }, { label: '新建 Zone' }],
    noticeHtml, content: panel('新建 Zone', `<div class="panel-body"><form method="post" action="${escapeHtml(resourceUrl(zoneManifest.prefix, context))}" data-mutation>
      <div class="form-grid">${accountField(context.accounts, context.accountId)}${field('域名', 'name', values.name ?? '', 'text', true)}</div>
      ${confirmationField(context.confirmToken)}<button class="btn btn-accent" type="submit">创建</button></form>
      <p class="hint">创建后显示 Cloudflare 分配的 NS；激活由 Cloudflare 处理。</p></div>`),
  })
}
function zoneActions(context: WorkspaceContext, zone: ZoneRow): string {
  const scope = { accountId: zone.account_id }
  const action = zone.paused === 1 ? 'resume' : 'pause'
  return `<div class="cell-actions"><form method="post" action="${escapeHtml(resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.zone_id)}/${action}`, scope))}" data-mutation>
    <input type="hidden" name="account" value="${escapeHtml(zone.account_id)}">${confirmationField(context.confirmToken)}
    <button class="btn btn-sm" type="submit">${action === 'resume' ? '恢复' : '暂停'}</button></form>
    <a class="btn btn-sm btn-danger" href="${escapeHtml(resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.zone_id)}/delete-confirm`, scope))}">删除</a></div>`
}
export function zoneListPage(context: WorkspaceContext, accounts: AccountRow[], page: Page<ZoneRow>, states: OperationState[], filters: ResourceFilters, noticeHtml?: string): string {
  const rows = page.rows.map(zone => {
    const account = accounts.find(row => row.id === zone.account_id)
    return `<tr><td data-label="账号">${escapeHtml(account?.name ?? zone.account_id)}</td>
      <td data-label="Zone"><a href="${escapeHtml(resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.zone_id)}`, { accountId: zone.account_id }))}">${escapeHtml(zone.name)}</a>
      ${zone.visibility === 'unseen' ? '<p class="muted">可能已删除或权限范围变化，保留旧缓存</p>' : ''}</td>
      <td data-label="生命周期">${statusBadge(zone.status)}</td><td data-label="暂停状态">${zone.paused === null ? '暂停状态未知' : zone.paused === 1 ? 'paused · 已暂停' : 'unpaused · 未暂停'}</td>
      <td data-label="分配的 NS">${escapeHtml(zone.assigned_ns ?? '未返回')}</td>
      <td data-label="实际操作状态">${escapeHtml(moduleOperationNote(zoneManifest, account, states))}</td><td data-label="操作">${zoneActions(context, zone)}</td></tr>`
  }).join('')
  const notes = accounts.filter(account => context.accountId === undefined || context.accountId === account.id)
    .map(account => `<p>${escapeHtml(account.name)}：${escapeHtml(moduleOperationNote(zoneManifest, account, states))}</p>`).join('')
  return workspacePage({ context, title: '域名管理', activePath: zoneManifest.prefix, breadcrumbs: [{ label: '域名管理' }],
    actionsHtml: `<a class="btn btn-accent" href="${escapeHtml(resourceUrl(`${zoneManifest.prefix}/new`, context))}">新建 Zone</a>`, noticeHtml,
    content: `<form method="get" action="${zoneManifest.prefix}" class="filters"><input type="hidden" name="account" value="${escapeHtml(context.accountId ?? '')}">
      ${field('搜索域名', 'q', filters.q ?? '')}${field('生命周期状态', 'status', filters.status ?? '')}<button class="btn" type="submit">筛选</button></form>`
      + panel('Zone', page.rows.length === 0 ? emptyState('还没有匹配的 Zone', '先选择账号并同步；空缓存不证明Cloudflare资源为空。')
        : `<div class="table-wrap"><table class="resource-table"><thead><tr><th>账号</th><th>Zone</th><th>生命周期</th><th>暂停状态</th><th>分配的 NS</th><th>实际操作状态</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>`, `共 ${page.total} 条`)
      + pagination(page, number => resourceUrl(zoneManifest.prefix, context, { q: filters.q, status: filters.status, page: String(number) }))
      + panel('实际调用状态', `<div class="panel-body">${notes}<form method="post" action="${escapeHtml(resourceUrl(`${zoneManifest.prefix}/sync`, context))}">
        <input type="hidden" name="account" value="${escapeHtml(context.accountId ?? '')}">${confirmationField(context.confirmToken)}<button class="btn" type="submit">同步</button></form></div>`),
  })
}

export function zoneDeleteConfirmPage(context: WorkspaceContext, account: AccountRow, zone: ZoneRow, noticeHtml?: string): string {
  return workspacePage({ context, title: '删除 Zone', activePath: zoneManifest.prefix,
    breadcrumbs: [{ label: account.name, href: `/accounts/${encodeURIComponent(account.id)}` },
      { label: zone.name, href: resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.zone_id)}`, context) }, { label: '删除确认' }],
    noticeHtml, content: panel('确认删除', `<div class="panel-body"><p>将删除 ${escapeHtml(account.name)} 的 ${escapeHtml(zone.name)} 及本地关联 DNS 缓存。此操作不可撤销，可能影响解析与关联服务。</p>
      <form method="post" action="${escapeHtml(resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.zone_id)}/delete`, context))}" data-mutation>
      <input type="hidden" name="account" value="${escapeHtml(account.id)}">
      <input type="hidden" name="confirm_token" value="${escapeHtml(context.confirmToken)}">
      ${field(`输入当前域名 ${zone.name} 确认`, 'confirm_name', '', 'text', true)}
      <div class="cell-actions"><button class="btn btn-danger" type="submit">确认删除</button>
      <a class="btn" href="${escapeHtml(resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.zone_id)}`, context))}">取消</a></div></form></div>`),
  })
}

export function zoneDetailPage(context: WorkspaceContext, account: AccountRow, zone: ZoneRow, states: OperationState[]): string {
  const detailUrl = resourceUrl(`${zoneManifest.prefix}/${encodeURIComponent(zone.zone_id)}`, context)
  const paused = zone.paused === null ? '未知' : zone.paused === 1 ? '已暂停' : '未暂停'
  return workspacePage({ context, title: zone.name, activePath: zoneManifest.prefix,
    breadcrumbs: [{ label: account.name, href: `/accounts/${encodeURIComponent(account.id)}` },
      { label: '域名管理', href: resourceUrl(zoneManifest.prefix, context) }, { label: zone.name }],
    lede: '生命周期与暂停状态独立显示；普通页面仅查看本地缓存。',
    content: `<nav class="cell-actions" aria-label="域名详情标签"><a class="btn" href="${escapeHtml(detailUrl)}">域名设置</a>
      <a class="btn" href="${escapeHtml(resourceUrl('/dns-records', context, { zone: zone.zone_id }))}">DNS 记录</a></nav>`
      + panel('域名设置', `<div class="panel-body"><dl><dt>名称</dt><dd>${escapeHtml(zone.name)}</dd>
      <dt>生命周期</dt><dd>${statusBadge(zone.status)}</dd><dt>暂停状态</dt><dd>${escapeHtml(paused)}</dd>
      <dt>分配的 NS</dt><dd>${escapeHtml(zone.assigned_ns ?? '未返回')}</dd></dl>
      ${zone.visibility === 'unseen' ? '<p class="muted">可能已删除或权限范围变化，保留旧缓存</p>' : ''}
      <p>${escapeHtml(moduleOperationNote(zoneManifest, account, states))}</p>${zoneActions(context, zone)}</div>`),
  })
}
