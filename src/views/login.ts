/**
 * 登录页模板（spec §7.4、§7.5；plan Task 7）。
 *
 * 服务端渲染，无独立前端构建。所有动态值（错误提示）经 `escapeHtml` 转义，
 * 模板默认转义：绝不把不可信输入直接拼进 HTML（§7.5）。
 *
 * 不变量：
 * - 不回显用户名/密码/任何配置值：错误提示是固定串，由路由决定，不含用户输入。
 * - 表单 `method="post"` 提交到 `/login`，字段名固定 `username`/`password`。
 * - 无内联脚本/内联样式（严格 CSP 的前提，§7.5/§7.2）。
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

export interface LoginPageOptions {
  /** 错误提示（固定串，如"用户名或密码错误"）；无错则不渲染。 */
  error?: string
}

/** 渲染登录页 HTML。`error` 会被转义后输出。 */
export function loginPage(options: LoginPageOptions = {}): string {
  const errorBlock =
    options.error === undefined
      ? ''
      : `<p class="error" role="alert">${escapeHtml(options.error)}</p>`

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>登录 · cf-hub</title>
</head>
<body>
<main>
<h1>cf-hub 登录</h1>
${errorBlock}
<form method="post" action="/login">
<label for="username">用户名</label>
<input id="username" name="username" type="text" autocomplete="username" required>
<label for="password">密码</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">登录</button>
</form>
</main>
</body>
</html>
`
}