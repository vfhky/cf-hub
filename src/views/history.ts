/** 同步和审计的只读SSR；游标仅解析已知进度字段，不把原始JSON当诊断内容回显。 */
import { workspacePage, publicPage, resourceUrl, type WorkspaceContext } from './layout'
import { escapeHtml } from './html'
import { formatShanghaiTime } from './time'
import { panel, pagination, emptyState, statusBadge, field } from './components'
import { readSyncCursor } from '../sync/cursor'
import { decodeSyncScope } from '../sync/scope'
import type { ModuleManifest } from '../modules/types'
import type { Page, WorkspaceSyncRun, AuditRow, SyncFilters, AuditFilters } from '../services/workspace'

export function syncRetiredPage(href: string): string {
  return publicPage('同步已停用', `<h1>同步已停用</h1><p>资源现在实时读取，历史轮次不会自动续跑。</p><a class="btn" href="${escapeHtml(href)}">查看实时资源</a>`)
}

export function syncRunsPage(context: WorkspaceContext, page: Page<WorkspaceSyncRun>, modules: readonly ModuleManifest[], filters: SyncFilters): string {
  const rows = page.rows.map(run => {
    const cursor = readSyncCursor(run.cursor)
    let target = '目标未知', href: string | undefined
    try {
      const scope = decodeSyncScope(run.scope_key)
      target = scope.accountId === undefined ? '全部账号' : context.accounts.find(account => account.id === scope.accountId)?.name ?? scope.accountId
      if (scope.zoneId !== undefined) target += ` / ${scope.zoneId}`
      const module = modules.find(item => (item.syncHistory ?? item.sync)?.taskId === run.task)
      if (module) href = resourceUrl(module.prefix, scope, { zone: scope.zoneId })
    } catch { /* 畸形历史作用域不生成资源链接。 */ }
    const progress = cursor === null ? '进度不可用' : `账号 ${cursor.accountIndex} / ${cursor.accounts.length} · 当前页 ${cursor.page}`
    const note = cursor?.version === 2 && cursor.restartReason === 'cache_changed' ? '历史资源副本曾变更'
      : cursor?.version === 2 && cursor.hadFailures ? '历史轮次包含失败，不代表当前读取结果' : ''
    return `<tr><td data-label="轮次">${escapeHtml(run.id)}</td><td data-label="任务">${escapeHtml(run.task)}</td>
      <td data-label="目标">${escapeHtml(target)}</td><td data-label="状态">${statusBadge(run.status, run.status === 'failed' ? 'danger' : run.status === 'ok' ? 'ok' : 'neutral')}</td>
      <td data-label="进度">${escapeHtml(progress)}<p>${escapeHtml(note)}</p></td>
      <td data-label="下次可执行">${escapeHtml(formatShanghaiTime(run.next_attempt_at ?? ''))}</td>
      <td data-label="资源入口">${href === undefined ? '—' : `<a class="btn btn-sm" href="${escapeHtml(href)}">查看实时资源</a>`}</td></tr>`
  }).join('')
  return workspacePage({ context, title: '同步历史', activePath: '/sync-runs', breadcrumbs: [{ label: '同步历史' }],
    lede: '只读保留的同步历史；资源同步已停用，历史轮次不会自动续跑。',
    content: `<form method="get" action="/sync-runs" class="filters"><input type="hidden" name="account" value="${escapeHtml(context.accountId ?? '')}">
      ${field('任务', 'task', filters.task ?? '')}${field('状态', 'status', filters.status ?? '')}<button class="btn" type="submit">筛选</button></form>`
      + panel('同步轮次', page.rows.length === 0 ? emptyState('没有匹配的同步历史', '调整账号、任务或状态筛选。')
      : `<div class="table-wrap"><table class="resource-table"><thead><tr><th>轮次</th><th>任务</th><th>目标</th><th>状态</th><th>进度</th><th>下次可执行</th><th>资源入口</th></tr></thead><tbody>${rows}</tbody></table></div>`)
      + pagination(page, number => resourceUrl('/sync-runs', context, { task: filters.task, status: filters.status, page: String(number) })),
  })
}
export function auditPage(context: WorkspaceContext, page: Page<AuditRow>, filters: AuditFilters): string {
  const rows = page.rows.map(row => `<tr><td data-label="时间">${escapeHtml(formatShanghaiTime(row.ts))}</td><td data-label="账号">${escapeHtml(row.account ?? '—')}</td>
    <td data-label="动作">${escapeHtml(row.action)}</td><td data-label="目标">${escapeHtml(row.target ?? '—')}</td>
    <td data-label="结果">${statusBadge(row.result, row.result === 'ok' ? 'ok' : row.result === 'failed' ? 'danger' : 'neutral')}</td>
    <td data-label="请求 ID">${escapeHtml(row.request_id ?? '—')}</td></tr>`).join('')
  return workspacePage({ context, title: '审计日志', activePath: '/audit', breadcrumbs: [{ label: '审计日志' }],
    lede: '只读已有审计记录；历史账号字段可能是D1身份或CF身份，不用于缓存归属判断。',
    content: `<form method="get" action="/audit" class="filters"><input type="hidden" name="account" value="${escapeHtml(context.accountId ?? '')}">
      ${field('动作', 'action', filters.action ?? '')}${field('结果', 'result', filters.result ?? '')}<button class="btn" type="submit">筛选</button></form>`
      + panel('操作记录', page.rows.length === 0 ? emptyState('没有匹配的审计记录', '调整账号、动作或结果筛选。')
      : `<div class="table-wrap"><table class="resource-table"><thead><tr><th>时间</th><th>账号</th><th>动作</th><th>目标</th><th>结果</th><th>请求 ID</th></tr></thead><tbody>${rows}</tbody></table></div>`)
      + pagination(page, number => resourceUrl('/audit', context, { action: filters.action, result: filters.result, page: String(number) })),
  })
}
