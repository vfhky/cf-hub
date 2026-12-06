/** 仅供历史算法测试显式启用工厂；生产注册表不提供资源同步能力。 */
import { MODULE_REGISTRY } from '../../src/modules/registry'
import type { ModuleDefinition, ModuleRouteDeps } from '../../src/modules/types'
import { createZoneSync } from '../../src/modules/zone/sync'
import { createWorkerDomainSync } from '../../src/modules/workers-domain/sync'
import { createDnsSync } from '../../src/modules/dns/sync'
import { createModuleRouteDeps } from '../../src/services/module-deps'
import { withD1Budget } from '../../src/services/d1-budget'
import { Budget } from '../../src/services/budget'
import { DEFAULT_SUBREQUEST_BUDGET, DEFAULT_D1_QUERY_BUDGET } from '../../src/config'

type SyncDefinition = ModuleDefinition & { createSync: NonNullable<ModuleDefinition['createSync']> }
const factories: Record<string, SyncDefinition['createSync']> = {
  zone: createZoneSync, 'workers-domain': createWorkerDomainSync, 'dns-records': createDnsSync,
}
export const LEGACY_SYNC_MODULES: readonly SyncDefinition[] = MODULE_REGISTRY.map(definition => {
  const sync = definition.manifest.syncHistory, createSync = factories[definition.manifest.id]
  if (sync === undefined || createSync === undefined) throw new Error('历史同步夹具缺元信息或工厂')
  return { ...definition, manifest: { ...definition.manifest, sync }, createSync }
})
export function legacySyncDefinition(id: string): SyncDefinition {
  const definition = LEGACY_SYNC_MODULES.find(module => module.manifest.id === id)
  if (!definition) throw new Error('历史同步夹具不存在')
  return definition
}
export function legacySyncDeps(db: D1Database, key: CryptoKey, id: string,
  cfLimit = DEFAULT_SUBREQUEST_BUDGET, d1Limit = DEFAULT_D1_QUERY_BUDGET): ModuleRouteDeps & { scheduleSync: NonNullable<ModuleRouteDeps['scheduleSync']> } {
  const d1Budget = new Budget(d1Limit)
  const deps = createModuleRouteDeps(withD1Budget(db, d1Budget), key, new Budget(cfLimit), d1Budget, legacySyncDefinition(id))
  if (deps.scheduleSync === undefined) throw new Error('历史同步夹具未取得调度能力')
  return { ...deps, scheduleSync: deps.scheduleSync }
}
