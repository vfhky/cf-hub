/**
 * 账号面板模板（spec §7.2、§11）。
 *
 * 服务端渲染，无独立前端构建。动态值一律经 `escapeHtml` 转义。
 * 无内联脚本/内联样式（严格 CSP 的前提）：样式只走 `/assets/app.css`。
 *
 * 不变量：
 * - 不回显 Token 明文/密文/nonce：本模板只接收账号的展示字段。
 * - 建账号表单字段名固定 `name` / `cf_account_id` / `token`，提交到 `/accounts`。
 */

import { escapeHtml } from './html'
import { basicWorkspaceContext, workspacePage, resourceUrl, type WorkspaceContext } from './layout'
import { pagination } from './components'
import type { Page } from '../services/workspace'
import type { AccountRow } from '../services/cache-types'
import type { OperationState } from '../services/operation-state'
import { accountOperationNote } from './operation-note'
import { panel, statusBadge, deleteConfirmation } from './components'
import { CF_SCOPES } from '../integrations/cf/scopes'
import { liveResourcePlaceholder, liveAccountActions } from './live-summary'

/** 账号面板要渲染的一行（**不含密文/nonce**）。 */
export interface AccountRowView {
  id: string
  name: string
  cfAccountId: string
  scopes: string | null
}

/** 建账号表单（失败时带固定错误串；不含用户输入）。 */
export function accountsFormHtml(error?: string, confirmToken?: string, values: { name?: string; cfAccountId?: string } = {}): string {
  const errorBlock = error === undefined ? '' : `<p class="error" role="alert">${escapeHtml(error)}</p>`
  // 二次确认 token（双提交的"回传值"侧）：**必须有**，否则 POST 时管线拿不到
  // 回传值 → 恒判"需要二次确认"。配套 Cookie 由渲染该页的路由下发。
  const confirmField =
    confirmToken === undefined
      ? ''
      : `<input type="hidden" name="confirm_token" value="${escapeHtml(confirmToken)}">`
  return `<div class="panel-body">
${errorBlock}
<form method="post" action="/accounts" data-mutation>
<div class="form-grid">
<div class="field">
<label for="acc-name">账号名</label>
<input id="acc-name" name="name" type="text" value="${escapeHtml(values.name ?? '')}" required>
</div>
<div class="field">
<label for="acc-cfid">CF Account ID</label>
<input id="acc-cfid" name="cf_account_id" type="text" value="${escapeHtml(values.cfAccountId ?? '')}" required>
</div>
<div class="field">
<label for="acc-token">CF API Token</label>
<input id="acc-token" name="token" type="password" autocomplete="off" required>
</div>
</div>
${confirmField}
<button class="btn btn-accent" type="submit">添加账号</button>
</form>
<p class="hint">Token 只以密文落库（AES-256-GCM，密钥由口令派生、不落盘）。权限能力标签：${escapeHtml([...CF_SCOPES.zone.read, ...CF_SCOPES.zone.write, ...CF_SCOPES.workersDomain.read, ...CF_SCOPES.workersDomain.write].join(' + '))}；添加时只验证目标账号的 Zone 读请求，空列表不证明全部权限。</p>
</div>`
}

