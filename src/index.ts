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
import { setCookie } from 'hono/cookie'
import { TrieRouter } from 'hono/router/trie-router'
import { ConfigError, loadConfig, type Config, type ConfigEnv } from './config'
import { loginRoute } from './auth/login'
import { authMiddleware } from './auth/middleware'
import { logoutRoute } from './auth/logout'
import { setupRoute, setupNamespaceGate } from './setup/routes'
import { APP_CSS } from './views/styles'
import { accountsRoutes } from './accounts/routes'
import { errorPage } from './views/error'
import { getEncKey, getSessionSecret } from './services/secrets'
import { getMeta, isSetupComplete, META_KEYS } from './services/meta'
import type { SessionPayload } from './auth/session'
import { Budget } from './services/budget'
import { runSync, type SyncWork } from './sync/runner'
import { query } from './db/client'
import { registry } from './modules/registry'
import type { ModuleManifest } from './modules/types'
import { zoneRoutes, CONFIRM_COOKIE_MAX_AGE_SECONDS } from './modules/zone/routes'
import { setZoneSyncRuntime } from './modules/zone/sync'
import { workerDomainRoutes } from './modules/workers-domain/routes'
import { setWorkerDomainSyncRuntime } from './modules/workers-domain/sync'
import { securityHeaders, withSecurityHeaders, errorRedaction } from './middleware/security'
import { csrfProtect, CONFIRM_COOKIE_NAME } from './middleware/csrf'
import { newConfirmToken } from './services/mutation'
import { renderDashboardFromRows } from './views/dashboard-view'
import type { AccountRow, ZoneRow } from './modules/zone/routes'
import type { WorkerDomainRow } from './modules/workers-domain/routes'

/** 本 Worker 的绑定。secret 名刻意不出现在这里（见 config.ts 的说明）。 */
export interface Env extends ConfigEnv {
  DB: D1Database
  RATE_LIMIT: KVNamespace
}

/**
 * 本轮 Cron 要续跑的 partial 行。
 *
 * 从 `sync_runs` 扫出来，连同模块提供的完整工作项列表一起交给 `runSync`。
 */
interface PendingSync {
  /** 审计行 id（续跑时沿用上一轮 partial 行的 id）。 */
  runId: string
  /** 任务标识（对应 `sync_runs.task`）。 */
  taskId: string
  /** 起始游标（已处理项数）。 */
  cursor: number
  /** 完整工作项列表（runner 按游标迭代）。 */
  work: SyncWork[]
}

/**
 * 扫出所有待续跑的 partial 任务，并取模块提供的完整工作项列表。
 *
 * `modules` 可注入（默认生产注册表）：测试传含夹具模块的数组，走的是**同一份**
 * 派发实现，而不是测试专用分支——这正是生产唯一的派发路径。
 */
export async function collectPendingSync(
  db: D1Database,
  modules: readonly ModuleManifest[] = registry,
): Promise<PendingSync[]> {
  const partials = await query<{ id: string; task: string; cursor: string | null }>(
    db,
    "SELECT id, task, cursor FROM sync_runs WHERE status = 'partial'",
  )
  const pending: PendingSync[] = []
  for (const row of partials) {
    const raw = row.cursor ?? '0'
    const parsed = Number.parseInt(raw, 10)
    const cursor = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
    // 按 task 找模块：模块 id 对应 `sync_runs.task`，模块声明的 sync.taskId
    // 才是真正的任务标识。
    const module = modules.find((m) => m.id === row.task || m.sync?.taskId === row.task)
    // 未注册的 task（残留行/手工插入）跳过，不阻塞其它。
    // `SyncTaskDef.work` 是必填项（类型上就没有 `run`），故只判模块是否注册：
    // 原先"有 run 没 work 就被静默跳过"的陷阱已由类型关闭。
    if (module?.sync === undefined) continue
    pending.push({
      runId: row.id,
      taskId: row.task,
      cursor,
      work: await module.sync.work(),
    })
  }
  return pending
}

/** 请求上下文上挂载的、已校验过的配置与会话（路由从这里取，不再碰原始 env）。 */
export type Variables = { config: Config; session: SessionPayload }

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
 * Cron 主体：扫 partial 行续跑。
 *
 * `modules` 可注入（默认生产注册表），供测试喂夹具模块走同一份派发逻辑。
 */
