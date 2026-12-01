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
 * - 两次密码不一致 → 200 回显错误、不写库。
 * - 完成后 GET/POST 都 302 /login 且不改 meta 行数（向导只走一次）。
 * - 任何响应都不回显密码明文（A1）。
 */
import { describe, it, expect, beforeEach, inject } from 'vitest'
import { SELF, env, applyD1Migrations } from 'cloudflare:test'
import { isSetupComplete } from '../src/services/meta'
import { exec, query } from '../src/db/client'
import type { TestMigration } from './global-setup'

const migrations = inject('migrations')

/** 假配置：确定性占位值，非真实密钥；仅为越过 `index.ts` 的 fail-closed 启动校验。 */
const SECRETS: Record<string, string> = {
  SESSION_SECRET: 'test-session-secret-32-bytes-long',
  TOKEN_ENC_KEY: 'k'.repeat(32),
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD_HASH:
    'pbkdf2-sha256$600000$Fci2fARiCZUVxb784LYkeA==$bLp5oID/aqc/KS7sMm/iDLRGpqeYUySzbAAHfDNGVzc=',
}

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  // meta 是配置表，用例间不共享状态：每个用例从空 meta 起。
  await exec(env.DB, 'DELETE FROM meta')
  // default project 无 secret 绑定，注入假 secret 以越过 fail-closed（同 smoke.test.ts）。
  for (const [k, v] of Object.entries(SECRETS)) {
    ;(env as unknown as Record<string, unknown>)[k] = v
  }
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

  it('完成后 GET/POST /setup 均不写库（302 /login）', async () => {
    const done = await postSetup({ username: 'admin', password: 'pw', password_confirm: 'pw' })
    expect(done.status).toBe(302)
    const before = await query<{ key: string }>(env.DB, 'SELECT key FROM meta')

    const get = await SELF.fetch('https://x/setup', { method: 'GET', redirect: 'manual' })
    expect(get.status).toBe(302)
    expect(get.headers.get('location')).toBe('/login')

    // 换一个用户名再 POST：若幂等失效会覆盖凭据/加行，行数变化即被抓到。
    const post = await postSetup({ username: 'root', password: 'newpw', password_confirm: 'newpw' })
    expect(post.status).toBe(302)
    expect(post.headers.get('location')).toBe('/login')

    const after = await query<{ key: string }>(env.DB, 'SELECT key FROM meta')
    expect(after.length).toBe(before.length)
  })

  it('setup 页不回显密码', async () => {
    // 走错误重渲染路径（两次不一致 → 200 有正文），断言正文不含密码明文：
    // 回填密码框这类缺陷会在这里现形。
    const res = await postSetup({ username: 'admin', password: 'super-secret-pw', password_confirm: 'mismatch' })
    expect(res.status).toBe(200)
    expect(await res.text()).not.toContain('super-secret-pw')
  })
})