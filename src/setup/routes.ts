/**
 * 首次运行引导路由（spec §7.2；plan Task 4）。
 *
 * GET  /setup：未完成则渲染表单；已完成 302 /login（向导只走一次，完成后不再展示空表单）。
 * POST /setup：已完成直接 302 /login（幂等，重复提交不覆盖已建凭据）；否则取 form 三字段，
 *   任一为空或两次密码不一致 → 200 重渲染带错误（不写库）；通过则派生口令 hash、生成会话
 *   密钥，三行 meta 一次 `db.batch` 写入（D1 的 batch 即事务，任一失败整体回滚），302 /login。
 *
 * 不变量：
 * - 明文密码只在 `hashPassword` 调用期间被使用，不落盘、不进日志、不回显、不进错误链。
 * - key 一律用 `META_KEYS` 常量，不写字面量：写错 key = 向导白走且 `isSetupComplete` 永假。
 * - CSRF（Origin 校验）由 `index.ts` 统一挂载，本路由不重复校验。
 * - 本路由不读 env、不打 CF：只写 D1 的 meta（非密钥的运行时配置）。
 */

import { Hono } from 'hono'
import { META_KEYS, isSetupComplete } from '../services/meta'
import { generateSalt, hashPassword } from '../crypto/password'
import { setupPage } from '../views/setup'
import type { Env, Variables } from '../index'

/** 校验失败提示。固定串，不含任何用户输入（空字段与两次不一致共用一条，不泄露哪一项错）。 */
const SETUP_ERROR_BODY = '请填写用户名和密码，且两次密码需一致'

/** 会话密钥字节数：32 字节 = 256 bit。 */
const SESSION_SECRET_BYTES = 32

/** meta 写入语句（存在即覆盖）：三行同一形状，与 `setMeta` 的 UPSERT 一致。 */
const UPSERT_SQL =
  'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'

/** 生成会话密钥（随机 32 字节 base64）。 */
function generateSessionSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(SESSION_SECRET_BYTES))
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

export interface SetupRouteOptions {
  /** D1 绑定。 */
  db: D1Database
}

/**
 * 构造首次运行引导路由。
 *
 * 依赖经参数注入（不读 env）：本路由只写 meta，fail-closed 由 `index.ts` 的 `loadConfig` 保证。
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
    const sessionSecret = generateSessionSecret()

    // 三行 meta 一次 batch 写入：D1 batch 即事务，任一失败整体回滚——避免"写了用户名没写
    // hash"的半完成态（那会让 isSetupComplete 误判未完成，向导重走却覆盖不了已写用户名）。
    await db.batch([
      db.prepare(UPSERT_SQL).bind(META_KEYS.adminUsername, user),
      db.prepare(UPSERT_SQL).bind(META_KEYS.adminPasswordHash, passwordHash),
      db.prepare(UPSERT_SQL).bind(META_KEYS.sessionSecret, sessionSecret),
    ])

    return c.redirect('/login')
  })

  return app
}