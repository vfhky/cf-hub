/** DNS SSR消费官方资源与本次状态；所有内容按文本转义，不伪造缓存上下文。 */
import { resourceUrl, workspacePage, type WorkspaceContext } from '../../views/layout'
import { panel, field, emptyState, livePagination, liveReadNote, confirmationField, statusBadge } from '../../views/components'
import { escapeHtml } from '../../views/html'
import { moduleOperationNote } from '../../views/operation-note'
import type { AccountRow } from '../../services/cache-types'
import type { DnsFilters } from '../../services/workspace'
import type { OperationState } from '../../services/operation-state'
import type { CfZone } from '../../integrations/cf/resources'
import type { LivePage } from '../../integrations/cf/pagination'
import type { LiveResult } from '../../services/live-read'
import type { DnsCount } from './queries'
import { DNS_WRITABLE_TYPES, DNS_TTL_RANGE, DNS_PRIORITY_RANGE, dnsReadonlyReason, dnsProxyAllowed, type DnsRecord } from './schema'
import { dnsManifest } from './manifest'

export type DnsFormValues = Partial<Record<'type' | 'name' | 'content' | 'ttl' | 'priority' | 'proxied', string>>
export function dnsUrl(context: Pick<WorkspaceContext, 'accountId'>, zoneId: string, path = '', extra: Record<string, string | undefined> = {}): string {
  return resourceUrl(`${dnsManifest.prefix}${path}`, context, { zone: zoneId, ...extra })
}
function hiddenTarget(context: WorkspaceContext, zone: CfZone): string {
  return `<input type="hidden" name="account" value="${escapeHtml(context.accountId!)}"><input type="hidden" name="zone" value="${escapeHtml(zone.id)}">`
}
function recordIdentity(record: DnsRecord): string {
  return `<input type="hidden" name="expected_type" value="${escapeHtml(record.type)}"><input type="hidden" name="expected_name" value="${escapeHtml(record.name)}">`
}
function breadcrumbs(account: AccountRow, zone: CfZone) {
  return [{ label: account.name, href: `/accounts/${encodeURIComponent(account.id)}` },
    { label: '域名管理', href: resourceUrl('/zones', { accountId: account.id }) },
    { label: zone.name, href: dnsUrl({ accountId: account.id }, zone.id) },
    { label: 'DNS 记录', href: dnsUrl({ accountId: account.id }, zone.id) }]
}
function recordActions(context: WorkspaceContext, zoneId: string, record: DnsRecord): string {
  const id = encodeURIComponent(record.id), reason = dnsReadonlyReason(record)
  return reason === null ? `<div class="cell-actions"><a class="btn btn-sm" href="${escapeHtml(dnsUrl(context, zoneId, `/${id}/edit`))}">编辑</a>
    <a class="btn btn-sm btn-danger" href="${escapeHtml(dnsUrl(context, zoneId, `/${id}/delete-confirm`))}">删除</a></div>` : `<p class="muted">${escapeHtml(reason)}</p>`
}
export function dnsListPage(context: WorkspaceContext, account: AccountRow, result: LiveResult<{ zone: CfZone; page: LivePage<DnsRecord> }>, states: OperationState[], filters: DnsFilters): string {
  const data = result.status === 'ok' ? result.data : undefined
  const rows = data?.page.items.map(record => `<tr><td data-label="类型">${statusBadge(record.type)}</td><td data-label="名称"><a href="${escapeHtml(dnsUrl(context, data.zone.id, `/${encodeURIComponent(record.id)}`))}">${escapeHtml(record.name)}</a></td>
    <td data-label="内容">${escapeHtml(record.content ?? '未返回')}</td><td class="cell-nowrap" data-label="TTL">${record.ttl === 1 ? 'Auto' : `${record.ttl} 秒`}</td>
    <td class="cell-nowrap" data-label="代理">${record.proxied === null ? '未知' : record.proxied ? '已代理' : 'DNS-only'}</td><td data-label="操作">${recordActions(context, data.zone.id, record)}</td></tr>`).join('') ?? ''
  return workspacePage({ context, title: data === undefined ? 'DNS 读取结果' : `${data.zone.name} · DNS`, activePath: dnsManifest.prefix,
    breadcrumbs: data === undefined ? [{ label: '域名管理', href: resourceUrl('/zones', context) }, { label: 'DNS 读取结果' }] : breadcrumbs(account, data.zone),
    actionsHtml: data === undefined ? '' : `<a class="btn btn-accent" href="${escapeHtml(dnsUrl(context, data.zone.id, '/new'))}">新建记录</a>`,
    content: liveReadNote(result) + (data === undefined ? `<a class="btn" href="${escapeHtml(dnsUrl(context, filters.zoneId))}">重新查询</a>`
      : `<form method="get" action="${dnsManifest.prefix}" class="filters">${hiddenTarget(context, data.zone)}${field('搜索名称', 'q', filters.q ?? '')}${field('记录类型', 'type', filters.type ?? '')}<button class="btn" type="submit">筛选</button></form>`
      + panel('DNS记录', data.page.items.length === 0 ? emptyState(data.page.outOfRange ? '此页无结果或数据已变更' : '没有匹配的DNS记录', '本次查询仅反映当前凭据可见范围。')
        : `<div class="table-wrap"><table class="resource-table"><thead><tr><th>类型</th><th>名称</th><th>内容</th><th>TTL</th><th>代理</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>`, `本页 ${data.page.items.length} 条`)
      + livePagination(data.page, number => dnsUrl(context, data.zone.id, '', { q: filters.q, type: filters.type, page: String(number) }))
      + `<a class="btn" href="${escapeHtml(dnsUrl(context, data.zone.id, '/count'))}">查询此域名DNS数量</a>`)
      + panel('最近写入证据', `<div class="panel-body"><p>${escapeHtml(moduleOperationNote(dnsManifest, account, states.filter(state => state.operation === 'write'), filters.zoneId))}</p></div>`),
  })
}
export function dnsCountPage(context: WorkspaceContext, zoneId: string, result: LiveResult<DnsCount>): string {
  return workspacePage({ context, title: 'DNS数量', activePath: dnsManifest.prefix,
    breadcrumbs: [{ label: '域名管理', href: resourceUrl('/zones', context) }, { label: 'DNS数量' }],
    content: liveReadNote(result) + panel('此域名DNS数量', `<div class="panel-body"><p>${result.status === 'error' || result.data.count === null ? '数量未知' : `共 ${result.data.count} 条`}</p>
      <a class="btn" href="${escapeHtml(dnsUrl(context, zoneId))}">返回记录列表</a></div>`),
  })
}
export function dnsFormPage(context: WorkspaceContext, account: AccountRow, zone: CfZone, values: DnsFormValues = {}, current?: DnsRecord, noticeHtml?: string): string {
  const type = current?.type ?? ((DNS_WRITABLE_TYPES as readonly string[]).includes(values.type ?? '') ? values.type! : 'A')
  const reason = current && dnsReadonlyReason(current), title = current ? '编辑DNS记录' : '新建DNS记录'
  const defaults: DnsFormValues = current ? { type: current.type, name: current.name, content: current.content ?? '', ttl: String(current.ttl), priority: String(current.priority ?? ''), proxied: current.proxied ? 'on' : '' } : { name: '@', ttl: '1' }
  const fields = { ...defaults, ...values }
  const typePicker = current ? '' : `<form method="get" action="${dnsManifest.prefix}/new" class="filters">${hiddenTarget(context, zone)}<div class="field"><label for="record-type">记录类型</label><select id="record-type" name="type">${DNS_WRITABLE_TYPES.map(value => `<option value="${value}"${value === type ? ' selected' : ''}>${value}</option>`).join('')}</select></div><button class="btn" type="submit">选择类型</button></form>`
  const backLink = `<a class="btn" href="${escapeHtml(dnsUrl(context, zone.id))}">返回记录列表</a>`
  const body = reason ? `<p>${escapeHtml(reason)}</p>${backLink}` : `${typePicker}<form method="post" action="${escapeHtml(dnsUrl(context, zone.id, current ? `/${encodeURIComponent(current.id)}/update` : ''))}" data-mutation>
    ${hiddenTarget(context, zone)}${confirmationField(context.confirmToken)}${current ? recordIdentity(current) : ''}<input type="hidden" name="type" value="${escapeHtml(type)}"><p>类型：${escapeHtml(type)}${current ? '（编辑时不可转换）' : ''}</p>
    <div class="form-grid">${field('记录名称', 'name', fields.name ?? '', 'text', true)}<div class="field"><label for="content">内容</label><textarea id="content" name="content"${type === 'TXT' ? '' : ' required'}>${escapeHtml(fields.content ?? '')}</textarea></div>
    ${field('TTL：1为Auto', 'ttl', fields.ttl ?? '1', 'number', true, DNS_TTL_RANGE)}${type === 'MX' ? field('MX优先级（0–65535）', 'priority', fields.priority ?? '10', 'number', true, DNS_PRIORITY_RANGE) : ''}
    ${dnsProxyAllowed(type, current) ? `<div class="field"><label><input type="checkbox" name="proxied" value="on"${['on', 'true', '1'].includes(fields.proxied ?? '') ? ' checked' : ''}>开启代理（TTL使用Auto）</label></div>` : type === 'CNAME' && current?.proxiable === true ? '<p class="hint">CNAME 扁平化已开启，不能同时开启代理；其他字段仍可编辑。</p>' : ''}</div>
    <p class="hint">@为根域名；非当前Zone后缀且不带结尾点的名称按相对名称补后缀。普通Zone TTL最低60秒，30–59秒需套餐支持，CF作最终校验。TXT保持原文本。高级字段以实时读取为准并按白名单保留。</p>
    <div class="cell-actions"><button class="btn btn-accent" type="submit">${current ? '确认保存' : '确认创建'}</button>${backLink}</div></form>`
  return workspacePage({ context, title, activePath: dnsManifest.prefix, breadcrumbs: [...breadcrumbs(account, zone), { label: title }], noticeHtml,
    content: panel(title, `<div class="panel-body">${body}</div>`) })
}
function recordDetails(record: DnsRecord): string {
  return `<dl><dt>记录ID</dt><dd>${escapeHtml(record.id)}</dd><dt>类型</dt><dd>${escapeHtml(record.type)}</dd><dt>名称</dt><dd>${escapeHtml(record.name)}</dd>
    <dt>内容</dt><dd>${escapeHtml(record.content ?? '未返回')}</dd><dt>TTL</dt><dd>${record.ttl === 1 ? 'Auto' : `${record.ttl} 秒`}</dd>
    <dt>代理</dt><dd>${record.proxied === null ? '未知' : record.proxied ? '已代理' : 'DNS-only'}</dd>${record.type === 'MX' ? `<dt>MX优先级</dt><dd>${record.priority ?? '未知'}</dd>` : ''}</dl>`
}
export function dnsDetailPage(context: WorkspaceContext, account: AccountRow, zone: CfZone, record: DnsRecord, noticeHtml?: string): string {
  return workspacePage({ context, title: record.name, activePath: dnsManifest.prefix, breadcrumbs: [...breadcrumbs(account, zone), { label: record.type }], noticeHtml,
    content: panel('记录详情', `<div class="panel-body">${recordDetails(record)}
      ${recordActions(context, zone.id, record)}<details><summary>结构化数据及元信息</summary><pre>${escapeHtml(JSON.stringify(record.raw, null, 2))}</pre></details></div>`) })
}
export function dnsDeletePage(context: WorkspaceContext, account: AccountRow, zone: CfZone, record: DnsRecord, noticeHtml?: string): string {
  const reason = dnsReadonlyReason(record)
  const cancelLink = `<a class="btn" href="${escapeHtml(dnsUrl(context, zone.id, `/${encodeURIComponent(record.id)}`))}">取消</a>`
  return workspacePage({ context, title: '删除DNS记录', activePath: dnsManifest.prefix, breadcrumbs: [...breadcrumbs(account, zone), { label: '删除确认' }], noticeHtml,
    content: panel('确认删除', `<div class="panel-body"><p>账号：${escapeHtml(account.name)}；域名：${escapeHtml(zone.name)}；记录：${escapeHtml(record.type)} ${escapeHtml(record.name)}（${escapeHtml(record.id)}）。删除不可撤销，可能影响解析或验证。</p>
      ${recordDetails(record)}
      ${reason ? `<p>${escapeHtml(reason)}</p>${cancelLink}` : `<form method="post" action="${escapeHtml(dnsUrl(context, zone.id, `/${encodeURIComponent(record.id)}/delete`))}" data-mutation>${hiddenTarget(context, zone)}${confirmationField(context.confirmToken)}${recordIdentity(record)}<div class="cell-actions"><button class="btn btn-danger" type="submit">确认删除此记录</button>${cancelLink}</div></form>`}</div>`) })
}
