import { beforeEach, describe, expect, it } from 'vitest'
import { env, createExecutionContext } from 'cloudflare:test'
import worker from '../../src/index'
import { loginPage } from '../../src/views/login'
import { setupPage } from '../../src/views/setup'
import { errorPage } from '../../src/views/error'
import { basicWorkspaceContext, workspacePage } from '../../src/views/layout'
import { APP_CSS } from '../../src/views/styles'
import { setupLiveWorkspace } from '../helpers/live-workspace'

beforeEach(() => setupLiveWorkspace())
const getPublic = (path: string) => worker.fetch(new Request(`https://brand.example.test${path}`), env, createExecutionContext())

describe('同源品牌与favicon', () => {
  it.each([
    ['登录', () => loginPage()],
    ['初始化', () => setupPage()],
    ['错误', () => errorPage({ title: '错误', message: '固定错误' })],
    ['工作台', () => workspacePage({ title: '工作台', context: basicWorkspaceContext([], ''), breadcrumbs: [], content: '' })],
  ] as const)('%s使用同一装饰图标且声明SVG favicon', (_name, render) => {
    const html = render()
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg">')
    const mark = html.match(/<img\b[^>]*class="mark"[^>]*>/)?.[0] ?? ''
    expect(mark).toContain('src="/assets/brand.svg"')
    expect(mark).toContain('width="32" height="32"')
    expect(mark).toContain('alt="" aria-hidden="true"')
    expect(html).not.toContain('<span class="mark"')
  })

  it('未登录也可取logo和favicon，两条路径返回相同静态SVG且不放宽CSP', async () => {
    const logo = await getPublic('/assets/brand.svg')
    const favicon = await getPublic('/favicon.svg')
    for (const response of [logo, favicon]) {
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8')
      expect(response.headers.get('cache-control')).toBe('public, max-age=3600')
      expect(response.headers.get('content-security-policy')).toContain("img-src 'self' data:")
      expect(response.headers.get('content-security-policy')).not.toContain('unsafe-inline')
    }
    const svg = await logo.text()
    expect(await favicon.text()).toBe(svg)
    expect(svg).toContain('viewBox="0 0 64 64"')
    expect(svg).not.toMatch(/<script|<foreignObject|\bon\w+=|(?:href|src)=/i)
    for (const token of ['p-orange-500', 'p-neutral-950']) {
      const color = APP_CSS.match(new RegExp(`--${token}:(#[0-9a-f]+)`))?.[1]
      expect(color).toBeTruthy()
      expect(svg).toContain(color!)
    }
  })

  it.each(['/assets/brand.svg', '/favicon.svg'])('%s仍在全局配置fail-closed之后，不绕过缺失secret', async path => {
    const bindings = env as unknown as Record<string, unknown>
    const original = bindings.TOKEN_PASSPHRASE
    delete bindings.TOKEN_PASSPHRASE
    try {
      const response = await getPublic(path)
      expect(response.status).toBe(503)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.text()).not.toContain('TOKEN_PASSPHRASE')
    } finally { bindings.TOKEN_PASSPHRASE = original }
  })
})
