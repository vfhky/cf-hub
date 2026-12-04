/**
 * 账号管理（spec §7.2、§11）。
 *
 * 跑在真实 workerd + 真 D1（`env.DB`，与 Worker 同 isolate），经 `cloudflare:test`
 * 的 `SELF` 打到 Worker 入口。CF 出口用 `vi.stubGlobal('fetch')` 替身（完全离线）。
 *
 * 核心断言：
 * - 缺字段 / Token 校验不过 → 200 回显固定错误，**不写库**（fail-closed）。
 * - Token 校验通过 → 写一行 accounts，密文与 nonce 落库，**明文绝不出现在库里或响应体里**（A1）。
 * - 删除账号 → 行消失；zones / worker_domains 靠外键 CASCADE 一并删除。
 * - 二次确认 token 缺失 → 拒绝（rejected），不写库。
 * - dashboard 渲染账号面板（含 CF Account ID）。
 */
import { describe, it, expect, beforeEach, afterEach, vi, inject } from 'vitest'
import { SELF, env, applyD1Migrations } from 'cloudflare:test'
import { confirmationToken } from '../src/services/confirmation'
import { issueSession, signSession, type SessionPayload } from '../src/auth/session'
import { getEncKey, getSessionSecret } from '../src/services/secrets'
import { seedSetup, clearMeta } from './helpers/seed'
import { exec, query } from '../src/db/client'
import type { TestMigration } from './global-setup'

const migrations = inject('migrations')

const TOKEN_PASSPHRASE = 'test-passphrase-for-cf-hub-vitest-suite'
const PASSWORD = 'correct horse battery staple'
const USERNAME = 'admin'

/** 待添加账号的 Token 明文替身（非真实凭据）；断言它绝不落库、绝不回显。 */
const NEW_TOKEN = 'cf-tok-new-account-canary-0123456789'

let cookie: string
/** 建账号表单的二次确认：表单值 + 配套 `cfhub-confirm` Cookie（双提交两侧）。 */
let confirmTokenValue: string
let confirmCookie: string

beforeEach(async () => {
  vi.restoreAllMocks()
  vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ success: true, result: [] })))

  await applyD1Migrations(env.DB, migrations)
  for (const table of ['zones', 'worker_domains', 'accounts', 'audit', 'sessions', 'sync_runs']) {
    await exec(env.DB, `DELETE FROM ${table}`)
  }
  ;(env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE = TOKEN_PASSPHRASE
  await clearMeta(env.DB)
  await seedSetup(env.DB, { username: USERNAME, password: PASSWORD, passphrase: TOKEN_PASSPHRASE })

  const { cookie: signed } = await issueSession(env.DB, USERNAME, await getSessionSecret(env.DB))
  cookie = signed.split(';')[0]
  // 二次确认的"期望值侧"：从**账号表单所在的页面**（/dashboard）取真实 token + 配套 Cookie。
  // 刻意不用 /zones：账号表单不在那个前缀下，从那里取 Cookie 会掩盖
  // 「/dashboard 不下发 cfhub-confirm」这类缺陷。
  const page = await SELF.fetch('https://x/dashboard', { headers: { cookie } })
  const html = await page.text()
  confirmTokenValue = /name="confirm_token" value="([^"]+)"/.exec(html)?.[1] ?? ''
  const setCookie = page.headers.get('set-cookie') ?? ''
  confirmCookie = `${cookie}; cfhub-confirm=${/cfhub-confirm=([^;]+)/.exec(setCookie)?.[1] ?? ''}`
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 同源 POST /accounts（urlencoded，带会话与二次确认 Cookie + 表单 token）。 */
function postAccount(fields: Record<string, string>, withConfirm = true): Promise<Response> {
  const body = withConfirm ? { ...fields, confirm_token: confirmTokenValue } : fields
  return SELF.fetch('https://x/accounts', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'https://x',
      cookie: withConfirm ? confirmCookie : cookie,
    },
    body: new URLSearchParams(body).toString(),
  })
}

function accountRows(): Promise<{ id: string; name: string; cf_account_id: string; token_cipher: string }[]> {
  return query(env.DB, 'SELECT id, name, cf_account_id, token_cipher FROM accounts')
}

