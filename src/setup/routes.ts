/**
 * 首次运行引导路由（spec §7.2；plan Task 4）。
 *
 * GET  /setup：未完成则渲染表单；已完成 302 /login（向导只走一次，完成后不再展示空表单）。
 * POST /setup：已完成直接 302 /login（幂等，重复提交不覆盖已建凭据）；否则取 form 三字段，
 *   任一为空或两次密码不一致 → 200 重渲染带错误（不写库）；通过则派生口令 hash，交
 *   `services/meta` 的 `writeSetupCredentials` 落库（三行 meta 同事务），302 /login。
 *
 * 不变量：
 * - 明文密码只在 `hashPassword` 调用期间被使用，不落盘、不进日志、不回显、不进错误链。
 * - **本路由不直接写 D1**（CLAUDE.md"模块不直接写 D1"）：落库经服务层 `writeSetupCredentials`，
 *   路由不拼 meta 行、不开 batch、不生成会话密钥。
 * - CSRF（Origin 校验）由 `index.ts` 统一挂载，本路由不重复校验。
 * - 本路由不读 env、不打 CF。
 */

import { Hono } from 'hono'
import { isSetupComplete, writeSetupCredentials } from '../services/meta'
import { generateSalt, hashPassword } from '../crypto/password'
import { setupPage } from '../views/setup'
import type { Env, Variables } from '../index'

/** 校验失败提示。固定串，不含任何用户输入（空字段与两次不一致共用一条，不泄露哪一项错）。 */
const SETUP_ERROR_BODY = '请填写用户名和密码，且两次密码需一致'

export interface SetupRouteOptions {
  /** D1 绑定（仅转交服务层，本路由不直接读写）。 */
  db: D1Database
}

/**
 * 构造首次运行引导路由。
 *
 * 依赖经参数注入（不读 env）：本路由不直接写 D1，fail-closed 由 `index.ts` 的 `loadConfig` 保证。
 */
export function setupRoute(options: SetupRouteOptions): Hono<{ Bindings: Env; Variables: Variables }> {
  const { db } = options
  const app = new Hono<{ Bindings: Env; Variables: Variables }>()

  app.get('/setup', async (c) => {
    // 已完成则不再展示向导：GET 也收口到 /login，避免完成后还能看到空表单。
    if (await isSetupComplete(db)) return c.redirect('/login')
    return c.html(setupPage())
  })

  app.post('/setup', async (c) => {
    // 已完成：幂等 302，重复 POST 不覆盖已建凭据（向导只走一次）。
    if (await isSetupComplete(db)) return c.redirect('/login')

    // 只取 form 三字段；缺字段按空串处理（任一为空即视为未填，重渲染而非写库）。
    const form = await c.req.formData().catch(() => null)
    const username = form?.get('username')
    const password = form?.get('password')
    const passwordConfirm = form?.get('password_confirm')
    const user = typeof username === 'string' ? username : ''
    const pass = typeof password === 'string' ? password : ''
    const confirm = typeof passwordConfirm === 'string' ? passwordConfirm : ''

    // 任一为空或两次不一致 → 200 重渲染带错误，不写库；错误串不含用户输入，密码不回显。
    if (user === '' || pass === '' || confirm === '' || pass !== confirm) {
      return c.html(setupPage({ error: SETUP_ERROR_BODY }), 200)
    }

    // 明文密码只在这次 hashPassword 调用期间被使用；盐每部署随机，hash 串自包含。
    const passwordHash = await hashPassword(pass, generateSalt())
    // 凭据与会话密钥的落库收口在服务层（路由不直接写 D1）：三行 meta 同事务写入。
    await writeSetupCredentials(db, { username: user, passwordHash })

    return c.redirect('/login')
  })

  return app
}