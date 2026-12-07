/** 安全SSR原语；content/html仅接收服务端构造的片段，动态文案统一转义。 */
import { escapeHtml } from './html'
import { formatShanghaiTime } from './time'
import type { Page } from '../services/workspace'
import type { LivePagination } from '../integrations/cf/pagination'
import type { LiveResult, LiveFailureKind } from '../services/live-read'

export const LIVE_FAILURE_MESSAGES: Readonly<Record<LiveFailureKind, string>> = Object.freeze({
  unauthorized: '认证失败', missing_scope: '操作被拒绝，具体原因未确定', rate_limited: '请求限流',
  timeout: '读取超时', network: '网络失败', validation: '响应校验失败', upstream: '上游服务失败',
})

/** 失败不是空集合；仅展示固定分类与本次查询时间。 */
export function liveReadNote(result: LiveResult<unknown>): string {
  return `<p class="${result.status === 'ok' ? 'hint' : 'error'}">实时读取${result.status === 'error' ? ` · 读取失败：${LIVE_FAILURE_MESSAGES[result.error.kind]} · 数量未知` : ' · 本次查询成功'} · 查询时间：${escapeHtml(formatShanghaiTime(result.queriedAt))}</p>`
}

export function icon(name: string): string {
  const paths: Record<string, string> = {
    grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    users: '<circle cx="9" cy="8" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3M16 5a3 3 0 0 1 0 6M21 21v-3a6 6 0 0 0-3-5"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a18 18 0 0 1 0 18 18 18 0 0 1 0-18"/>',
    workflow: '<rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="15" width="6" height="6" rx="1"/><path d="M9 6h9v9M6 9v9h9"/>',
    refresh: '<path d="M20 7a9 9 0 0 0-15-2L2 8m0-5v5h5M4 17a9 9 0 0 0 15 2l3-3m0 5v-5h-5"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  }
  return `<svg class="icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">${paths[name] ?? paths.list}</svg>`
}
export function statusBadge(label: string, kind: 'neutral' | 'ok' | 'warning' | 'danger' = 'neutral'): string {
  const symbol = { neutral: '·', ok: '✓', warning: '!', danger: '×' }[kind]
  return `<span class="status status-${kind}"><span aria-hidden="true">${symbol}</span>${escapeHtml(label)}</span>`
}
export function emptyState(title: string, hint: string, actionHtml = ''): string {
  return `<div class="empty-state"><h2>${escapeHtml(title)}</h2><p class="muted">${escapeHtml(hint)}</p>${actionHtml}</div>`
}
export function accountSelectionPrompt(): string {
  return emptyState('请选择账号', '请在页面顶部选择账号后读取和搜索资源。')
}
export function panel(title: string, content: string, meta = ''): string {
  return `<section class="panel"><div class="panel-head"><h2>${escapeHtml(title)}</h2><span class="meta">${escapeHtml(meta)}</span></div>${content}</section>`
}
export function field(label: string, name: string, value = '', type = 'text', required = false, range?: { min: number; max: number; step: number }): string {
  return `<div class="field"><label for="${escapeHtml(name)}">${escapeHtml(label)}</label><input id="${escapeHtml(name)}" name="${escapeHtml(name)}" type="${escapeHtml(type)}" value="${escapeHtml(value)}"${required ? ' required' : ''}${range ? ` min="${range.min}" max="${range.max}" step="${range.step}"` : ''}></div>`
}
/** 未识别的深链接值保留为选中项，避免提交时静默扩大查询范围。 */
export function selectField(label: string, name: string, options: readonly { value: string; label: string }[], value = ''): string {
  const choices = options.some(option => option.value === value) ? options : [...options, { value, label: `当前筛选：${value}` }]
  return `<div class="field"><label for="${escapeHtml(name)}">${escapeHtml(label)}</label><select id="${escapeHtml(name)}" name="${escapeHtml(name)}">${choices.map(option => `<option value="${escapeHtml(option.value)}"${option.value === value ? ' selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}</select></div>`
}
/** 原生展开提供防误触与影响说明；formHtml是调用方构造的可信表单，不替代服务端校验。 */
export function deleteConfirmation(description: string, formHtml: string): string {
  return `<details class="delete-confirm"><summary class="btn btn-sm btn-danger">删除</summary><div class="confirm-body"><p>${escapeHtml(description)}</p>${formHtml}</div></details>`
}
export function accountField(accounts: { id: string; name: string }[], accountId?: string): string {
  return `<div class="field"><label for="account">账号</label><select id="account" name="account" required><option value="">请选择账号</option>
    ${accounts.map(account => `<option value="${escapeHtml(account.id)}"${account.id === accountId ? ' selected' : ''}>${escapeHtml(account.name)}</option>`).join('')}</select></div>`
}
export function confirmationField(token: string): string {
  return `<input type="hidden" name="confirm_token" value="${escapeHtml(token)}">`
}
export function pagination(page: Page<unknown>, url: (page: number) => string): string {
  return `<nav class="pagination" aria-label="分页"><span>第 ${page.page} / ${Math.max(1, Math.ceil(page.total / page.pageSize))} 页 · 共 ${page.total} 条</span>
    ${page.page > 1 ? `<a class="btn" href="${escapeHtml(url(page.page - 1))}">上一页</a>` : ''}
    ${page.page * page.pageSize < page.total ? `<a class="btn" href="${escapeHtml(url(page.page + 1))}">下一页</a>` : ''}</nav>`
}

export function livePagination(page: LivePagination, url: (page: number) => string): string {
  return `<nav class="pagination" aria-label="分页"><span>第 ${page.page} 页${page.total === null ? ' · 总数未知' : ` · 共 ${page.total} 条`}</span>
    ${page.outOfRange ? `<span>此页无结果或数据已变更</span><a class="btn" href="${escapeHtml(url(1))}">回首页</a>` : ''}
    ${page.page > 1 && !page.outOfRange ? `<a class="btn" href="${escapeHtml(url(page.page - 1))}">上一页</a>` : ''}
    ${page.nextPage === null ? '' : `<a class="btn" href="${escapeHtml(url(page.nextPage))}">下一页</a>`}</nav>`
}
