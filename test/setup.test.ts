/**
 * /setup 首次运行引导（plan Task 4）。
 *
 * 跑在真实 workerd + 真 D1（`env.DB`，与 Worker 同 isolate），经 `cloudflare:test`
 * 的 `SELF` 打到 Worker 入口，`applyD1Migrations` + `inject('migrations')` 应用迁移
 * （同 test/smoke.test.ts、test/services/meta.test.ts 的取法）。
 *
 * 前置：本文件在 `default` project 下跑（无 secret 绑定），故 `beforeEach` 自己把 4 个
 * **确定性假 secret** 注入 `env`（与 smoke.test.ts 同法）——否则 `index.ts` 的 fail-closed
 * 启动校验会把每个请求拦成 503，测试只能拿到 503 而非真实页面。
 *
 * 核心断言：
 * - GET 渲染表单（含 `name="username"`）；POST 写三行 meta 后 302 /login 且 isSetupComplete。
 * - 两次密码不一致 / 空表单 / 缺 password_confirm → 200 回显错误、不写库（防空密码管理员）。
 * - 完成后 GET/POST 都 302 /login 且 meta 整表逐行不变（向导只走一次，不覆盖凭据）。
 * - 完成后 `/setup` 命名空间变体（尾斜杠、双斜杠、`%2f`）同样 302 /login，不渲染表单、不写库。
 * - 任何响应都不回显密码明文（A1）。
 */
import { describe, it, expect, beforeEach, inject } from 'vitest'
import { SELF, env, applyD1Migrations } from 'cloudflare:test'
import { isSetupComplete } from '../src/services/meta'
import { exec, query } from '../src/db/client'
import { clearMeta } from './helpers/seed'
import type { TestMigration } from './global-setup'

const migrations = inject('migrations')

/** 假配置：口令是测试占位值（非真实密钥）；仅为越过 `index.ts` 的 fail-closed 启动校验。 */
const TOKEN_PASSPHRASE = 'test-passphrase'

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  // meta 是配置表，用例间不共享状态：每个用例从空 meta 起。
  await clearMeta(env.DB)
  // default project 无 secret 绑定，注入口令以越过 fail-closed（同 smoke.test.ts）。
  ;(env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE = TOKEN_PASSPHRASE
})

/**
 * 同源 POST /setup（表单走 urlencoded，与仓库其它路由测试同法）。
 *
 * 两处刻意偏离 brief 的示例写法，都是传输机制而非断言值：
 * - 不用 `FormData` 作 body：本仓库所有路由测试（smoke/zone/…）一律 urlencoded。
 * - 带 `redirect: 'manual'`：`SELF.fetch` 默认跟随重定向，会把 302 跟到 `/login` 变成 200，
 *   断言 302 就必须手动。字段名/取值/断言与 brief 完全一致。
 */
function postSetup(fields: Record<string, string>): Promise<Response> {
  return SELF.fetch('https://x/setup', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'https://x',
    },
    body: new URLSearchParams(fields).toString(),
  })
}

/** 读全部 meta 行（按 key 排序的 key/value 对）：用于断言"整表逐行不变"，而非只比行数。 */
function metaRows(): Promise<{ key: string; value: string }[]> {
  return query<{ key: string; value: string }>(env.DB, 'SELECT key, value FROM meta ORDER BY key')
}

describe('/setup 首次运行引导', () => {
  it('GET /setup 渲染表单', async () => {
    const res = await SELF.fetch('https://x/setup', { method: 'GET' })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('name="username"')
  })

  it('POST /setup 写入管理员凭据后会话密钥，并跳 /login', async () => {
    const res = await postSetup({ username: 'admin', password: 'pw', password_confirm: 'pw' })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
    expect(await isSetupComplete(env.DB)).toBe(true)
  })

  it('两次密码不一致时不写库并回显错误', async () => {
    const res = await postSetup({ username: 'admin', password: 'pw', password_confirm: 'other' })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('两次密码需一致')
    expect(await isSetupComplete(env.DB)).toBe(false)
  })

  // 盯住"任一为空"的三道空串检查：若删掉它们、只剩 `pass !== confirm`，空表单（pass 与
  // confirm 都是空串、彼此相等）会畅通无阻地建出一个空密码管理员。以下两例各守一条路径。
  it('空表单不写库并回显错误（防空密码管理员）', async () => {
    const res = await postSetup({})
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('两次密码需一致')
    expect(await isSetupComplete(env.DB)).toBe(false)
    // 启动路径会写 sessionSecret/encKeySalt/encKeyCheck 三行（非凭据），故断言"凭据行不存在"
    // 而非"meta 整表为空"——管理员用户名/hash 两行才是 isSetupComplete 的判据。
    const credRows = await query<{ key: string }>(
      env.DB,
      "SELECT key FROM meta WHERE key IN ('adminUsername', 'adminPasswordHash')",
    )
    expect(credRows).toHaveLength(0)
  })

  it('缺 password_confirm 不写库并回显错误', async () => {
    const res = await postSetup({ username: 'admin', password: 'pw' })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('两次密码需一致')
    expect(await isSetupComplete(env.DB)).toBe(false)
    const credRows = await query<{ key: string }>(
      env.DB,
      "SELECT key FROM meta WHERE key IN ('adminUsername', 'adminPasswordHash')",
    )
    expect(credRows).toHaveLength(0)
  })

  it('完成后 GET/POST /setup 均不写库（302 /login）', async () => {
    const done = await postSetup({ username: 'admin', password: 'pw', password_confirm: 'pw' })
    expect(done.status).toBe(302)
    const before = await metaRows()

    const get = await SELF.fetch('https://x/setup', { method: 'GET', redirect: 'manual' })
    expect(get.status).toBe(302)
    expect(get.headers.get('location')).toBe('/login')

    // 换一个用户名再 POST：若幂等失效会覆盖凭据/加行。逐行比对 key/value（非仅行数），
    // 故"行数不变但 adminUsername 被改写"这类缺陷也会被抓住。
    const post = await postSetup({ username: 'root', password: 'newpw', password_confirm: 'newpw' })
    expect(post.status).toBe(302)
    expect(post.headers.get('location')).toBe('/login')

    expect(await metaRows()).toEqual(before)
  })

  it('完成后 /setup 命名空间变体（尾斜杠、双斜杠、%2f）均不渲染表单、不写库', async () => {
    await postSetup({ username: 'admin', password: 'pw', password_confirm: 'pw' })
    const before = await metaRows()

    // 这些变体不命中精确 `/setup` 路由，若只守精确路径会落到默认 404 而绕过完成闸门；
    // 命名空间闸门须让它们同样 302 /login（不可达），且绝不渲染表单、绝不写库。
    for (const path of ['https://x/setup/', 'https://x//setup', 'https://x/setup%2f']) {
      const res = await SELF.fetch(path, { method: 'GET', redirect: 'manual' })
      expect(res.status, path).toBe(302)
      expect(res.headers.get('location'), path).toBe('/login')
      expect(await res.text(), path).not.toContain('name="username"')
    }

    expect(await metaRows()).toEqual(before)
  })

  it('setup 页不回显密码', async () => {
    // 走错误重渲染路径（两次不一致 → 200 有正文），断言正文不含密码明文：
    // 回填密码框这类缺陷会在这里现形。
    const res = await postSetup({ username: 'admin', password: 'super-secret-pw', password_confirm: 'mismatch' })
    expect(res.status).toBe(200)
    expect(await res.text()).not.toContain('super-secret-pw')
  })
})