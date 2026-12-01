/**
 * Workers 自定义域模块清单（spec §8、§11、C2；plan Task 13）。
 *
 * 纯声明：所需 CF 权限、路由清单、同步任务、会写的审计事件。路由实现与同步实现
 * 在同目录的 `routes.ts` / `sync.ts`，由 `index.ts` 在挂载时注入依赖（`ModuleDeps`）。
 *
 * `requiresScopes` 是**声明不是探测**（spec §8）：`GET /user/tokens/verify` 不返回
 * scopes，账号级凭据也拿不到 `API Tokens Read`。运行时按账号实际调用结果推断
 * （403/9109 → `missing_scope` 记账到 `accounts`，见 `./shared.ts`）。
 *
 * 建/删自定义域要 `Workers Scripts:Write`；这里只声明该项。
 */

import type { ModuleManifest, RouteDef } from '../types'
import { syncWorkerDomains, WORKER_DOMAIN_SYNC_TASK_ID } from './sync'

/** 本模块会写入的审计事件名（spec §7.6）。 */
export const WORKER_DOMAIN_AUDIT_EVENTS = [
  'worker_domain.create',
  'worker_domain.delete',
  'worker_domain.sync_missing_scope',
] as const

/**
 * 路由声明表（spec §8）。
 *
 * 只声明方法与相对挂载点 `/worker-domains` 的路径。handler 由 `routes.ts` 的
 * `workerDomainRoutes` 构造、`index.ts` 挂载（依赖经参数注入，不进 manifest）。
 * 为满足"manifest 是纯数据可 JSON 序列化"（registry.test.ts 的不变量），handler
 * 置为 `undefined`——`JSON.stringify` 会丢掉 `undefined` 字段，故序列化前后相等。
 */
const ROUTE_PATHS: { method: 'GET' | 'POST'; path: string }[] = [
  { method: 'GET', path: '/' },
  { method: 'POST', path: '/' },
  { method: 'POST', path: '/:id/delete' },
  { method: 'POST', path: '/sync' },
]

/** Workers 自定义域模块清单（注册进 `registry.ts`，顺序即 dashboard 展示顺序）。 */
export const workersDomainManifest: ModuleManifest = {
  id: 'workers-domain',
  requiresScopes: ['Workers Scripts:Write'],
  routes: ROUTE_PATHS.map((r) => ({ ...r, handler: undefined as unknown as RouteDef['handler'] })),
  sync: syncWorkerDomains,
  auditEvents: [...WORKER_DOMAIN_AUDIT_EVENTS],
}

/** 同步任务标识（对应 `sync_runs.task`）。 */
export { WORKER_DOMAIN_SYNC_TASK_ID }