/**
 * HTML 转义（spec §7.5：模板默认转义，DNS 内容按不可信处理）。
 *
 * 所有服务端渲染模板与 HTML 片段统一从这里 import，避免转义实现分叉。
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
