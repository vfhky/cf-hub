/**
 * Dashboard 模板（spec §2、§7.5、§8；plan Task 12）。
 *
 * 服务端渲染，无独立前端构建：跨账号一屏看到全部 Zone（页面只读 D1，永不实时打
 * CF API）。所有动态值经 `escapeHtml` 转义——zone 名等 DNS 内容是**不可信输入**
 * （spec §7.5）。
 *
 * 不变量：
 * - 不回显 Token 明文/密文/nonce/任何配置值：本模板只接收 zone 行与账号展示信息。
 * - 无内联脚本/内联样式（严格 CSP 的前提，spec §7.5）：样式只走 `/assets/app.css`。
 * - 建 Zone 不做激活状态机：只显示 CF 分配的 NS（spec §2）。
 * - 有登出入口（`POST /logout`，spec §7.3 精确吊销）。
 */

import { escapeHtml } from './html'
import { accountsPanel, type AccountRowView } from './accounts'

/** 模板要渲染的一行 zone（含所属账号展示名与能力提示）。 */
export interface ZoneView {
  accountName: string
  accountId: string
  zoneId: string
  name: string
  status: string
  paused: boolean | null
  assignedNs: string | null
  capabilityNote: string
  /** 该行暂停/删除表单的二次确认 token（会话绑定、可复用）。 */
  confirmToken: string
}

/** 模板要渲染的一行 Workers 自定义域（含所属账号展示名与能力提示）。 */
export interface WorkerDomainView {
  accountName: string
  accountId: string
  domain: string
  workerName: string
  zone: string | null
  status: string
  capabilityNote: string
  /** 该行删除表单的二次确认 token（会话绑定、可复用）。 */
  confirmToken: string
}

/** 账号选项（建 zone / 建自定义域表单用）。 */
export interface AccountOption {
  id: string
  name: string
}

export interface DashboardOptions {
  /** Zone 区块；**省略则不渲染该面板**（`/worker-domains` 页只想要自定义域时用）。 */
  zones?: ZoneView[]
  /** Workers 自定义域区块（Task 13）；缺省则不渲染该区块。 */
  workerDomains?: WorkerDomainView[]
  accounts: AccountOption[]
  /** 账号面板（含 CF Account ID 与权限）；缺省则不渲染该面板。 */
  accountRows?: AccountRowView[]
  /** 建 zone 表单的二次确认 token（会话绑定、可复用；不进审计/日志）。 */
  confirmToken: string
  /** 提示信息（固定串，如"已排队"）；无则不渲染。 */
  notice?: string
  /**
   * 提示信息的 HTML 片段（已由 `services/mutation.ts` 脱敏）。
   *
   * 与 `notice` 二选一：写操作后原地重渲染列表时用它，把管线的成功/失败片段
   * 直接显示在页面顶部。优先于 `notice`。
   */
  noticeHtml?: string
  /** `<title>`；缺省 `Zone · cf-hub`。各页传自己的，避免标签页标题与实际内容不符。 */
  pageTitle?: string
  /** 主标题；缺省 `Zone（跨账号）`。 */
  pageHeading?: string
  /** 主标题下的说明；缺省为 Zone 的说明。 */
  pageLede?: string
}

/** 状态徽标：`active` 用绿色圆点，其余中性灰。 */
function statusBadge(status: string): string {
  const cls = status === 'active' ? 'status status-ok' : 'status'
  return `<span class="${cls}">${escapeHtml(status)}</span>`
}

function zoneRow(zone: ZoneView): string {
  const ns = zone.assignedNs === null ? '—' : zone.assignedNs
  return `<tr>
<td>${escapeHtml(zone.accountName)}</td>
<td>${escapeHtml(zone.name)}</td>
<td>${statusBadge(zone.status)}${zone.paused === true || zone.status === 'paused' ? ' · paused' : zone.paused === false ? ' · unpaused' : ' · 暂停状态未知'}</td>
<td>${escapeHtml(ns)}</td>
<td class="muted">${escapeHtml(zone.capabilityNote)}</td>
<td>
<div class="cell-actions">
<form method="post" action="/zones/${encodeURIComponent(zone.zoneId)}/pause">
<input type="hidden" name="account" value="${escapeHtml(zone.accountId)}">
<input type="hidden" name="confirm_token" value="${escapeHtml(zone.confirmToken)}">
<button class="btn btn-sm" type="submit">暂停</button>
</form>
<form method="post" action="/zones/${encodeURIComponent(zone.zoneId)}/delete">
<input type="hidden" name="account" value="${escapeHtml(zone.accountId)}">
<input type="hidden" name="confirm_token" value="${escapeHtml(zone.confirmToken)}">
<button class="btn btn-sm btn-danger" type="submit">删除</button>
</form>
</div>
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
<td>${statusBadge(domain.status)}</td>
<td class="muted">${escapeHtml(domain.capabilityNote)}</td>
<td>
<div class="cell-actions">
<form method="post" action="/worker-domains/${encodeURIComponent(domain.domain)}/delete">
<input type="hidden" name="account" value="${escapeHtml(domain.accountId)}">
<input type="hidden" name="confirm_token" value="${escapeHtml(domain.confirmToken)}">
<button class="btn btn-sm btn-danger" type="submit">删除</button>
</form>
</div>
</td>
</tr>`
}