/** 账号列表面板（空列表时给一句引导，不留空表头）。 */
export function accountsPanel(
  accounts: AccountRowView[],
  error?: string,
  confirmToken?: string,
): string {
  const rows = accounts
    .map(
      (a) => `<tr>
<td data-label="账号名"><a href="/accounts/${encodeURIComponent(a.id)}">${escapeHtml(a.name)}</a></td>
<td data-label="CF Account ID">${escapeHtml(a.cfAccountId)}</td>
<td data-label="Token 权限" class="muted">${escapeHtml(a.scopes ?? '权限未验证')}</td>
<td data-label="操作">
<div class="cell-actions">
<a class="btn btn-sm" href="${escapeHtml(resourceUrl('/dashboard', { accountId: a.id }))}">进入工作台</a>
${deleteConfirmation(`将移除 ${a.name}（${a.cfAccountId}）的本地凭据，之后无法通过本控制台管理该账号；不会删除 Cloudflare 远端账号或资源。`, `<form method="post" action="/accounts/${encodeURIComponent(a.id)}/delete" data-mutation>
${confirmToken === undefined ? '' : `<input type="hidden" name="confirm_token" value="${escapeHtml(confirmToken)}">`}
<button class="btn btn-sm btn-danger" type="submit">确认删除</button>
</form>`)}
</div>
</td>
</tr>`,
    )
    .join('\n')

  const body =
    accounts.length === 0
      ? '<div class="panel-body"><p class="hint">还没有账号。添加一个 Cloudflare 账号后即可管理它的 Zone 与自定义域。</p></div>'
      : `<div class="table-wrap">
<table class="resource-table">
<thead>
<tr><th>账号名</th><th>CF Account ID</th><th>Token 权限</th><th>操作</th></tr>
</thead>
<tbody>
${rows}
</tbody>
</table>
</div>`

  return `<section class="panel">
<div class="panel-head">
<h2>Cloudflare 账号</h2>
<span class="meta">${accounts.length} 个</span>
</div>
${body}
${error === undefined ? '' : `<p class="error" role="alert">${escapeHtml(error)}</p>`}
</section>`
}

/** 账号详情只展示本地身份与明确标注的历史证据，不读取资源副本。 */
export function accountDetailPage(context: WorkspaceContext, account: AccountRow, states: OperationState[]): string {
  return workspacePage({ context, title: account.name, activePath: '/accounts',
    breadcrumbs: [{ label: '账号管理', href: '/accounts' }, { label: account.name }],
    lede: '账号凭据不展示；资源数量按需实时查询，历史记录不代表当前权限。',
    content: panel('账号概要', `<div class="panel-body" data-live-account="${escapeHtml(account.id)}" data-live-label="${escapeHtml(account.name)}"><dl><dt>CF Account ID</dt><dd>${escapeHtml(account.cf_account_id)}</dd>
      <dt>Zone</dt><dd>${liveResourcePlaceholder('zones')}</dd><dt>Workers 自定义域</dt><dd>${liveResourcePlaceholder('workers')}</dd>
      <dt>DNS 记录</dt><dd>${liveResourcePlaceholder('dns')}</dd></dl>
      <p>历史记录：${statusBadge(accountOperationNote(account, states) ?? '权限未验证')}</p>
      <div class="cell-actions">${liveAccountActions(account.id)}<a class="btn" href="${escapeHtml(resourceUrl('/zones', context))}">管理域名</a>
      <a class="btn" href="${escapeHtml(resourceUrl('/worker-domains', context))}">Workers 自定义域</a>
      <a class="btn" href="${escapeHtml(resourceUrl('/sync-runs', context))}">同步历史</a></div></div>`),
  })
}

export function accountNewPage(context: WorkspaceContext, error?: string, values: { name?: string; cfAccountId?: string } = {}): string {
  return workspacePage({ context, title: '添加账号', activePath: '/accounts',
    breadcrumbs: [{ label: '账号管理', href: '/accounts' }, { label: '添加账号' }],
    content: panel('添加 Cloudflare 账号', accountsFormHtml(error, context.confirmToken, values)),
  })
}

export function accountsPage(
  accounts: AccountRowView[],
  error?: string,
  confirmToken?: string,
  page?: Page<unknown>,
  context: WorkspaceContext = basicWorkspaceContext(accounts, confirmToken ?? ''),
): string {
  return workspacePage({ title: '账号管理', activePath: '/accounts',
    context,
    breadcrumbs: [{ label: '总览', href: '/dashboard' }, { label: '账号管理' }],
    actionsHtml: `<a class="btn btn-accent" href="${escapeHtml(resourceUrl('/accounts/new', context))}">添加账号</a>`,
    lede: '添加账号后即可管理它的 Zone 与自定义域。', content: accountsPanel(accounts, error, confirmToken)
      + (page === undefined ? '' : pagination(page, number => resourceUrl('/accounts', context, { page: String(number) }))),
  })
}