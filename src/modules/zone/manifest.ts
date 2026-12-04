/** 纯模块元信息；路由方法和路径在此唯一声明，执行资源不进入清单。 */
import { CF_SCOPES } from '../../integrations/cf/scopes'
import type { ModuleManifest, RouteDef } from '../types'

export const ZONE_SYNC_TASK_ID = 'syncZones'
export const ZONE_AUDIT_EVENTS = ['zone.create', 'zone.pause', 'zone.delete', 'zone.sync_missing_scope'] as const
export const ZONE_ROUTES = {
  list: { method: 'GET', path: '/' },
  create: { method: 'POST', path: '/' },
  pause: { method: 'POST', path: '/:id/pause' },
  delete: { method: 'POST', path: '/:id/delete' },
  sync: { method: 'POST', path: '/sync' },
} as const satisfies Record<string, RouteDef>

export const zoneManifest: ModuleManifest = {
  id: 'zone', prefix: '/zones',
  requiresScopes: [...CF_SCOPES.zone.read, ...CF_SCOPES.zone.write],
  routes: Object.values(ZONE_ROUTES), auditEvents: ZONE_AUDIT_EVENTS,
}