/** 渲染 dashboard HTML。所有动态值转义后输出。 */
export function dashboardPage(options: DashboardOptions): string {
  const rows = (options.zones ?? []).map(zoneRow).join('\n')
  const zoneCount = options.zones?.length ?? 0
  const workerDomainRows = (options.workerDomains ?? []).map(workerDomainRow).join('\n')
  const wdCount = options.workerDomains?.length ?? 0
  const accountOptions = options.accounts
    .map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`)
    .join('\n')
  const accountBlock =
    options.accountRows === undefined
      ? ''
      : accountsPanel(options.accountRows, undefined, options.confirmToken)
  // 没有账号时，Zone / 自定义域的表单没有可选项：给一句引导而不是空表单。
  const noAccountHint =
    options.accounts.length === 0
      ? '<p class="hint">请先在上方添加一个 Cloudflare 账号。</p>'
      : ''
  const workerDomainBlock =
    options.workerDomains === undefined
      ? ''
      : `<section class="panel">
<div class="panel-head">
<h2>Workers 自定义域（跨账号）</h2>
<span class="meta">${wdCount} 条 · 跨账号</span>
</div>
${wdCount === 0 ? '<div class="panel-body"><p class="hint">还没有自定义域。</p></div>' : `<div class="table-wrap">
<table>
<thead>
<tr><th>账号</th><th>域名</th><th>Worker</th><th>Zone</th><th>状态</th><th>Token 能力</th><th>操作</th></tr>
</thead>
<tbody>
${workerDomainRows}
</tbody>
</table>
</div>`}
</section>
<section class="panel">
<div class="panel-head"><h2>新建自定义域</h2></div>
<div class="panel-body">
${noAccountHint}
<form method="post" action="/worker-domains">
<div class="form-grid">
<div class="field">
<label for="wd-account">账号</label>
<select id="wd-account" name="account">
${accountOptions}
</select>
</div>
<div class="field">
<label for="wd-domain">域名</label>
<input id="wd-domain" name="domain" type="text" required>
</div>
<div class="field">
<label for="wd-worker">Worker 名</label>
<input id="wd-worker" name="worker_name" type="text" required>
</div>
<div class="field">
<label for="wd-zone">Zone</label>
<input id="wd-zone" name="zone" type="text" required>
</div>
</div>
<input type="hidden" name="confirm_token" value="${escapeHtml(options.confirmToken)}">
<button class="btn btn-accent" type="submit">创建</button>
</form>
<form method="post" action="/worker-domains/sync">
<button class="btn" type="submit">同步</button>
</form>
</div>
</section>`
  const zoneBlock =
    options.zones === undefined
      ? ''
      : `<section class="panel">
<div class="panel-head">
<h2>Zone</h2>
<span class="meta">${zoneCount} 条 · 跨账号</span>
</div>
${zoneCount === 0 ? '<div class="panel-body"><p class="hint">还没有 Zone。</p></div>' : `<div class="table-wrap">
<table>
<thead>
<tr><th>账号</th><th>Zone</th><th>状态</th><th>分配的 NS</th><th>Token 能力</th><th>操作</th></tr>
</thead>
<tbody>
${rows}
</tbody>
</table>
</div>`}
</section>
<section class="panel">
<div class="panel-head"><h2>新建 Zone</h2></div>
<div class="panel-body">
${noAccountHint}
<form method="post" action="/zones">
<div class="form-grid">
<div class="field">
<label for="account">账号</label>
<select id="account" name="account">
${accountOptions}
</select>
</div>
<div class="field">
<label for="name">域名</label>
<input id="name" name="name" type="text" required>
</div>
</div>
<input type="hidden" name="confirm_token" value="${escapeHtml(options.confirmToken)}">
<button class="btn btn-accent" type="submit">创建</button>
</form>
<form method="post" action="/zones/sync">
<button class="btn" type="submit">同步</button>
</form>
</div>
</section>`

  const noticeBlock =
    options.noticeHtml !== undefined
      ? options.noticeHtml
      : options.notice === undefined
        ? ''
        : `<p class="notice" role="status">${escapeHtml(options.notice)}</p>`

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(options.pageTitle ?? 'Zone · cf-hub')}</title>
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
<h1>${escapeHtml(options.pageHeading ?? 'Zone（跨账号）')}</h1>
<p class="lede">${escapeHtml(options.pageLede ?? '所有账号的 Zone 一屏看全；页面只读 D1，不实时打 CF API。')}</p>
${noticeBlock}
${accountBlock}
${zoneBlock}
${workerDomainBlock}
</div>
</body>
</html>
`
}