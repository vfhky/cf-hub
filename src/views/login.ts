/**
 * 登录页模板（spec §7.4、§7.5；plan Task 7）。
 *
 * 服务端渲染，无独立前端构建。所有动态值（错误提示）经 `escapeHtml` 转义，
 * 模板默认转义：绝不把不可信输入直接拼进 HTML（§7.5）。
 *
 * 不变量：
 * - 不回显用户名/密码/任何配置值：错误提示是固定串，由路由决定，不含用户输入。
 * - 表单 `method="post"` 提交到 `/login`，字段名固定 `username`/`password`。
 * - 无内联脚本/内联样式（严格 CSP 的前提，§7.5/§7.2）：样式只走 `/assets/app.css`。
 */

import { escapeHtml } from './html'
import { publicPage } from './layout'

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

  return publicPage('登录', `<p class="eyebrow">Sign in</p>
<h1>登录控制台</h1>
<p class="lede">跨账号的 Zone 与 Workers 自定义域，一屏看全。</p>
${errorBlock}
<form method="post" action="/login">
<div class="field">
<label for="username">用户名</label>
<input id="username" name="username" type="text" autocomplete="username" required>
</div>
<div class="field">
<label for="password">密码</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
</div>
<button class="btn btn-primary" type="submit">登录</button>
</form>
<p class="hint">连续失败会按 IP 限流并指数退避。</p>`)
}