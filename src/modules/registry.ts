/** 编译期唯一模块注册表；入口路由与Cron都由同一definition装配。 */
import type { ModuleDefinition, ModuleManifest } from './types'
import { zoneManifest } from './zone/manifest'
import { zoneRoutes } from './zone/routes'
import { createZoneSync } from './zone/sync'
import { workersDomainManifest } from './workers-domain/manifest'
import { workerDomainRoutes } from './workers-domain/routes'
import { createWorkerDomainSync } from './workers-domain/sync'
import { dnsManifest } from './dns/manifest'
import { dnsRoutes } from './dns/routes'
import { createDnsSync } from './dns/sync'

export const MODULE_REGISTRY: readonly ModuleDefinition[] = [
  { manifest: zoneManifest, createRoutes: zoneRoutes, createSync: createZoneSync },
  { manifest: workersDomainManifest, createRoutes: workerDomainRoutes, createSync: createWorkerDomainSync },
  { manifest: dnsManifest, createRoutes: dnsRoutes, createSync: createDnsSync },
]

export class UnknownModuleError extends Error {
  constructor(id: string) { super(`未知模块: ${id}`); this.name = 'UnknownModuleError' }
}
export function findModule(modules: readonly ModuleDefinition[], id: string): ModuleDefinition | undefined {
  return modules.find(module => module.manifest.id === id)
}
export function getModule(id: string): ModuleManifest {
  const definition = findModule(MODULE_REGISTRY, id)
  if (!definition) throw new UnknownModuleError(id)
  return definition.manifest
}
