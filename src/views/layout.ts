/** 公共页面文档与账号工作台壳；URL是上下文SSOT，视图不读数据库或调用CF。 */
import { name as APP_NAME } from '../../package.json'
import { escapeHtml } from './html'
import { brandMark, FAVICON_PATH } from './brand'
import { icon } from './components'
import { buildNavigation, buildNavigationGroups, type NavigationItem } from './navigation'
import type { AccountOption } from '../services/cache-types'

export interface WorkspaceContext { accounts: AccountOption[]; accountId?: string; confirmToken: string; navigation: NavigationItem[]; navigationGroups?: Readonly<Record<string, string>> }
export interface Breadcrumb { label: string; href?: string }
function localHref(value: string): string {
  if (!/^\/(?!\/)[^\\\u0000- \u007f]*$/.test(value)) throw new Error('必须是本地路径')
  return value
}
export function resourceUrl(prefix: string, context: Pick<WorkspaceContext, 'accountId'>, extra: Record<string, string | undefined> = {}): string {
  localHref(prefix)
  if (/[?#]/.test(prefix)) throw new Error('路径不能包含查询或片段')
  const params = new URLSearchParams()
  if (context.accountId !== undefined && context.accountId !== '') params.set('account', context.accountId)
  for (const [key, value] of Object.entries(extra)) if (value !== undefined && value !== '') params.set(key, value)
  return `${prefix}${params.size === 0 ? '' : `?${params}`}`
}
export function pageDocument(title: string, body: string, bodyClass = '', documentTitle?: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(documentTitle ?? `${title} · ${APP_NAME}`)}</title><link rel="icon" type="image/svg+xml" href="${FAVICON_PATH}"><link rel="stylesheet" href="/assets/app.css"><script src="/assets/app.js" defer></script>
</head><body${bodyClass ? ` class="${escapeHtml(bodyClass)}"` : ''}>${body}</body></html>`
}
export function publicPage(title: string, content: string): string {
  return pageDocument(title, `<main class="card"><div class="brand">${brandMark()}<span class="brand-name">${escapeHtml(APP_NAME)}</span></div>${content}</main>`, 'public-page')
}
export function workspacePage(options: { context: WorkspaceContext; title: string; breadcrumbs: Breadcrumb[]; content: string;
  activePath?: string; lede?: string; noticeHtml?: string; actionsHtml?: string; documentTitle?: string }): string {
  const { context, title, content } = options
  const modulePath = options.activePath ?? '/dashboard'
  const activePath = context.navigationGroups?.[modulePath] ?? modulePath
  const accountPlaceholder = context.navigation.find(item => item.prefix === activePath)?.accountRequired ? '请选择账号' : '全部账号'
  const nav = context.navigation.map(item => `<a href="${escapeHtml(resourceUrl(item.prefix, context))}"${item.prefix === activePath ? ' aria-current="page"' : ''}>${icon(item.icon)}<span>${escapeHtml(item.label)}</span></a>`).join('')
  const accounts = context.accounts.map(account => `<option value="${escapeHtml(account.id)}"${account.id === context.accountId ? ' selected' : ''}>${escapeHtml(account.name)}</option>`).join('')
  const crumbs = options.breadcrumbs.map(crumb => `<li>${crumb.href === undefined ? escapeHtml(crumb.label)
    : `<a href="${escapeHtml(localHref(crumb.href))}">${escapeHtml(crumb.label)}</a>`}</li>`).join('')
  return pageDocument(title, `<a class="skip-link" href="#main-content">跳到正文</a><div class="workspace">
<details class="workspace-sidebar" open><summary>导航菜单</summary><div class="sidebar-content">
<a class="brand" href="/dashboard">${brandMark()}<span class="brand-name">${escapeHtml(APP_NAME)}</span></a>
<p class="sidebar-caption">账号工作台</p><nav aria-label="主导航">${nav}</nav><p class="sidebar-foot">实时资源 · 安全操作</p></div></details>
<div class="workspace-main"><header class="workspace-topbar">
<form id="account-context" method="get" action="${escapeHtml(resourceUrl(activePath, {}))}"><label for="context-account">当前账号</label>
<select id="context-account" name="account" data-account-switch><option value="">${accountPlaceholder}</option>${accounts}</select><button class="btn btn-sm" type="submit">切换</button><a class="btn btn-sm" href="/accounts">更多账号</a></form>
<div class="topbar-actions"><button class="btn btn-sm" type="button" data-theme-toggle>主题：自动</button>
<form method="post" action="/logout"><button class="btn btn-sm" type="submit">登出</button></form></div></header>
<main id="main-content" tabindex="-1"><nav class="breadcrumbs" aria-label="面包屑"><ol>${crumbs}</ol></nav>
<div class="page-heading"><div><p class="eyebrow">Cloud workspace</p><h1>${escapeHtml(title)}</h1>${options.lede ? `<p class="lede">${escapeHtml(options.lede)}</p>` : ''}</div>${options.actionsHtml ?? ''}</div>
${options.noticeHtml === undefined ? '' : `<div class="operation-notice" role="status">${options.noticeHtml}</div>`}${content}</main></div></div>`, 'workspace-body', options.documentTitle)
}
export function basicWorkspaceContext(accounts: AccountOption[], confirmToken: string, accountId?: string): WorkspaceContext {
  return { accounts, confirmToken, accountId, navigation: buildNavigation(), navigationGroups: buildNavigationGroups() }
}
