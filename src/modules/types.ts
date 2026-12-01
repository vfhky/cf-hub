/**
 * 模块契约（spec §8；plan Task 8）。
 *
 * 新增一类资源 = 新增一个模块目录（`src/modules/<id>/manifest.ts`），在
 * `registry.ts` 里编译期登记。C5：Workers 无法动态加载代码，所以没有运行时
 * 插件系统——本文件只有类型，没有注册函数。
 *
 * `requiresScopes` 是**声明**不是探测（spec §8）：`GET /user/tokens/verify` 不返回
 * scopes，读它还要用户级 `API Tokens Read`，账号级凭据拿不到。运行时按账号实际
 * 调用结果推断（403/9109 → `missing_scope`），首次成功调用清除标记。
 *
 * 约定：manifest 必须是**纯数据**（可 JSON 序列化）。路由实现、D1 句柄、Token
 * 一律不进 manifest，由 `index.ts` 在挂载时注入依赖。
 */

import type { Handler } from 'hono'
import type { Env as WorkerEnv, Variables } from '../index'

/**
 * 本 Worker 的 Hono 环境泛型。
 *
 * `index.ts` 里是 `new Hono<{ Bindings: Env; Variables: Variables }>()`，这里保持
 * 同一形状，故模块 handler 与 `app.route()` 挂载时类型相容。
 */
export type ModuleHonoEnv = { Bindings: WorkerEnv; Variables: Variables }

/**
 * Hono 路由处理函数。
 *
 * 直接复用 Hono 的 `Handler`，环境泛型与 `index.ts` 的 Hono 实例一致，故
 * `c.get('config')` 是已校验过的 `Config`、`c.env` 是本 Worker 的绑定。路径/输入
 * 泛型放开为 `any`：模块只声明 `method`/`path` 字符串，具体路径类型由挂载时的
 * Hono 实例推导。
 */
export type RouteHandler = Handler<ModuleHonoEnv, any, any>

/**
 * 一条路由声明。
 *
 * 只声明方法与路径，handler 由模块自己带（纯函数，依赖经参数注入）。`path` 是
 * 相对模块挂载点的路径（如 `/zones/:id/delete`）。
 */
export interface RouteDef {
  /** HTTP 方法（大写）。 */
  method: 'GET' | 'POST'
  /** 相对模块挂载点的路径。 */
  path: string
  /** 处理函数。写操作内部必须走 `MutationService`（spec §9）。 */
  handler: RouteHandler
}

/**
 * 同步任务声明（spec §10、§10.1）。
 *
 * 由 `sync/runner.ts` 在 `ctx.waitUntil()` 或 Cron 里调用，受 subrequest 预算
 * 约束；耗尽则标 `partial` 并留游标，下轮续跑。
 *
 * **唯一契约是 `work()`**：返回**完整**工作项列表，runner 按游标从 `work[cursor]`
 * 起逐项执行、逐项扣减预算、耗尽标 partial 留游标——续跑与预算控制由 runner 统一
 * 负责。**不要**在 `work` 里自行按游标切片：runner 已经按游标定位，切片会双重跳过。
 *
 * 刻意**没有** `run?`（整段执行体）这个选项：原先它存在时，`collectPendingSync`
 * 只认 `work`，声明了 `run` 的模块会被**静默跳过**（任务永远不跑、也不报错）。
 * 与其留一个静默陷阱，不如让类型只允许 `work`——想同步就实现 `work()`。
 */
export interface SyncTaskDef {
  /** 任务标识，对应 `sync_runs.task` 与游标键。 */
  taskId: string
  /**
   * 返回**完整**工作项列表（不是从游标切片后的子列表）。
   * runner 从 `work[cursor]` 开始迭代；`cursor` 是已处理项数。
   */
  work: () => Promise<SyncWorkItem[]>
}

/** 同步工作项：`key` 用于诊断/可读性，`run` 内部自行扣减预算。 */
export interface SyncWorkItem {
  key: string
  /**
   * 执行体。runner 会把本轮 `Budget` 传进来（C1：预算是显式受控资源，工作项必须
   * 自己 `consume(n)`，否则 SUBREQUEST_BUDGET 形同虚设）。无参实现仍兼容——不需要
   * 打 CF 的工作项可以忽略这个参数。
   */
  run: (budget: import('../services/budget').Budget) => Promise<void>
}

/**
 * 模块清单（spec §8）。
 *
 * 纯声明：模块声明自己需要什么权限、有哪些路由与同步任务、会写哪些审计事件。
 * 二次确认与审计因此结构上无法被单个模块绕过（spec §9）。
 */
export interface ModuleManifest {
  /** 模块标识：`"zone" | "workers-domain" | "tokenvault"`。 */
  id: string
  /** 该模块需要的 CF 权限（声明用，非探测用）。 */
  requiresScopes: string[]
  /** 路由清单。 */
  routes: RouteDef[]
  /** 同步任务（可选）。 */
  sync?: SyncTaskDef
  /** 该模块会写入的审计事件名。 */
  auditEvents: string[]
}

/**
 * 挂载模块时注入的依赖（模块不读 env，依赖由 `index.ts` 传入）。
 *
 * **窄注入**，与 `LoginRouteOptions`（`src/auth/login.ts`）同一风格：只给模块用
 * 得到的东西，绝不整个 `Config` 递进去。`TOKEN_ENC_KEY`、`ADMIN_PASSWORD_HASH`
 * 是认证/加密专属，模块没有任何用途——按最小权限给，模块也就拿不到、泄不出去。
 *
 * 同步路径要用的 `kv` / `budget` 不在本接口里：Task 10 的 `runSync` 自己接
 * `(ctx, taskId, cursor)` 与预算，模块只声明 `SyncTaskDef`，不持有运行时资源。
 */
export interface ModuleDeps {
  /**
   * D1 绑定。
   *
   * **约定（A3 的边界，Task 12/13 评审须逐条核对）**：模块**只能经
   * `runMutation`（`src/services/mutation.ts`）写 D1**，不得自行
   * `db.prepare(...).run()` / `db.batch(...)`。这里给出的是裸 `D1Database`，
   * 类型上拦不住绕过——A3 的"结构上无法绕过"目前是**约定 + 评审**，
   * 不是编译期保证。新增模块时若发现直接写 D1 的代码，即视为违反 A3。
   */
  db: D1Database
}
