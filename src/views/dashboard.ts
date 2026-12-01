/**
 * Dashboard 模板（spec §2、§7.5、§8；plan Task 12）。
 *
 * 服务端渲染，无独立前端构建：跨账号一屏看到全部 Zone（页面只读 D1，永不实时打
 * CF API）。所有动态值经 `escapeHtml` 转义——zone 名等 DNS 内容是**不可信输入**
 * （spec §7.5）。
 *
 * 不变量：
 * - 不回显 Token 明文/密文/nonce/任何配置值：本模板只接收 zone 行与账号展示信息。
 * - 无内联脚本/内联样式（严格 CSP 的前提，spec §7.5）。
 * - 建 Zone 不做激活状态机：只显示 CF 分配的 NS（spec §2）。
 */

/** HTML 转义：`& < > " '` 五个字符。动态值一律先过这里再拼入。 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 模板要渲染的一行 zone（含所属账号展示名与能力提示）。 */
export interface ZoneView {
  accountName: string
  zoneId: string
  name: string
  status: string
  assignedNs: string | null
  capabilityNote: string
  /** 该行暂停/删除表单的二次确认 token（一次性、短窗口）。 */
  confirmToken: string
}

/** 模板要渲染的一行 Workers 自定义域（含所属账号展示名与能力提示）。 */
export interface WorkerDomainView {
  accountName: string
  domain: string
  workerName: string
  zone: string | null
  status: string
  capabilityNote: string
  /** 该行删除表单的二次确认 token（一次性、短窗口）。 */
  confirmToken: string
}

/** 账号选项（建 zone / 建自定义域表单用）。 */
export interface AccountOption {
  id: string
  name: string
}

export interface DashboardOptions {
  zones: ZoneView[]
  /** Workers 自定义域区块（Task 13）；缺省则不渲染该区块。 */
  workerDomains?: WorkerDomainView[]
  accounts: AccountOption[]
  /** 建 zone 表单的二次确认 token（一次性、短窗口；不进审计/日志）。 */
  confirmToken: string
  /** 提示信息（固定串，如"已排队"）；无则不渲染。 */
  notice?: string
}

function zoneRow(zone: ZoneView): string {
  const ns = zone.assignedNs === null ? '—' : zone.assignedNs
  return `<tr>
<td>${escapeHtml(zone.accountName)}</td>
<td>${escapeHtml(zone.name)}</td>
<td>${escapeHtml(zone.status)}</td>
<td>${escapeHtml(ns)}</td>
<td>${escapeHtml(zone.capabilityNote)}</td>
<td>
<form method="post" action="/zones/${encodeURIComponent(zone.zoneId)}/pause">
<input type="hidden" name="confirm_token" value="${escapeHtml(zone.confirmToken)}">
<button type="submit">暂停</button>
</form>
<form method="post" action="/zones/${encodeURIComponent(zone.zoneId)}/delete">
<input type="hidden" name="confirm_token" value="${escapeHtml(zone.confirmToken)}">
<button type="submit">删除</button>
</form>
</td>
</tr>`
}

function workerDomainRow(domain: WorkerDomainView): string {
  const zone = domain.zone === null ? '—' : domain.zone
  return `<tr>
<td>${escapeHtml(domain.accountName)}</td>
<td>${escapeHtml(domain.domain)}</td>
<td>${escapeHtml(domain.workerName)}</td>
<td>${escapeHtml(zone)}</td>
<td>${escapeHtml(domain.status)}</td>
<td>${escapeHtml(domain.capabilityNote)}</td>
<td>
<form method="post" action="/worker-domains/${encodeURIComponent(domain.domain)}/delete">
<input type="hidden" name="confirm_token" value="${escapeHtml(domain.confirmToken)}">
<button type="submit">删除</button>
</form>
</td>
</tr>`
}

/** 渲染 dashboard HTML。所有动态值转义后输出。 */
export function dashboardPage(options: DashboardOptions): string {
  const rows = options.zones.map(zoneRow).join('\n')
  const workerDomainRows = (options.workerDomains ?? []).map(workerDomainRow).join('\n')
  const accountOptions = options.accounts
    .map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`)
    .join('\n')
  const workerDomainBlock =
    options.workerDomains === undefined
      ? ''
      : `<h2>Workers 自定义域（跨账号）</h2>
<table>
<thead>
<tr><th>账号</th><th>域名</th><th>Worker</th><th>Zone</th><th>状态</th><th>Token 能力</th><th>操作</th></tr>
</thead>
<tbody>
${workerDomainRows}
</tbody>
</table>
<h3>新建自定义域</h3>
<form method="post" action="/worker-domains">
<label for="wd-account">账号</label>
<select id="wd-account" name="account">
${accountOptions}
</select>
<label for="wd-domain">域名</label>
<input id="wd-domain" name="domain" type="text" required>
<label for="wd-worker">Worker 名</label>
<input id="wd-worker" name="worker_name" type="text" required>
<label for="wd-zone">Zone</label>
<input id="wd-zone" name="zone" type="text" required>
<input type="hidden" name="confirm_token" value="${escapeHtml(options.confirmToken)}">
<button type="submit">创建</button>
</form>
<form method="post" action="/worker-domains/sync">
<button type="submit">同步</button>
</form>`
  const noticeBlock =
    options.notice === undefined
      ? ''
      : `<p class="notice" role="status">${escapeHtml(options.notice)}</p>`

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Zone · cf-hub</title>
</head>
<body>
<main>
<h1>Zone（跨账号）</h1>
${noticeBlock}
<table>
<thead>
<tr><th>账号</th><th>Zone</th><th>状态</th><th>分配的 NS</th><th>Token 能力</th><th>操作</th></tr>
</thead>
<tbody>
${rows}
</tbody>
</table>
<h2>新建 Zone</h2>
<form method="post" action="/zones">
<label for="account">账号</label>
<select id="account" name="account">
${accountOptions}
</select>
<label for="name">域名</label>
<input id="name" name="name" type="text" required>
<input type="hidden" name="confirm_token" value="${escapeHtml(options.confirmToken)}">
<button type="submit">创建</button>
</form>
<form method="post" action="/zones/sync">
<button type="submit">同步</button>
</form>
${workerDomainBlock}
</main>
</body>
</html>
`
}