export async function runScheduled(
  env: Env,
  ctx: ExecutionContext,
  modules: readonly ModuleManifest[] = registry,
): Promise<void> {
  let config: Config
  let sessionSecret: string
  let tokenEncKey: CryptoKey
  try {
    config = loadConfig(env)
    // 会话密钥与账号 Token 加密密钥在启动期取（meta 缺则生成并落库）：缺口令/校验不过
    // 一律 ConfigError → 静默返回（Cron 无响应可回），绝不"没配就放行"。
    sessionSecret = await getSessionSecret(env.DB)
    tokenEncKey = await getEncKey(env.DB, config.TOKEN_PASSPHRASE)
  } catch (err) {
    // 只有 ConfigError 才吞（转静默返回）；其它异常照常抛出，且不回显任何值。
    if (err instanceof ConfigError) return
    throw err
  }
  void sessionSecret

  // 同步任务的运行时（db/key）必须在这里注入：Cron 在冷 isolate 里起跑，
  // `fetch` 那条路的 `setZoneSyncRuntime` 根本没执行过，否则 `work()` 会
  // 因 runtime 为空返回 [] → 该行被标 ok 却什么都没做（评审 Important 3）。
  setZoneSyncRuntime({ db: env.DB, key: tokenEncKey })
  setWorkerDomainSyncRuntime({ db: env.DB, key: tokenEncKey })

  const pending = await collectPendingSync(env.DB, modules)
  for (const task of pending) {
    await runSync(env.DB, ctx, {
      taskId: task.taskId,
      runId: task.runId,
      budget: new Budget(config.SUBREQUEST_BUDGET),
      work: task.work,
      cursor: task.cursor,
    })
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    let config: Config
    let sessionSecret: string
    let tokenEncKey: CryptoKey
    try {
      config = loadConfig(env)
      // 会话密钥与账号 Token 加密密钥在启动期取（meta 缺则生成并落库）：缺口令/校验不过
      // 一律 ConfigError → 503，绝不"没配就放行"。
      sessionSecret = await getSessionSecret(env.DB)
      tokenEncKey = await getEncKey(env.DB, config.TOKEN_PASSPHRASE)
    } catch (err) {
      // 只有 ConfigError 才转 503；其它异常照常抛出（由 runtime 处理），
      // 且不把 err 放进响应或日志，避免值经错误链外泄。
      if (err instanceof ConfigError) return configErrorResponse()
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
    app.onError(errorRedaction())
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
    app.use(setupNamespaceGate({ db: env.DB }))
    app.route('/', setupRoute({ db: env.DB }))

    // 全站样式（spec §7.5：严格 CSP `style-src 'self'`，样式必须是外部样式表）：
    // **公开路由，必须挂在鉴权中间件之前**——否则未登录的 /login 与首次运行的 /setup
    // 拿不到样式，页面会退化成裸 HTML。
    app.get('/assets/app.css', (c) =>
      c.body(APP_CSS, 200, {
        'content-type': 'text/css; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      }),
    )

    // 受保护路由：无有效会话 → 302 /login。登录路由（/login）是公开的，不在列表里，
    // 否则未登录 POST /login 会被拦成 302 → 重定向死循环。
    //
    // 新增受保护前缀加进 `PROTECTED_PREFIXES`；必须注册在任何 `app.route()` 之前。
    // 每个前缀挂两个形状：`/zones` 本身 + `/zones/*` 全部子路径（TrieRouter 的 `*`
    // 只匹配子路径，不含前缀本身）。
    const authMw = authMiddleware({ db: env.DB, sessionSecret })
    const PROTECTED_PREFIXES = ['/dashboard', '/accounts', '/zones', '/worker-domains', '/logout']
    for (const prefix of PROTECTED_PREFIXES) {
      app.use(prefix, authMw)
      app.use(`${prefix}/*`, authMw)
    }

    // 管理员凭据从 meta 取（/setup 写入）：首次运行已完成才挂登录路由（isSetupComplete
    // 保证 GET /login 未完成时跳 /setup）。凭据缺失（未完成）时登录路由仍挂载，但
    // isSetupComplete 会把 GET 导向 /setup，POST 走 verifyPassword(空 hash) → 401。
    const adminUsername = (await getMeta(env.DB, META_KEYS.adminUsername)) ?? ''
    const adminPasswordHash = (await getMeta(env.DB, META_KEYS.adminPasswordHash)) ?? ''
    app.route(
      '/',
      loginRoute({
        kv: env.RATE_LIMIT,
        db: env.DB,
        adminUsername,
        adminPasswordHash,
        sessionSecret,
        isSetupComplete: () => isSetupComplete(env.DB),
      }),
    )
    // 登出（spec §7.3 精确吊销）：吊销当前会话的 jti 并清 Cookie。
    app.route('/', logoutRoute({ db: env.DB }))

    // 账号管理（spec §7.2）：添加/删除 Cloudflare 账号，Token 只以密文落库。
    app.route('/accounts', accountsRoutes({ db: env.DB, tokenEncKey }))

    // Zone 模块（spec §8）：路由依赖经参数注入（窄注入，模块不读 env）。
    // 同步任务的 db/key 是运行时资源，经 setZoneSyncRuntime 注入（SyncTaskDef 无参）。
    setZoneSyncRuntime({ db: env.DB, key: tokenEncKey })
    // Workers 自定义域同步任务的运行时（db/key）同样在这里注入（SyncTaskDef 无参）。
    setWorkerDomainSyncRuntime({ db: env.DB, key: tokenEncKey })
    app.route(
      '/zones',
      zoneRoutes({
        db: env.DB,
        tokenEncKey,
        subrequestBudget: config.SUBREQUEST_BUDGET,
      }),
    )
    app.route(
      '/worker-domains',
      workerDomainRoutes({
        db: env.DB,
        tokenEncKey,
        subrequestBudget: config.SUBREQUEST_BUDGET,
      }),
    )

    // 登录后的落地页（spec §1/§2）。登录成功 302 到 `/`，故这里必须把 `/` 收口到
    // 仪表盘——否则用户登录后撞 404，跨账号视图（产品全部意义）反而不可达。
    app.get('/', (c) => c.redirect('/dashboard'))

    // 跨账号仪表盘（spec §1/§2）：登录后的落地页，**两个模块的数据同在一页**。
    // 数据只读 D1（页面永不实时打 CF，spec §10）；行映射与 `/zones`、
    // `/worker-domains` 共用 `views/dashboard-view` 的装配函数，避免三处走偏。
    app.get('/dashboard', async (c) => {
      const [accounts, zones, domains] = await Promise.all([
        query<AccountRow>(env.DB, 'SELECT id, name, cf_account_id, scopes, scopes_probed_at FROM accounts'),
        query<ZoneRow>(env.DB, 'SELECT account_id, zone_id, name, status, assigned_ns FROM zones'),
        query<WorkerDomainRow>(
          env.DB,
          'SELECT account_id, domain, worker_name, zone, status FROM worker_domains',
        ),
      ])
      // 全页共用一个二次确认 token（与两个模块页面同一约定）。
      //
      // **期望值侧的 Cookie 必须在这里下发**：账号表单渲染在本页（`/dashboard`、`/`），
      // 而两个模块路由只在各自前缀（`/zones`、`/worker-domains`）下发同名 Cookie——
      // 没有这一条，`POST /accounts` 的 `readConfirmCookie` 恒为 undefined，双提交必拒。
      //
      // 本页 Cookie 用 `path: '/'`；模块页用更长的 path。同名 Cookie 在请求头里按
      // path 长度降序排列（RFC 6265 §5.4），故 `readConfirmCookie` 取到的总是当前页
      // 那一个，多标签页也不会串。
      const confirmToken = newConfirmToken()
      setCookie(c, CONFIRM_COOKIE_NAME, confirmToken, {
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
        path: '/',
        maxAge: CONFIRM_COOKIE_MAX_AGE_SECONDS,
      })
      return c.html(renderDashboardFromRows({ accounts, zones, domains }, confirmToken))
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
  // 生产唯一的派发路径：扫 sync_runs 里 status='partial' 的任务，逐个从游标续跑。
  // 工作项由注册表模块提供（Task 12/13 的 syncZones / syncWorkerDomains）。
  // 测试通过在注册表里注入夹具模块驱动本路径（无测试专用分支）。
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await runScheduled(env, ctx)
  },
}