describe('会话绑定确认与真实表单', () => {
  it.each(['/dashboard', '/zones', '/worker-domains'])('确认Cookie使用根路径并显式清理旧两路径：%s', async path => {
    const page = await SELF.fetch(`https://x${path}`, { headers: { cookie } })
    const cookies = (page.headers.get('set-cookie') ?? '').split(/,(?=\s*cfhub-confirm=)/)
    const root = cookies.find(value => /(?:^|;)\s*Path=\/(?:;|$)/.test(value)) ?? ''
    expect(root).toContain('HttpOnly')
    expect(root).toContain('Secure')
    expect(root).toContain('SameSite=Strict')
    expect(root).toContain('Max-Age=600')
    for (const oldPath of ['/zones', '/worker-domains']) expect(cookies.some(value => value.includes(`Path=${oldPath}`) && value.includes('Max-Age=0'))).toBe(true)
  })
  it.each(['/dashboard', '/zones', '/worker-domains'])('实际账号删除表单全部字段直接提交：%s', async path => {
    await postAccount({ name: 'acct', cf_account_id: 'cf-1', token: NEW_TOKEN })
    const id = (await accountRows())[0]!.id
    const page = await SELF.fetch(`https://x${path}`, { headers: { cookie } })
    const html = await page.text()
    const form = new RegExp(`<form method="post" action="/accounts/${encodeURIComponent(id)}/delete">([\\s\\S]*?)</form>`).exec(html)?.[1] ?? ''
    expect(form).not.toBe('')
    const fields = new URLSearchParams()
    for (const input of form.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"[^>]*>/g)) fields.append(input[1]!, input[2]!)
    const token = /cfhub-confirm=([^;]*)/.exec(page.headers.get('set-cookie') ?? '')?.[1] ?? ''
    const result = await SELF.fetch(`https://x/accounts/${encodeURIComponent(id)}/delete`, {
      method: 'POST', redirect: 'manual', headers: { origin: 'https://x', cookie: `${cookie}; cfhub-confirm=${token}`, 'content-type': 'application/x-www-form-urlencoded' }, body: fields,
    })
    expect(result.status).toBe(302)
    expect(await accountRows()).toHaveLength(0)
  })
  it('同一会话跨页面及重复GET不轮换确认 token，多标签页仍可提交', async () => {
    const tokens: string[] = []
    for (const path of ['/zones', '/dashboard', '/worker-domains', '/zones']) {
      const html = await (await SELF.fetch(`https://x${path}`, { headers: { cookie } })).text()
      tokens.push(/name="confirm_token" value="([^"]+)"/.exec(html)?.[1] ?? '')
    }
    expect(tokens.every(token => token === confirmTokenValue)).toBe(true)
    expect((await postAccount({ name: 'acct', cf_account_id: 'cf-1', token: NEW_TOKEN })).status).toBe(302)
  })
  it('续期后旧标签页表单明确拒绝，GET获取新凭据后恢复提交', async () => {
    const secret = await getSessionSecret(env.DB)
    const { jti } = await issueSession(env.DB, USERNAME, secret)
    const now = Math.floor(Date.now() / 1000)
    const payload: SessionPayload = { sub: USERNAME, jti, iat: now - 7 * 3600, exp: now + 3600, ver: 1 }
    await exec(env.DB, 'UPDATE sessions SET issued_at = ?, expires_at = ? WHERE jti = ?',
      new Date(payload.iat * 1000).toISOString(), new Date(payload.exp * 1000).toISOString(), jti)
    cookie = `__Host-cfhub=${await signSession(payload, secret)}`
    confirmTokenValue = await confirmationToken(payload, secret)
    const renewed = await SELF.fetch('https://x/dashboard', { redirect: 'manual', headers: { cookie } })
    expect(renewed.status).toBe(200)
    const headers = renewed.headers.get('set-cookie') ?? ''
    const newSessionCookie = /__Host-cfhub=[^;]+/.exec(headers)?.[0] ?? ''
    const newToken = /name="confirm_token" value="([^"]+)"/.exec(await renewed.text())?.[1] ?? ''
    expect(newSessionCookie).not.toBe('')
    expect(newToken).not.toBe(confirmTokenValue)
    cookie = newSessionCookie
    confirmCookie = `${cookie}; cfhub-confirm=${confirmTokenValue}`
    const stale = await postAccount({ name: 'acct', cf_account_id: 'cf-1', token: NEW_TOKEN })
    expect(await stale.text()).toContain('需要二次确认')
    expect(fetch).not.toHaveBeenCalled()
    expect(await accountRows()).toHaveLength(0)
    const refreshed = await SELF.fetch('https://x/dashboard', { headers: { cookie } })
    confirmTokenValue = /name="confirm_token" value="([^"]+)"/.exec(await refreshed.text())?.[1] ?? ''
    expect(confirmTokenValue).toBe(newToken)
    confirmCookie = `${cookie}; cfhub-confirm=${confirmTokenValue}`
    expect((await postAccount({ name: 'acct', cf_account_id: 'cf-1', token: NEW_TOKEN })).status).toBe(302)
    expect(await accountRows()).toHaveLength(1)
  })
  it('攻击者自选 Cookie 与表单值一致也拒绝，CF调用零次', async () => {
    const result = await SELF.fetch('https://x/accounts', { method: 'POST', redirect: 'manual',
      headers: { origin: 'https://x', cookie: `${cookie}; cfhub-confirm=attacker-chosen`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: 'acct', cf_account_id: 'cf-1', token: NEW_TOKEN, confirm_token: 'attacker-chosen' }),
    })
    expect(await result.text()).toContain('需要二次确认')
    expect(fetch).not.toHaveBeenCalled()
    expect(await accountRows()).toHaveLength(0)
  })
  it.each([true, false])('重复旧路径 Cookie 不遮蔽当前会话根 token，旧值在前=%s', async oldFirst => {
    const current = `cfhub-confirm=${confirmTokenValue}`
    const stale = 'cfhub-confirm=old-zones; cfhub-confirm=old-worker-domains'
    const result = await SELF.fetch('https://x/accounts', { method: 'POST', redirect: 'manual',
      headers: { origin: 'https://x', cookie: `${cookie}; ${oldFirst ? `${stale}; ${current}` : `${current}; ${stale}`}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: 'acct', cf_account_id: 'cf-1', token: NEW_TOKEN, confirm_token: confirmTokenValue }),
    })
    expect(result.status).toBe(302)
    expect(await accountRows()).toHaveLength(1)
  })
})

describe('POST /accounts 添加账号', () => {
  it('缺字段 → 200 回显固定错误，不写库', async () => {
    const res = await postAccount({ name: '', cf_account_id: '', token: '' })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('请填写账号名')
    // 错误路径也必须是**完整页面**，否则用户看到没样式的原始内容。
    expect(body).toContain('<!doctype html>')
    expect(body).toContain('href="/assets/app.css"')
    expect(await accountRows()).toHaveLength(0)
  })

  it('Token 校验不过 → 200 回显固定错误，不写库（fail-closed）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ success: false, errors: [{ code: 1000 }] }, 400)))
    const res = await postAccount({ name: 'acct', cf_account_id: 'cf-1', token: NEW_TOKEN })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('Token 校验未通过')
    expect(body).toContain('<!doctype html>')
    expect(await accountRows()).toHaveLength(0)
  })

  it('校验通过 → 落库密文，明文与密文都不回显（A1）', async () => {
    const res = await postAccount({ name: 'acct', cf_account_id: 'cf-1', token: NEW_TOKEN })
    // 写成功后回控制台（账号面板在页面顶部，新账号立刻可见）。
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/dashboard')

    const rows = await accountRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.name).toBe('acct')
    expect(rows[0]!.cf_account_id).toBe('cf-1')
    // 落库的只有密文：明文绝不上库。
    expect(rows[0]!.token_cipher).not.toContain(NEW_TOKEN)
    expect(rows[0]!.token_cipher.length).toBeGreaterThan(0)
    const calls = vi.mocked(fetch).mock.calls
    const url = new URL(String(calls[0]![0]))
    expect(url.searchParams.get('account.id')).toBe('cf-1')
    expect(url.searchParams.get('per_page')).toBe('5')
  })

  it.each(['{"success":false}', '<html>private-response</html>', '{"success":true}']) (
    '无有效业务响应不建账号、不记成功审计：%s', async body => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })))
      const res = await postAccount({ name: 'acct', cf_account_id: 'cf-1', token: NEW_TOKEN })
      expect(res.status).toBe(200)
      expect(await accountRows()).toHaveLength(0)
      expect(await query(env.DB, "SELECT action FROM audit WHERE result = 'ok'")).toHaveLength(0)
      expect(await res.text()).not.toContain(NEW_TOKEN)
    },
  )

  it.each([{ result: [55] }, { result: [{ id: 'z1', name: 'example.com', account: { id: 'cf-other' } }] }])(
    '验证列表畸形或属于别的账号时不建账号：%j', async ({ result }) => {
      vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ success: true, result })))
      const res = await postAccount({ name: 'acct', cf_account_id: 'cf-1', token: NEW_TOKEN })
      expect(res.status).toBe(200)
      expect(await accountRows()).toHaveLength(0)
      expect(await res.text()).toContain('Token 校验未通过')
    },
  )

  it('二次确认 token 缺失 → 拒绝，不发 CF、不写库', async () => {
    // 模拟表单里没有 confirm_token（这正是线上「需要二次确认」的根因）。
    const res = await SELF.fetch('https://x/accounts', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://x',
        cookie: confirmCookie,
      },
      body: new URLSearchParams({ name: 'acct', cf_account_id: 'cf-1', token: NEW_TOKEN }).toString(),
    })
    // 拒绝时**必须给出提示**（完整页面），不能静默 302 回列表——那会让人以为成功了。
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('需要二次确认')
    expect(body).toContain('<!doctype html>')
    expect(await accountRows()).toHaveLength(0)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('dashboard 的建账号表单必须带 confirm_token（否则永远「需要二次确认」）', async () => {
    const res = await SELF.fetch('https://x/dashboard', { headers: { cookie } })
    const html = await res.text()
    // 本用例验证字段存在；同一会话的稳定性由多标签页用例覆盖。
    const match = /name="confirm_token" value="([^"]*)"/.exec(html)
    expect(match).not.toBeNull()
    expect(match![1]!.length).toBeGreaterThan(0)
  })
})

describe('POST /accounts/:id/delete 删除账号', () => {
  it('删除后行消失，关联 zones 一并级联删除', async () => {
    await postAccount({ name: 'acct', cf_account_id: 'cf-1', token: NEW_TOKEN })
    const rows = await accountRows()
    const id = rows[0]!.id
    await exec(
      env.DB,
      'INSERT INTO zones (account_id, zone_id, name, status, custom_domain_count) VALUES (?, ?, ?, ?, ?)',
      id,
      'z1',
      'a.example.com',
      'active',
      0,
    )

    const res = await SELF.fetch(`https://x/accounts/${id}/delete`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://x',
        cookie: confirmCookie,
      },
      body: new URLSearchParams({ confirm_token: confirmTokenValue }).toString(),
    })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/dashboard')
    expect(await accountRows()).toHaveLength(0)
    const zones = await query<{ zone_id: string }>(env.DB, 'SELECT zone_id FROM zones')
    expect(zones).toHaveLength(0)
  })
})

describe('dashboard 账号面板', () => {
  it('GET /dashboard 下发 cfhub-confirm Cookie（账号表单的双提交期望值侧）', async () => {
    const res = await SELF.fetch('https://x/dashboard', { headers: { cookie } })
    expect(res.status).toBe(200)
    const setCookie = res.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain('cfhub-confirm=')
    expect(setCookie).toContain('HttpOnly')
  })

  it('渲染账号面板与 CF Account ID；无账号时给引导', async () => {
    const empty = await SELF.fetch('https://x/dashboard', { headers: { cookie } })
    const emptyHtml = await empty.text()
    expect(emptyHtml).toContain('Cloudflare 账号')
    expect(emptyHtml).toContain('还没有账号')

    await postAccount({ name: 'acct', cf_account_id: 'cf-1', token: NEW_TOKEN })
    const res = await SELF.fetch('https://x/dashboard', { headers: { cookie } })
    const html = await res.text()
    expect(html).toContain('cf-1')
    expect(html).not.toContain(NEW_TOKEN)
  })
})