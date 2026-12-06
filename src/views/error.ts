/**
 * 错误页模板（spec §7.5：错误响应统一脱敏，只出错误码与请求 ID）。
 *
 * 原先 503 / 403 / 500 / 404 都是 `text/plain` 裸文本，与全站风格完全脱节——
 * 而 503 恰好是部署者第一眼看到的页面。本模板把它们包进统一的卡片页。
 *
 * 不变量：
 * - **不回显任何配置值、secret 名、异常原因、堆栈**：`message` 由调用方给固定串
 *   （如 `配置错误`、`internal_error_500 (请求 ID: …)`），本模板只做转义。
 * - 无内联脚本/内联样式（严格 CSP 的前提）：样式只走 `/assets/app.css`。
 */

import { escapeHtml } from './html'
import { publicPage } from './layout'

export interface ErrorPageOptions {
  /** 卡片主标题。 */
  title: string
  /** 主体文案（固定串，调用方保证不含敏感值）。 */
  message: string
  /** 方向性提示（可选）；同样必须是固定串。 */
  hint?: string
}

/** 渲染错误页 HTML。`title` / `message` / `hint` 均经转义后输出。 */
export function errorPage(options: ErrorPageOptions): string {
  const hintBlock =
    options.hint === undefined ? '' : `<p class="hint">${escapeHtml(options.hint)}</p>`
  return publicPage(options.title, `<p class="eyebrow">Failed</p>
<h1>${escapeHtml(options.title)}</h1>
<p class="error" role="alert">${escapeHtml(options.message)}</p>
${hintBlock}`)
}