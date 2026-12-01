/**
 * Worker 入口（spec §7.1、§10）。
 *
 * fail-closed：每个请求先 `loadConfig(env)`，缺任一必需 secret 即返回 503
 * 纯文本"配置错误"，**不挂载任何路由、不打任何 CF API、不读 D1**。
 * 错误只以 ConfigError 的形式在本模块内被吞掉：消息不进响应、不进日志、
 * 不进错误链（防 A1 泄露）。
 *
 * 路由（§5）在 Task 5 起挂在这里；Cron（§10.1）在 Task 10 实现。
 */

import { Hono } from 'hono'
import { ConfigError, loadConfig, type Config, type ConfigEnv } from './config'
import { loginRoute } from './auth/login'
import { authMiddleware } from './auth/middleware'
import { Budget } from './services/budget'
import { runSync, type SyncWork } from './sync/runner'
import { query } from './db/client'
import { registry } from './modules/registry'

/** 本 Worker 的绑定。secret 名刻意不出现在这里（见 config.ts 的说明）。 */
export interface Env extends ConfigEnv {
  DB: D1Database
  RATE_LIMIT: KVNamespace
  /**
   * 测试接缝：注入受控的同步工作项与预算，让 Cron 续跑测试不必真打 CF。
   * 生产不设置（`scheduled` 走真实模块同步任务，Task 12/13 接入）。
   */
  __cfHubSyncOverride?: {
    taskId: string
    /** 本轮 run id（审计行主键）；缺省用 taskId。 */
    runId?: string
    budget: number
    work: SyncWork[]
  }
}

/**
 * 从 env 读测试注入的同步覆盖；生产返回 undefined。
 *
 * 刻意用显式的 env 字段而非模块级可变全局：workerd 里模块级状态跨请求共享，
 * 会让并发测试用例互相串扰；env 每请求/每次调用传入，天然隔离。
 */
function syncOverride(env: Env): Env['__cfHubSyncOverride'] {
  return env.__cfHubSyncOverride
}

/** 请求上下文上挂载的、已校验过的配置（路由从这里取，不再碰原始 env）。 */
export type Variables = { config: Config }

/** 启动校验失败时的响应体。刻意固定：不含 secret 名、不含堆栈、不含原因。 */
const CONFIG_ERROR_BODY = '配置错误'

/** fail-closed 响应：503 + 纯文本，绝不回显任何配置值。 */
function configErrorResponse(): Response {
  return new Response(CONFIG_ERROR_BODY, {
    status: 503,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    let config: Config
    try {
      config = loadConfig(env)
    } catch (err) {
      // 只有 ConfigError 才转 503；其它异常照常抛出（由 runtime 处理），
      // 且不把 err 放进响应或日志，避免值经错误链外泄。
      if (err instanceof ConfigError) return configErrorResponse()
      throw err
    }

    const app = new Hono<{ Bindings: Env; Variables: Variables }>()
    app.use(async (c, next) => {
      c.set('config', config)
      await next()
    })

    // 登录路由（公开）：用户名+密码、限流、签发会话。secret 从已校验配置传入。
    app.route(
      '/',
      loginRoute({
        kv: env.RATE_LIMIT,
        db: env.DB,
        adminUsername: config.ADMIN_USERNAME,
        adminPasswordHash: config.ADMIN_PASSWORD_HASH,
        sessionSecret: config.SESSION_SECRET,
      }),
    )

    // 受保护路由：无有效会话跳 /login。登录路由（/login）是公开的，必须豁免，
    // 否则未登录 POST /login 会被拦成 302 → 重定向死循环。
    // 业务路由在 Task 12/13 起挂在这之后。
    app.use('/dashboard', authMiddleware({ db: env.DB, sessionSecret: config.SESSION_SECRET }))
    app.get('/dashboard', (c) => c.html('<!doctype html><title>dashboard</title><h1>dashboard</h1>'))

    return app.fetch(request, env, ctx)
  },

  // Cron（spec §10.1）：定时起跑，读同一份游标续跑。
  //
  // fail-closed：与 fetch 同规矩——先 loadConfig，缺任一必需 secret 即直接返回，
  // 不读 D1、不跑同步、不打 CF。Cron 没有响应可回，故静默返回（绝不"没配就放行"）。
  //
  // 生产路径：扫 sync_runs 里 status='partial' 的任务，逐个从游标续跑
  // （Task 12/13 的 syncZones / syncWorkerDomains 接入真实工作项）。
  // 测试路径：env.__cfHubSyncOverride 注入受控 work 与预算，验证续跑语义。
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    let config: Config
    try {
      config = loadConfig(env)
    } catch (err) {
      // 只有 ConfigError 才吞（转静默返回）；其它异常照常抛出，且不回显任何值。
      if (err instanceof ConfigError) return
      throw err
    }

    const override = syncOverride(env)
    if (override !== undefined) {
      // 测试接缝：用注入的 work 续跑。游标从库里 partial 行读。
      const rows = await query<{ cursor: string | null }>(
        env.DB,
        'SELECT cursor FROM sync_runs WHERE id = ?',
        override.taskId,
      )
      const raw = rows[0]?.cursor ?? '0'
      const cursor = Number.parseInt(raw, 10)
      await runSync(env.DB, ctx, {
        taskId: override.taskId,
        runId: override.runId ?? override.taskId,
        budget: new Budget(override.budget),
        work: override.work,
        cursor: Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0,
      })
      return
    }

    // 生产路径：扫 partial 任务续跑。工作项由注册表里的模块 sync 提供
    // （Task 12/13 的 syncZones / syncWorkerDomains 登记后按 taskId 分派）。
    // 当前注册表为空 → 没有可续跑的任务，空跑（不报错、不建行）。
    const partials = await query<{ id: string; task: string; cursor: string | null }>(
      env.DB,
      "SELECT id, task, cursor FROM sync_runs WHERE status = 'partial'",
    )
    for (const row of partials) {
      const raw = row.cursor ?? '0'
      const cursor = Number.parseInt(raw, 10)
      const startCursor = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0
      // 按 task 找模块；未注册的 task（历史遗留/手工插入）跳过，不阻塞其它任务。
      const module = registry.find((m) => m.sync?.taskId === row.task)
      if (module?.sync === undefined) continue
      const sync = module.sync
      if (sync.work !== undefined) {
        // 逐项模式：runner 负责预算扣减、耗尽标 partial、游标续跑。
        await runSync(env.DB, ctx, {
          taskId: row.task,
          runId: row.id,
          budget: new Budget(config.SUBREQUEST_BUDGET),
          work: await sync.work(startCursor),
          cursor: startCursor,
        })
      } else if (sync.run !== undefined) {
        // 整段模式：无逐项游标，直接跑（预算由执行体自行约束）。
        await sync.run()
      }
    }
  },
}