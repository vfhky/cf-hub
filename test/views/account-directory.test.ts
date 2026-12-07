import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { env } from 'cloudflare:test'
import { query } from '../../src/db/client'
import { WORKSPACE_PAGE_SIZE } from '../../src/config'
import { setupLiveWorkspace, type LiveWorkspace } from '../helpers/live-workspace'

let workspace: LiveWorkspace
beforeEach(async () => {
  workspace = await setupLiveWorkspace()
  await env.DB.batch(Array.from({ length: 53 }, (_, index) => {
    const suffix = String(index + 1).padStart(3, '0')
    return env.DB.prepare('INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)')
      .bind(`directory-${suffix}`, `zz-fixture-${suffix}`, `cf-directory-${suffix}`, 'fixture-sealed-placeholder', 'fixture-nonce-placeholder')
  }))
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('目录页面不得读取CF') }))
})
afterEach(() => vi.unstubAllGlobals())
const table = (html: string) => html.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0] ?? ''

describe('完整账号目录与失败列表分页', () => {
  it('顶栏提供无账号过滤的完整目录入口，后页账号可原生进入详情和资源工作台', async () => {
    const dashboard = await (await workspace.get('/dashboard?account=b')).text()
    const header = dashboard.match(/<header[\s\S]*?<\/header>/)?.[0] ?? ''
    expect(header).toContain('<a class="btn btn-sm" href="/accounts">更多账号</a>')
    expect(header).not.toContain('<option value="directory-053"')
    const first = await (await workspace.get('/accounts')).text()
    expect((table(first).match(/<tr>/g) ?? []).length).toBe(WORKSPACE_PAGE_SIZE)
    expect(first).toContain('href="/accounts?page=2"')
    const second = await (await workspace.get('/accounts?page=2')).text()
    expect((table(second).match(/<tr>/g) ?? []).length).toBe(5)
    expect(second).toContain('href="/accounts?page=1"')
    expect(table(second)).toContain('href="/accounts/directory-053">zz-fixture-053</a>')
    expect(table(second)).toContain('href="/dashboard?account=directory-053">进入工作台</a>')
    const detail = await (await workspace.get('/accounts/directory-053')).text()
    expect(detail).toContain('<option value="directory-053" selected>')
    expect(detail).toContain('href="/zones?account=directory-053"')
    expect(detail).toContain('href="/worker-domains?account=directory-053"')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })

  it.each([false, true])('删除确认%s时拒绝写入，失败列表仍显示总数与下一页', async wrongToken => {
    const response = await workspace.post('/accounts/a/delete', wrongToken ? { confirm_token: 'fixture-invalid-confirmation' } : {}, wrongToken)
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(html).toContain('需要二次确认')
    expect((table(html).match(/<tr>/g) ?? []).length).toBe(WORKSPACE_PAGE_SIZE)
    expect(html).toContain('第 1 / 2 页 · 共 55 条')
    expect(html).toContain('href="/accounts?page=2"')
    expect((await query<{ count: number }>(env.DB, 'SELECT COUNT(*) AS count FROM accounts'))[0]?.count).toBe(55)
    expect((await query(env.DB, "SELECT id FROM accounts WHERE id = 'a'")).length).toBe(1)
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect(table(await (await workspace.get('/accounts?page=2')).text())).toContain('zz-fixture-053')
  })
})
