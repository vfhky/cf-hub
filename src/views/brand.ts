/** 原创网络枢纽标记；SVG与CSS复用同一组品牌primitive，静态资产不含用户数据。 */
export const BRAND_COLORS = { orange: '#ef8731', ink: '#0f141c' } as const
export const BRAND_ASSET_PATH = '/assets/brand.svg'
export const FAVICON_PATH = '/favicon.svg'
export const BRAND_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
<rect width="64" height="64" rx="16" fill="${BRAND_COLORS.orange}"/>
<path d="M32 12v20M14 43l18-11 18 11" fill="none" stroke="${BRAND_COLORS.ink}" stroke-width="5" stroke-linecap="round"/>
<g fill="${BRAND_COLORS.ink}"><circle cx="32" cy="12" r="5"/><circle cx="14" cy="43" r="5"/><circle cx="50" cy="43" r="5"/>
<path fill-rule="evenodd" d="M32 20l11 6v12l-11 6-11-6V26zM32 27l-5 3v4l5 3 5-3v-4z"/></g>
</svg>`

export function brandMark(): string {
  return `<img class="mark" src="${BRAND_ASSET_PATH}" width="32" height="32" alt="" aria-hidden="true">`
}
