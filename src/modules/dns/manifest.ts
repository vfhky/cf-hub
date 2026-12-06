/** DNS模块的路由、导航、审计及同步身份只在清单声明。 */
import { CF_SCOPES } from '../../integrations/cf/scopes'
import type { ModuleManifest, RouteDef } from '../types'
import { zoneManifest } from '../zone/manifest'

export const DNS_SYNC_TASK_ID = 'syncDnsRecords'
export const DNS_SYNC_FAILED_EVENT = 'dns_record.sync_failed'
export const DNS_SYNC_MISSING_SCOPE_EVENT = 'dns_record.sync_missing_scope'
export const DNS_ROUTES = {
  list: { method: 'GET', path: '/' },
  new: { method: 'GET', path: '/new' },
  count: { method: 'GET', path: '/count' },
  detail: { method: 'GET', path: '/:id' },
  edit: { method: 'GET', path: '/:id/edit' },
  deleteConfirm: { method: 'GET', path: '/:id/delete-confirm' },
  create: { method: 'POST', path: '/' },
  update: { method: 'POST', path: '/:id/update' },
  delete: { method: 'POST', path: '/:id/delete' },
  sync: { method: 'POST', path: '/sync' },
} as const satisfies Record<string, RouteDef>
export const dnsManifest: ModuleManifest = {
  id: 'dns-records', prefix: '/dns-records',
  requiresScopes: [...CF_SCOPES.zone.read, ...CF_SCOPES.dns.read, ...CF_SCOPES.dns.write],
  syncHistory: { taskId: DNS_SYNC_TASK_ID, scope: 'zone' },
  navigationGroup: zoneManifest.id,
  routes: Object.values(DNS_ROUTES),
  auditEvents: ['dns_record.create', 'dns_record.update', 'dns_record.delete', DNS_SYNC_FAILED_EVENT, DNS_SYNC_MISSING_SCOPE_EVENT],
}
