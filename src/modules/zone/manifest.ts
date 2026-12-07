/** 纯模块元信息；路由方法和路径在此唯一声明，执行资源不进入清单。 */
import { CF_SCOPES } from '../../integrations/cf/scopes'
import type { ModuleManifest, RouteDef } from '../types'

export const ZONE_SYNC_TASK_ID = 'syncZones'
export const ZONE_SYNC_MISSING_SCOPE_EVENT = 'zone.sync_missing_scope'
export const ZONE_SYNC_FAILED_EVENT = 'zone.sync_failed'
export const ZONE_AUDIT_EVENTS = ['zone.create', 'zone.pause', 'zone.resume', 'zone.delete', ZONE_SYNC_MISSING_SCOPE_EVENT, ZONE_SYNC_FAILED_EVENT] as const
export const ZONE_ROUTES = {
  list: { method: 'GET', path: '/' },
  new: { method: 'GET', path: '/new' },
  detail: { method: 'GET', path: '/:id' },
  create: { method: 'POST', path: '/' },
  pause: { method: 'POST', path: '/:id/pause' },
  resume: { method: 'POST', path: '/:id/resume' },
  deleteConfirm: { method: 'GET', path: '/:id/delete-confirm' },
  delete: { method: 'POST', path: '/:id/delete' },
  sync: { method: 'POST', path: '/sync' },
} as const satisfies Record<string, RouteDef>

export const zoneManifest: ModuleManifest = {
  id: 'zone', prefix: '/zones',
  requiresScopes: [...CF_SCOPES.zone.read, ...CF_SCOPES.zone.write],
  syncHistory: { taskId: ZONE_SYNC_TASK_ID, scope: 'account' },
  navigation: { label: '域名管理', icon: 'globe', order: 30, accountRequired: true },
  routes: Object.values(ZONE_ROUTES), auditEvents: ZONE_AUDIT_EVENTS,
}
