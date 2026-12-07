/**
 * Worker 入口（spec §7.1、§10）。
 *
 * fail-closed：每个请求先 `loadConfig(env)`，缺 `TOKEN_PASSPHRASE` 即返回 503
 * 纯文本"配置错误"，**不挂载任何路由、不打任何 CF API**。会话密钥与加密密钥
 * 经 `getSessionSecret`/`getEncKey` 从 meta 取（缺则生成并落库），校验不过一律
 * ConfigError → 503。错误只以 ConfigError 的形式在本模块内被吞掉：消息不进响应、
 * 不进日志、不进错误链（防 A1 泄露）。
 *
 * 路由（§5）在 Task 5 起挂在这里；Cron（§10.1）在 Task 10 实现。
 */

import { Hono } from 'hono'
import { TrieRouter } from 'hono/router/trie-router'
import { ConfigError, loadConfig, type Config } from './config'
import { loginRoute } from './auth/login'
import { authMiddleware } from './auth/middleware'
import { pruneLoginFailures } from './auth/rate-limit'
import { logoutRoute } from './auth/logout'
import { setupRoute, setupNamespaceGate } from './setup/routes'
import { APP_CSS } from './views/styles'
import { APP_JS } from './views/assets'
import { BRAND_ASSET_PATH, FAVICON_PATH, BRAND_SVG } from './views/brand'
import { CORE_ROUTES, buildNavigation, buildNavigationGroups } from './views/navigation'
import { overviewPage } from './views/overview'
import { loadWorkspaceAccounts, listWorkspaceAccounts, loadOverviewTotals, readWorkspaceOperations, listSyncRuns, listAudit, parsePage, WorkspaceContextError } from './services/workspace'
import { syncRunsPage, auditPage } from './views/history'
import { basicWorkspaceContext } from './views/layout'
import { accountsRoutes } from './accounts/routes'
import { errorPage } from './views/error'
import { getEncKey, getSessionSecret } from './services/secrets'
import { getMeta, isSetupComplete, META_KEYS } from './services/meta'
import { Budget, BudgetError } from './services/budget'
import { withD1Budget } from './services/d1-budget'
import { runScheduledTasks } from './sync/scheduler'
import { MODULE_REGISTRY } from './modules/registry'
import type { ModuleDefinition } from './modules/types'
import { createModuleSyncDeps, createModuleRouteDeps, createLiveReadDeps } from './services/module-deps'
import { liveDataScript } from './views/live-data'
import type { Env, Variables } from './app-types'
export type { Env, Variables } from './app-types'
import { securityHeaders, withSecurityHeaders, errorRedaction } from './middleware/security'
import { csrfProtect } from './middleware/csrf'
import { confirmationToken, setConfirmationCookies } from './services/confirmation'

/** fail-closed 响应：503 + 卡片页，绝不回显任何配置值、secret 名或原因。安全头照挂。 */
function configErrorResponse(): Response {
  return withSecurityHeaders(
    new Response(
      errorPage({
        title: '配置错误',
        message: '配置错误',
        hint: '请检查 Worker 的 secret 配置是否完整后重试。',
      }),
      {
        status: 503,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      },
    ),
  )
}

/**
 * Cron 主体：维护登录失败历史，仅派发显式活跃的同步能力；两类预算每调用共享。
 *
 * `modules` 可注入（默认生产注册表），供测试喂夹具模块走同一份派发逻辑。
 */
