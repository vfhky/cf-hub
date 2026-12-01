/**
 * Zone 模块清单（spec §8、§11；plan Task 12）。
 *
 * 纯声明：所需 CF 权限、路由清单、同步任务、会写的审计事件。路由实现与同步实现
 * 在同目录的 `routes.ts` / `sync.ts`，由 `index.ts` 在挂载时注入依赖（`ModuleDeps`）。
 *
 * `requiresScopes` 是**声明不是探测**（spec §8）：`GET /user/tokens/verify` 不返回
 * scopes，账号级凭据也拿不到 `API Tokens Read`。运行时按账号实际调用结果推断
 * （403/9109 → `missing_scope` 记账到 `accounts`，见 `./shared.ts`）。
 *
 * 读 Zone 列表要 `Zone:Read`，建/暂停/删要 `Zone:Write`；这里只声明并集
 * `Zone:Write`（不含 Read 的 Token 建不了 Zone，故 Write 是必需项）。
 */

import type { ModuleManifest, RouteDef } from '../types'
import { syncZones, ZONE_SYNC_TASK_ID } from './sync'

/** 本模块会写入的审计事件名（spec §7.6）。 */
export const ZONE_AUDIT_EVENTS = [
  'zone.create',
  'zone.pause',
  'zone.delete',
  'zone.sync_missing_scope',
] as const

/**
 * 路由声明表（spec §8）。
 *
 * 只声明方法与相对挂载点 `/zones` 的路径。handler 由 `routes.ts` 的 `zoneRoutes`
 * 构造、`index.ts` 挂载（依赖经参数注入，不进 manifest）。为满足"manifest 是纯数据
 * 可 JSON 序列化"（registry.test.ts 的不变量），handler 置为 `undefined`——
 * `JSON.stringify` 会丢掉 `undefined` 字段，故序列化前后相等。`index.ts` 用的是
 * `zoneRoutes()` 的真实 handler，本表只让"有哪些路由"在编译期可见、可 review。
 */
const ROUTE_PATHS: { method: 'GET' | 'POST'; path: string }[] = [
  { method: 'GET', path: '/' },
  { method: 'POST', path: '/' },
  { method: 'POST', path: '/:id/pause' },
  { method: 'POST', path: '/:id/delete' },
  { method: 'POST', path: '/sync' },
]

/** Zone 模块清单（注册进 `registry.ts`，顺序即 dashboard 展示顺序）。 */
export const zoneManifest: ModuleManifest = {
  id: 'zone',
  requiresScopes: ['Zone:Write'],
  routes: ROUTE_PATHS.map((r) => ({ ...r, handler: undefined as unknown as RouteDef['handler'] })),
  sync: syncZones,
  auditEvents: [...ZONE_AUDIT_EVENTS],
}

/** 同步任务标识（对应 `sync_runs.task`）。 */
export { ZONE_SYNC_TASK_ID }