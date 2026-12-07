/** 纯模块元信息；方法/路径与运行时资源分离。 */
import { CF_SCOPES } from '../../integrations/cf/scopes'
import type { ModuleManifest, RouteDef } from '../types'

export const WORKER_DOMAIN_SYNC_TASK_ID = 'syncWorkerDomains'
export const WORKER_DOMAIN_SYNC_MISSING_SCOPE_EVENT = 'worker_domain.sync_missing_scope'
export const WORKER_DOMAIN_SYNC_FAILED_EVENT = 'worker_domain.sync_failed'
export const WORKER_DOMAIN_AUDIT_EVENTS = ['worker_domain.create', 'worker_domain.delete', WORKER_DOMAIN_SYNC_MISSING_SCOPE_EVENT, WORKER_DOMAIN_SYNC_FAILED_EVENT] as const
export const WORKER_DOMAIN_ROUTES = {
  list: { method: 'GET', path: '/' },
  new: { method: 'GET', path: '/new' },
  create: { method: 'POST', path: '/' },
  delete: { method: 'POST', path: '/:id/delete' },
  sync: { method: 'POST', path: '/sync' },
} as const satisfies Record<string, RouteDef>

export const workersDomainManifest: ModuleManifest = {
  id: 'workers-domain', prefix: '/worker-domains',
  requiresScopes: [...CF_SCOPES.workersDomain.read, ...CF_SCOPES.workersDomain.write],
  syncHistory: { taskId: WORKER_DOMAIN_SYNC_TASK_ID, scope: 'account' },
  navigation: { label: 'Workers 自定义域', icon: 'workflow', order: 50, accountRequired: true },
  routes: Object.values(WORKER_DOMAIN_ROUTES), auditEvents: WORKER_DOMAIN_AUDIT_EVENTS,
}
