/**
 * 首次运行引导页模板（spec §7.2；plan Task 4）。
 *
 * 服务端渲染，无独立前端构建。所有动态值（错误提示）经 `escapeHtml` 转义，
 * 绝不把不可信输入直接拼进 HTML。
 *
 * 不变量：
 * - 不回显用户名/密码/任何已提交值：错误提示是固定串，由路由决定，不含用户输入。
 *   尤其密码框永远为空——回填已提交密码会把明文密码送回响应体（A1）。
 * - 表单 `method="post"` 提交到 `/setup`，字段名固定 `username`/`password`/`password_confirm`。
 * - 无内联脚本/内联样式（严格 CSP 的前提，§7.5/§7.2）：样式只走 `/assets/app.css`。
 */

import { escapeHtml } from './html'

export interface SetupPageOptions {
  /** 错误提示（固定串，由路由决定，不含用户输入）；无错则不渲染。 */
  error?: string
}

/** 渲染首次运行引导页 HTML。`error` 会被转义后输出。 */
export function setupPage(options: SetupPageOptions = {}): string {
  const errorBlock =
    options.error === undefined
      ? ''
      : `<p class="error" role="alert">${escapeHtml(options.error)}</p>`

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="robots" content="noindex,nofollow">
<title>首次配置 · cf-hub</title>
<link rel="stylesheet" href="/assets/app.css">
</head>
<body>
<main class="card">
<div class="brand"><span class="mark" aria-hidden="true"></span><span class="brand-name">cf-hub</span></div>
<p class="eyebrow">First run</p>
<h1>创建管理员账号</h1>
<p class="lede">首次部署需要设置管理员凭据，完成后即可用 <code>/login</code> 登录。</p>
${errorBlock}
<form method="post" action="/setup">
<div class="field">
<label for="username">用户名</label>
<input id="username" name="username" type="text" autocomplete="username" required>
</div>
<div class="field">
<label for="password">密码</label>
<input id="password" name="password" type="password" autocomplete="new-password" required>
</div>
<div class="field">
<label for="password_confirm">确认密码</label>
<input id="password_confirm" name="password_confirm" type="password" autocomplete="new-password" required>
</div>
<button class="btn btn-primary" type="submit">创建管理员</button>
</form>
<p class="hint">凭据只写入本 Worker 的 D1，不会出现在仓库或日志里。</p>
</main>
</body>
</html>
`
}