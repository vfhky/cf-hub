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

/** 本 Worker 的绑定。secret 名刻意不出现在这里（见 config.ts 的说明）。 */
export interface Env extends ConfigEnv {
  DB: D1Database
  RATE_LIMIT: KVNamespace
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

  // Cron（spec §10.1）留给 Task 10：定时保鲜缓存 + 失效。
  async scheduled(): Promise<void> {},
}