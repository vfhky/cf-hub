/**
 * 首次运行引导路由（spec §7.2；plan Task 4）。
 *
 * GET  /setup：未完成则渲染表单；已完成 302 /login（向导只走一次，完成后不再展示空表单）。
 * POST /setup：已完成直接 302 /login（幂等，重复提交不覆盖已建凭据）；否则取 form 三字段，
 *   任一为空、两次密码不一致、或口令短于 `MIN_ADMIN_PASSWORD_LENGTH` → 200 重渲染带错误
 *   （不写库）；通过则派生口令 hash，交 `services/meta` 的 `writeSetupCredentials` 落库
 *   （两行凭据一次创建，不覆盖已有管理员），302 /login。
 *
 * 不变量：
 * - 明文密码只在 `hashPassword` 调用期间被使用，不落盘、不进日志、不回显、不进错误链。
 * - **本路由不直接写 D1**（CLAUDE.md"模块不直接写 D1"）：落库经服务层 `writeSetupCredentials`，
 *   路由不拼 meta 行、不开 batch、不生成会话密钥。
 * - 完成后整个 `/setup` 命名空间不可达：精确路径由处理器闸门守，尾斜杠/双斜杠/`%2f` 等变体
 *   由 `setupNamespaceGate`（挂在 `index.ts`）在路由之前守，杜绝绕过。
 * - CSRF（Origin 校验）由 `index.ts` 统一挂载，本路由不重复校验。
 * - 本路由不读 env、不打 CF。
 */

import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { isSetupComplete, writeSetupCredentials } from '../services/meta'
import { generateSalt, hashPassword } from '../crypto/password'
import { MIN_ADMIN_PASSWORD_LENGTH } from '../config'
import { setupPage } from '../views/setup'
import type { Env, Variables } from '../app-types'

/** 校验失败提示。固定串，不含任何用户输入（空字段与两次不一致共用一条，不泄露哪一项错）。 */
const SETUP_ERROR_BODY = '请填写用户名和密码，且两次密码需一致'

/** 口令强度不足提示。固定串：只带阈值常量，绝不含口令本身或其实际长度（不回显用户输入）。 */
const SETUP_PASSWORD_TOO_SHORT_BODY = `管理员口令至少需 ${MIN_ADMIN_PASSWORD_LENGTH} 字符`

/**
 * 请求路径是否落在 `/setup` 命名空间（含尾斜杠、重复斜杠、`%2f` 编码等变体）。
 *
 * 归一化后比较：先解码 `%2f`、再折叠连续斜杠，然后判 `=== '/setup'` 或 `startsWith('/setup/')`。
 * 刻意不走 Hono 路由匹配：`/setup/`、`//setup`、`/setup%2f` 这些变体不命中 `/setup` 这条精确
 * 路由，会落到默认 404 而**绕过** `isSetupComplete` 闸门；在路由之前归一化拦下它们，才能让
 * "完成后整个 `/setup` 命名空间不可达"成立，也防止将来在 `/setup/` 前缀下加路由时重新开口。
 */
export function isSetupNamespace(pathname: string): boolean {
  const normalized = pathname.replace(/%2f/gi, '/').replace(/\/{2,}/g, '/')
  return normalized === '/setup' || normalized.startsWith('/setup/')
}

/**
 * `/setup` 命名空间闸门中间件：完成后任何变体一律 302 /login，不渲染表单、不写库。
 *
 * 挂在 `index.ts`（鉴权之前、路由之前），只对本命名空间的路径查 `isSetupComplete`——其余
 * 请求仅做一次字符串判断即放行，开销可忽略。精确 `/setup` 的 GET/POST 处理器仍各自保留
 * `isSetupComplete` 检查（防御纵深：即便脱离本闸门单独挂载 setupRoute，精确路径也不漏）。
 */
export function setupNamespaceGate(options: { db: D1Database }) {
  const { db } = options
  return createMiddleware<{ Bindings: Env; Variables: Variables }>(async (c, next) => {
    if (isSetupNamespace(c.req.path) && (await isSetupComplete(db))) {
      return c.redirect('/login')
    }
    return next()
  })
}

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

    // 10k 迭代下抗暴破靠口令熵（非迭代数），故管理员口令强制 ≥32 字符——这是未鉴权访客
    // 唯一能直接猛敲的凭据（/login）。短口令拒收，不写库；错误串只带阈值，不含口令或其长度。
    if (pass.length < MIN_ADMIN_PASSWORD_LENGTH) {
      return c.html(setupPage({ error: SETUP_PASSWORD_TOO_SHORT_BODY }), 200)
    }

    // 明文密码只在这次 hashPassword 调用期间被使用；盐每部署随机，hash 串自包含。
    const passwordHash = await hashPassword(pass, generateSalt())
    // 资格判定与凭据创建在服务层原子执行；竞争败者同样跳登录，不覆盖管理员。
    await writeSetupCredentials(db, { username: user, passwordHash })

    return c.redirect('/login')
  })

  return app
}