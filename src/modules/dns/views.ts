/** DNS SSR只展示已核对的本地上下文；所有DNS内容和元信息按文本转义。 */
import { resourceUrl, workspacePage, type WorkspaceContext } from '../../views/layout'
import { panel, field, emptyState, pagination, confirmationField, statusBadge } from '../../views/components'
import { escapeHtml } from '../../views/html'
import { moduleOperationNote } from '../../views/operation-note'
import type { AccountRow, ZoneRow, DnsRecordRow } from '../../services/cache-types'
import type { Page, DnsFilters } from '../../services/workspace'
import type { OperationState } from '../../services/operation-state'
import type { SyncRunRow } from '../../sync/run-state'
import { DNS_WRITABLE_TYPES, parseDnsRecord, dnsReadonlyReason, type DnsRecord } from './schema'
import { dnsManifest } from './manifest'

export type DnsFormValues = Partial<Record<'type' | 'name' | 'content' | 'ttl' | 'priority' | 'proxied', string>>
export function dnsUrl(context: Pick<WorkspaceContext, 'accountId'>, zoneId: string, path = '', extra: Record<string, string | undefined> = {}): string {
  return resourceUrl(`${dnsManifest.prefix}${path}`, context, { zone: zoneId, ...extra })
}
function hiddenTarget(context: WorkspaceContext, zone: ZoneRow): string {
  return `<input type="hidden" name="account" value="${escapeHtml(context.accountId!)}"><input type="hidden" name="zone" value="${escapeHtml(zone.zone_id)}">`
}
function breadcrumbs(account: AccountRow, zone: ZoneRow) {
  return [{ label: account.name, href: `/accounts/${encodeURIComponent(account.id)}` },
    { label: zone.name, href: resourceUrl(`/zones/${encodeURIComponent(zone.zone_id)}`, { accountId: account.id }) },
    { label: 'DNS 记录', href: dnsUrl({ accountId: account.id }, zone.zone_id) }]
}
function recordActions(context: WorkspaceContext, zoneId: string, record: DnsRecord): string {
  const id = encodeURIComponent(record.id)
  const reason = dnsReadonlyReason(record)
  return reason === null ? `<div class="cell-actions"><a class="btn btn-sm" href="${escapeHtml(dnsUrl(context, zoneId, `/${id}/edit`))}">编辑</a>
    <a class="btn btn-sm btn-danger" href="${escapeHtml(dnsUrl(context, zoneId, `/${id}/delete-confirm`))}">删除</a></div>` : `<p class="muted">${escapeHtml(reason)}</p>`
}
export function dnsPickerPage(context: WorkspaceContext, zones: Page<ZoneRow>, noticeHtml?: string): string {
  return workspacePage({ context, title: 'DNS 解析', activePath: dnsManifest.prefix, breadcrumbs: [{ label: 'DNS 解析' }], noticeHtml,
    content: panel('先选择账号和域名', `<div class="panel-body"><p>DNS同步和变更必须明确指定一个账号内的一个Zone。</p>
      ${zones.rows.map(zone => `<p><a href="${escapeHtml(dnsUrl({ accountId: zone.account_id }, zone.zone_id))}">${escapeHtml(context.accounts.find(account => account.id === zone.account_id)?.name ?? zone.account_id)} · ${escapeHtml(zone.name)}</a></p>`).join('')}
      ${zones.rows.length === 0 ? emptyState('还没有可选域名', '请先添加账号并同步Zone。') : ''}</div>`)
      + pagination(zones, page => resourceUrl(dnsManifest.prefix, context, { page: String(page) })),
  })
}
export function dnsListPage(context: WorkspaceContext, account: AccountRow, zone: ZoneRow, page: Page<DnsRecordRow>, states: OperationState[], active: SyncRunRow | undefined, filters: DnsFilters, noticeHtml?: string): string {
  const read = states.find(state => state.operation === 'read')
  const stateNote = active ? `${active.status === 'running' ? '同步进行中' : '等待续跑'}${active.next_attempt_at ? `，下次可执行：${active.next_attempt_at}` : ''}`
    : read?.result === 'failed' ? '最近同步失败，显示旧缓存' : read === undefined ? '尚未完成同步' : '最近完整同步成功'
  const rows = page.rows.map(row => {
    const record = parseDnsRecord(JSON.parse(row.record_json))
    return `<tr><td data-label="类型">${statusBadge(record.type)}</td><td data-label="名称"><a href="${escapeHtml(dnsUrl(context, zone.zone_id, `/${encodeURIComponent(record.id)}`))}">${escapeHtml(record.name)}</a></td>
      <td data-label="内容">${escapeHtml(record.content ?? '未返回')}</td><td class="cell-nowrap" data-label="TTL">${record.ttl === 1 ? 'Auto' : `${record.ttl} 秒`}</td>
      <td class="cell-nowrap" data-label="代理">${record.proxied === null ? '未知' : record.proxied ? '已代理' : 'DNS-only'}</td><td data-label="操作">${recordActions(context, zone.zone_id, record)}</td></tr>`
  }).join('')
  const empty = !filters.q && !filters.type && read?.result === 'ok' && !active ? '完整同步后缓存为空' : '没有匹配的缓存记录'
  return workspacePage({ context, title: `${zone.name} · DNS`, activePath: dnsManifest.prefix, breadcrumbs: breadcrumbs(account, zone),
    actionsHtml: `<a class="btn btn-accent" href="${escapeHtml(dnsUrl(context, zone.zone_id, '/new'))}">新建记录</a>`, noticeHtml,
    content: panel('同步与实际操作状态', `<div class="panel-body"><p>${escapeHtml(stateNote)}</p><p>${escapeHtml(moduleOperationNote(dnsManifest, account, states, zone.zone_id))}</p>
      ${zone.visibility === 'unseen' ? '<p>本轮Zone列表未见，可能已删除或权限范围变化；保留旧缓存。</p>' : ''}
      <form method="post" action="${escapeHtml(dnsUrl(context, zone.zone_id, '/sync'))}">${hiddenTarget(context, zone)}<button class="btn" type="submit">同步DNS</button></form></div>`)
      + `<form method="get" action="${dnsManifest.prefix}" class="filters">${hiddenTarget(context, zone)}${field('搜索名称', 'q', filters.q ?? '')}${field('记录类型', 'type', filters.type ?? '')}<button class="btn" type="submit">筛选</button></form>`
      + panel('DNS记录', page.rows.length === 0 ? emptyState(empty, '普通页面只读D1；空缓存或过滤结果不证明CF当前集合为空。')
        : `<div class="table-wrap"><table class="resource-table"><thead><tr><th>类型</th><th>名称</th><th>内容</th><th>TTL</th><th>代理</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>`, `共 ${page.total} 条`)
      + pagination(page, number => dnsUrl(context, zone.zone_id, '', { q: filters.q, type: filters.type, page: String(number) })),
  })
}
export function dnsFormPage(context: WorkspaceContext, account: AccountRow, zone: ZoneRow, values: DnsFormValues = {}, current?: DnsRecord, noticeHtml?: string): string {
  const type = current?.type ?? ((DNS_WRITABLE_TYPES as readonly string[]).includes(values.type ?? '') ? values.type! : 'A')
  const reason = current && dnsReadonlyReason(current)
  const title = current ? '编辑DNS记录' : '新建DNS记录'
  const defaults: DnsFormValues = current ? { type: current.type, name: current.name, content: current.content ?? '', ttl: String(current.ttl), priority: String(current.priority ?? ''), proxied: current.proxied ? 'on' : '' } : { name: '@', ttl: '1' }
  const fields = { ...defaults, ...values }
  const typePicker = current ? '' : `<form method="get" action="${dnsManifest.prefix}/new" class="filters">${hiddenTarget(context, zone)}<div class="field"><label for="record-type">记录类型</label><select id="record-type" name="type">${DNS_WRITABLE_TYPES.map(value => `<option value="${value}"${value === type ? ' selected' : ''}>${value}</option>`).join('')}</select></div><button class="btn" type="submit">选择类型</button></form>`
  const body = reason ? `<p>${escapeHtml(reason)}</p>` : `${typePicker}<form method="post" action="${escapeHtml(dnsUrl(context, zone.zone_id, current ? `/${encodeURIComponent(current.id)}/update` : ''))}" data-mutation>
    ${hiddenTarget(context, zone)}${confirmationField(context.confirmToken)}<input type="hidden" name="type" value="${escapeHtml(type)}"><p>类型：${escapeHtml(type)}${current ? '（编辑时不可转换）' : ''}</p>
    <div class="form-grid">${field('记录名称', 'name', fields.name ?? '', 'text', true)}<div class="field"><label for="content">内容</label><textarea id="content" name="content"${type === 'TXT' ? '' : ' required'}>${escapeHtml(fields.content ?? '')}</textarea></div>
    ${field('TTL：1为Auto', 'ttl', fields.ttl ?? '1', 'number', true)}${type === 'MX' ? field('MX优先级（0–65535）', 'priority', fields.priority ?? '10', 'number', true) : ''}
    ${['A', 'AAAA', 'CNAME'].includes(type) && (!current || current.proxiable === true) ? `<div class="field"><label><input type="checkbox" name="proxied" value="on"${['on', 'true', '1'].includes(fields.proxied ?? '') ? ' checked' : ''}>开启代理（TTL使用Auto）</label></div>` : ''}</div>
    <p class="hint">@为根域名；非当前Zone后缀且不带结尾点的名称按相对名称补后缀。普通Zone TTL最低60秒，30–59秒需套餐支持，CF作最终校验。TXT保持原文本。高级字段以实时读取为准并按白名单保留。</p>
    <button class="btn btn-accent" type="submit">${current ? '确认保存' : '确认创建'}</button></form>`
  return workspacePage({ context, title, activePath: dnsManifest.prefix, breadcrumbs: [...breadcrumbs(account, zone), { label: title }], noticeHtml,
    content: panel(title, `<div class="panel-body">${body}<a class="btn" href="${escapeHtml(dnsUrl(context, zone.zone_id))}">返回记录列表</a></div>`) })
}
export function dnsDetailPage(context: WorkspaceContext, account: AccountRow, zone: ZoneRow, record: DnsRecord, noticeHtml?: string): string {
  return workspacePage({ context, title: record.name, activePath: dnsManifest.prefix, breadcrumbs: [...breadcrumbs(account, zone), { label: record.type }], noticeHtml,
    content: panel('记录详情', `<div class="panel-body"><dl><dt>记录ID</dt><dd>${escapeHtml(record.id)}</dd><dt>类型</dt><dd>${escapeHtml(record.type)}</dd><dt>内容</dt><dd>${escapeHtml(record.content ?? '未返回')}</dd><dt>TTL</dt><dd>${record.ttl === 1 ? 'Auto' : record.ttl}</dd></dl>
      ${recordActions(context, zone.zone_id, record)}<details><summary>结构化数据及元信息</summary><pre>${escapeHtml(JSON.stringify(record.raw, null, 2))}</pre></details></div>`) })
}
export function dnsDeletePage(context: WorkspaceContext, account: AccountRow, zone: ZoneRow, record: DnsRecord, noticeHtml?: string): string {
  const reason = dnsReadonlyReason(record)
  return workspacePage({ context, title: '删除DNS记录', activePath: dnsManifest.prefix, breadcrumbs: [...breadcrumbs(account, zone), { label: '删除确认' }], noticeHtml,
    content: panel('确认删除', `<div class="panel-body"><p>账号：${escapeHtml(account.name)}；域名：${escapeHtml(zone.name)}；记录：${escapeHtml(record.type)} ${escapeHtml(record.name)}（${escapeHtml(record.id)}）。删除不可撤销，可能影响解析或验证。</p>
      ${reason ? `<p>${escapeHtml(reason)}</p>` : `<form method="post" action="${escapeHtml(dnsUrl(context, zone.zone_id, `/${encodeURIComponent(record.id)}/delete`))}" data-mutation>${hiddenTarget(context, zone)}${confirmationField(context.confirmToken)}<button class="btn btn-danger" type="submit">确认删除此记录</button></form>`}
      <a class="btn" href="${escapeHtml(dnsUrl(context, zone.zone_id, `/${encodeURIComponent(record.id)}`))}">取消</a></div>`) })
}
