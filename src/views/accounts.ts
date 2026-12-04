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
import { CF_SCOPES } from '../integrations/cf/scopes'

/** 账号面板要渲染的一行（**不含密文/nonce**）。 */
export interface AccountRowView {
  id: string
  name: string
  cfAccountId: string
  scopes: string | null
}

/** 建账号表单（失败时带固定错误串；不含用户输入）。 */
export function accountsFormHtml(error?: string, confirmToken?: string): string {
  const errorBlock = error === undefined ? '' : `<p class="error" role="alert">${escapeHtml(error)}</p>`
  // 二次确认 token（双提交的"回传值"侧）：**必须有**，否则 POST 时管线拿不到
  // 回传值 → 恒判"需要二次确认"。配套 Cookie 由渲染该页的路由下发。
  const confirmField =
    confirmToken === undefined
      ? ''
      : `<input type="hidden" name="confirm_token" value="${escapeHtml(confirmToken)}">`
  return `<div class="panel-body">
${errorBlock}
<form method="post" action="/accounts">
<div class="form-grid">
<div class="field">
<label for="acc-name">账号名</label>
<input id="acc-name" name="name" type="text" required>
</div>
<div class="field">
<label for="acc-cfid">CF Account ID</label>
<input id="acc-cfid" name="cf_account_id" type="text" required>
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
<td>${escapeHtml(a.name)}</td>
<td>${escapeHtml(a.cfAccountId)}</td>
<td class="muted">${escapeHtml(a.scopes ?? '权限未验证')}</td>
<td>
<div class="cell-actions">
<form method="post" action="/accounts/${encodeURIComponent(a.id)}/delete">
${confirmToken === undefined ? '' : `<input type="hidden" name="confirm_token" value="${escapeHtml(confirmToken)}">`}
<button class="btn btn-sm btn-danger" type="submit">删除</button>
</form>
</div>
</td>
</tr>`,
    )
    .join('\n')

  const body =
    accounts.length === 0
      ? '<div class="panel-body"><p class="hint">还没有账号。添加一个 Cloudflare 账号后即可管理它的 Zone 与自定义域。</p></div>'
      : `<div class="table-wrap">
<table>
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
${accountsFormHtml(error, confirmToken)}
</section>`
}

/**
 * 账号页（完整文档）。
 *
 * 建账号失败时用：原先直接返回 `accountsFormHtml()` 这一段裸片段，
 * 浏览器渲染出来是没有 `<html>`、没有样式表的原始内容。包成完整文档后复用全站样式。
 */
export function accountsPage(
  accounts: AccountRowView[],
  error?: string,
  confirmToken?: string,
): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="robots" content="noindex,nofollow">
<title>Cloudflare 账号 · cf-hub</title>
<link rel="stylesheet" href="/assets/app.css">
</head>
<body>
<div class="shell">
<div class="topbar">
<div class="brand"><span class="mark" aria-hidden="true"></span><span class="brand-name">cf-hub</span></div>
<form method="post" action="/logout">
<button class="btn btn-sm" type="submit">登出</button>
</form>
</div>
<h1>Cloudflare 账号</h1>
<p class="lede">添加账号后即可管理它的 Zone 与自定义域。</p>
${accountsPanel(accounts, error, confirmToken)}
</div>
</body>
</html>
`
}