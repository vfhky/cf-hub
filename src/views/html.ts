/**
 * HTML 转义（spec §7.5：模板默认转义，DNS 内容按不可信处理）。
 *
 * 所有服务端渲染模板与 HTML 片段一律从这里 import，**不再各写一份**：原先
 * `views/dashboard.ts`、`views/login.ts`、`services/mutation.ts` 各有一份逐字相同
 * 的私有拷贝，三份实现一旦分叉就是转义漏洞。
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
