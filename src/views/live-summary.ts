/** 原生摘要入口与实时占位组件；数字、状态、时间均以文本表达。 */
import { escapeHtml } from './html'
import { workspacePage, resourceUrl, type WorkspaceContext } from './layout'
import { panel, liveReadNote } from './components'
import type { AccountLiveSummary } from '../services/live-summary'

export function liveResourcePlaceholder(resource: 'zones' | 'workers' | 'dns'): string {
  return `<span data-live-value="${resource}" role="status" aria-live="polite" aria-atomic="true">未查询</span>`
}
export function liveAccountActions(accountId: string): string {
  return `<a class="btn btn-sm" href="/accounts/${encodeURIComponent(accountId)}/summary">查询账号统计</a>
    <button class="btn btn-sm" type="button" data-live-count>统计DNS</button>`
}
export function liveSummaryPage(context: WorkspaceContext, summary: AccountLiveSummary): string {
  const section = (label: string, result: AccountLiveSummary['zones'], actionHtml = '') => panel(label,
    `<div class="panel-body">${liveReadNote(result)}<p>${result.status === 'error' || result.data === null ? '数量未知' : `共 ${result.data} 个`}</p>${actionHtml}</div>`)
  return workspacePage({ context, title: '账号资源统计', activePath: '/accounts',
    breadcrumbs: [{ label: '账号管理', href: '/accounts' }, { label: '资源统计' }],
    lede: '仅展示数量与查询状态，不展示资源明细；数量仅反映当前凭据可见范围，DNS尚未统计。',
    content: section('Zone', summary.zones, `<a class="btn" href="${escapeHtml(resourceUrl('/zones', context))}">查看域名</a>`) + section('Workers 自定义域', summary.workers)
      + `<div class="cell-actions"><a class="btn" href="/accounts/${encodeURIComponent(summary.accountId)}/summary">重新查询统计</a></div>`,
  })
}