export async function runScheduled(
  env: Env,
  ctx: ExecutionContext,
  modules: readonly ModuleDefinition[] = MODULE_REGISTRY,
): Promise<void> {
  let config: Config
  let db: D1Database
  let d1Budget: Budget
  let tokenEncKey: CryptoKey
  try {
    config = loadConfig(env)
    d1Budget = new Budget(config.D1_QUERY_BUDGET)
    db = withD1Budget(env.DB, d1Budget)
    await getSessionSecret(db)
    tokenEncKey = await getEncKey(db, config.TOKEN_PASSPHRASE)
  } catch (err) {
    if (err instanceof ConfigError || err instanceof BudgetError) return
    throw err
  }
  await pruneLoginFailures(db, Math.floor(Date.now() / 1000))
  const budget = new Budget(config.SUBREQUEST_BUDGET)
  const deps = createModuleSyncDeps(db, tokenEncKey)
  await runScheduledTasks(db, ctx, modules, deps, budget, d1Budget)
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext, modules: readonly ModuleDefinition[] = MODULE_REGISTRY): Promise<Response> {
    let config: Config
    let db: D1Database
    let d1Budget: Budget
    let sessionSecret: string
    let tokenEncKey: CryptoKey
    try {
      config = loadConfig(env)
      d1Budget = new Budget(config.D1_QUERY_BUDGET)
      db = withD1Budget(env.DB, d1Budget)
      // 会话密钥与账号 Token 加密密钥在启动期取（meta 缺则生成并落库）：缺口令/校验不过
      // 一律 ConfigError → 503，绝不"没配就放行"。
      sessionSecret = await getSessionSecret(db)
      tokenEncKey = await getEncKey(db, config.TOKEN_PASSPHRASE)
    } catch (err) {
      // 只有 ConfigError 才转 503；其它异常照常抛出（由 runtime 处理），
      // 且不把 err 放进响应或日志，避免值经错误链外泄。
      if (err instanceof ConfigError || err instanceof BudgetError) return configErrorResponse()
      throw err
    }

    // **必须显式用 TrieRouter（Hono 的坑，Task 12 踩到）**：默认的 RegExpRouter 会
    // 把 `app.use(path, mw)` 当成"参数路由"来编（它按 `mw.length` 判断），而
    // `createMiddleware` 产出的是 2 参函数 `(c, next)`——于是 `/zones` 被编成参数
    // 路由，一旦再注册 `/zones/:id/pause` 这类真参数路由，`ALL /zones` 就再也匹配
    // 不上，鉴权中间件**静默失效**（不是报错，是放行）。TrieRouter 按路径段匹配，
    // 行为确定，这里直接指定（SmartRouter 会在 RegExpRouter 抛
    // UnsupportedPathError 时回退到它，但显式指定更可预期）。
    const app = new Hono<{ Bindings: Env; Variables: Variables }>({ router: new TrieRouter() })
    // 请求层安全（spec §7.5）：安全头必须**最先**注册，这样每条响应（含 fail-closed
    // 503 之外的 302/403/404/500）都被套上严格 CSP 等头。
    app.use(securityHeaders())
    // 错误脱敏：未捕获异常 → 500，响应体只含固定错误码 + 请求 ID，详情只进（脱敏
    // 后的）服务端日志。刻意挂在 `onError` 而非中间件里：Hono 的 compose 会用
    // onError 的返回值覆盖中间件返回的响应（实测），挂这里才不会被盖成
    // "Internal Server Error"。
    const redactError = errorRedaction()
    app.onError((err, c) => err instanceof WorkspaceContextError
      ? c.html(errorPage({ title: '目标不存在', message: '目标不存在或归属不符', hint: '请重新选择账号和域名。' }), 404)
      : redactError(err))
    app.use(async (c, next) => {
      c.set('config', config)
      await next()
    })

    // CSRF（spec §7.5）：变更请求（POST/PUT/PATCH/DELETE）必须同源，缺失 Origin 也拒
    // （fail-closed）。**注册在鉴权中间件之前，故 csrf 先跑**：未登录的跨站写请求
    // 拿到 403 而不是 302 /login——这比先跳登录更好（跨站请求本就不该被引导去登录），
    // 且 403 不泄露"该路径存在受保护资源"以外的任何信息。GET/HEAD/OPTIONS 不受影响。
    app.use(csrfProtect({ expectedOrigin: new URL(request.url).origin }))

    // 首次运行引导（spec §7.2）：**公开路由，必须挂在鉴权中间件之前**——`/setup` 不在
    // `PROTECTED_PREFIXES` 里，否则未登录访问会被 302 到 /login，而 `/login` 又依赖尚
    // 未创建的管理员，向导将永久不可达（首次部署锁死）。Task 5 的配置折叠在此挂载之上构建。
    // 命名空间闸门先于路由：完成后 `/setup` 及其一切变体（尾斜杠、双斜杠、`%2f`）都 302 /login，
    // 不落到默认 404 而绕过完成校验，也挡住将来在 `/setup/` 前缀下新增的路由。
    app.use(setupNamespaceGate({ db: db }))
    app.route('/', setupRoute({ db: db }))

    // 全站样式（spec §7.5：严格 CSP `style-src 'self'`，样式必须是外部样式表）：
    // **公开路由，必须挂在鉴权中间件之前**——否则未登录的 /login 与首次运行的 /setup
    // 拿不到样式，页面会退化成裸 HTML。
    app.get('/assets/app.css', (c) =>
      c.body(APP_CSS, 200, {
        'content-type': 'text/css; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      }),
    )

    app.get('/assets/app.js', c => c.body(`${APP_JS}\n${liveDataScript(config.LIVE_READ_CONCURRENCY)}`, 200, {
      'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600',
    }))

    for (const path of [BRAND_ASSET_PATH, FAVICON_PATH]) app.get(path, c => c.body(BRAND_SVG, 200, {
      'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=3600',
    }))

    // 受保护路由：无有效会话 → 302 /login。登录路由（/login）是公开的，不在列表里，
    // 否则未登录 POST /login 会被拦成 302 → 重定向死循环。
    //
    // 核心路由显式保护；模块前缀来自同一注册表，在挂载模块路由前统一注册。
    // TrieRouter 的 /prefix/* 同时覆盖前缀本身及子路径，只注册一次，避免重复续期鉴权。
    const authMw = authMiddleware({ db, sessionSecret })
    const PROTECTED_PREFIXES = [...new Set([...CORE_ROUTES.filter(route => route.protected).map(route => route.prefix), ...modules.map(definition => definition.manifest.prefix)])]
    for (const prefix of PROTECTED_PREFIXES) {
      app.use(`${prefix}/*`, authMw)
    }
    // 派生只在已验证（含续期后的）会话上进行；模块不接收会话签名秘密。
    app.use('*', async (c, next) => {
      const session = c.get('session')
      if (session !== undefined) c.set('confirmationToken', await confirmationToken(session, sessionSecret))
      await next()
    })

    // 管理员凭据从 meta 取（/setup 写入）：首次运行已完成才挂登录路由（isSetupComplete
    // 保证 GET /login 未完成时跳 /setup）。凭据缺失（未完成）时登录路由仍挂载，但
    // isSetupComplete 会把 GET 导向 /setup，POST 走 verifyPassword(空 hash) → 401。
    const adminUsername = (await getMeta(db, META_KEYS.adminUsername)) ?? ''
    const adminPasswordHash = (await getMeta(db, META_KEYS.adminPasswordHash)) ?? ''
    app.route(
      '/',
      loginRoute({
        kv: env.RATE_LIMIT,
        db,
        adminUsername,
        adminPasswordHash,
        sessionSecret,
        isSetupComplete: () => isSetupComplete(db),
      }),
    )
    // 登出（spec §7.3 精确吊销）：吊销当前会话的 jti 并清 Cookie。
    app.route('/', logoutRoute({ db: db }))

    // 账号管理（spec §7.2）：添加/删除 Cloudflare 账号，Token 只以密文落库。
    const budget = new Budget(config.SUBREQUEST_BUDGET)
    app.route('/accounts', accountsRoutes({ db, tokenEncKey, budget, live: createLiveReadDeps(db, tokenEncKey, budget, config) }))

    // 路由与同步工厂共用注册表；实际 D1 提交、密钥及预算由服务闭包持有。
    for (const definition of modules) {
      app.route(definition.manifest.prefix, definition.createRoutes(
        createModuleRouteDeps(db, tokenEncKey, budget, d1Budget, definition, config),
      ))
    }

    // 登录后的落地页（spec §1/§2）。登录成功 302 到 `/`，故这里必须把 `/` 收口到
    // 仪表盘——否则用户登录后撞 404，跨账号视图（产品全部意义）反而不可达。
    app.get('/', (c) => c.redirect('/dashboard'))

    // 首屏只查本地账号；资源数量由独立的实时查询获取。
    app.get('/dashboard', async c => {
      const accountId = c.req.query('account') || undefined
      const [accounts, page, totals] = await Promise.all([
        loadWorkspaceAccounts(db, accountId), listWorkspaceAccounts(db, parsePage(c.req.query('page')), accountId), loadOverviewTotals(db, accountId),
      ])
      const states = await readWorkspaceOperations(db, page.rows.map(row => row.id), modules.map(module => module.manifest.id))
      const confirmToken = c.get('confirmationToken')
      const manifests = modules.map(module => module.manifest)
      const response = c.html(overviewPage({ accounts, accountId, confirmToken, navigation: buildNavigation(manifests), navigationGroups: buildNavigationGroups(manifests) }, page, totals, states))
      setConfirmationCookies(response.headers, confirmToken)
      return response
    })

    app.get('/sync-runs', async c => {
      const accountId = c.req.query('account') || undefined
      const filters = { accountId, task: c.req.query('task'), status: c.req.query('status'), page: parsePage(c.req.query('page')) }
      const [accounts, page] = await Promise.all([loadWorkspaceAccounts(db, accountId), listSyncRuns(db, filters)])
      const confirmToken = c.get('confirmationToken')
      const response = c.html(syncRunsPage(basicWorkspaceContext(accounts, confirmToken, accountId), page, modules.map(module => module.manifest), filters))
      setConfirmationCookies(response.headers, confirmToken)
      return response
    })
    app.get('/audit', async c => {
      const accountId = c.req.query('account') || undefined
      const filters = { accountId, action: c.req.query('action'), result: c.req.query('result'), page: parsePage(c.req.query('page')) }
      const [accounts, page] = await Promise.all([loadWorkspaceAccounts(db, accountId), listAudit(db, filters)])
      const confirmToken = c.get('confirmationToken')
      const response = c.html(auditPage(basicWorkspaceContext(accounts, confirmToken, accountId), page, filters))
      setConfirmationCookies(response.headers, confirmToken)
      return response
    })

    // 未匹配任何路由：卡片页 404（原先落到 Hono 默认的纯文本 404，与全站风格脱节）。
    app.notFound((c) =>
      c.html(
        errorPage({
          title: '页面不存在',
          message: '404 Not Found',
          hint: '请检查地址是否正确。',
        }),
        404,
      ),
    )

    return app.fetch(request, env, ctx)
  },

  // Cron（spec §10.1）：定时起跑，读同一份游标续跑。
  //
  // fail-closed：与 fetch 同规矩——先 loadConfig + getSessionSecret + getEncKey，
  // 缺口令/校验不过即直接返回，不跑同步、不打 CF。Cron 没有响应可回，故静默返回
  // （绝不"没配就放行"）。
  //
  // Cron 按注册任务派发；runner 在取得租约后选择活动轮次或创建新保鲜轮次。
  // 工作项由同一注册表的模块工厂构造，测试夹具也走相同派发路径。
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await runScheduled(env, ctx)
  },
}
