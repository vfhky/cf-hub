/** 核心保护与可见导航共用路由元数据；模块分类不影响挂载及鉴权。 */
import { MODULE_REGISTRY } from '../modules/registry'
import type { ModuleManifest } from '../modules/types'

export interface NavigationItem extends NonNullable<ModuleManifest['navigation']> { id: string; prefix: string }
interface CoreRoute { id: string; prefix: string; protected: boolean; navigation?: Omit<NavigationItem, 'id' | 'prefix'> }
export const CORE_ROUTES: readonly CoreRoute[] = [
  { id: 'overview', prefix: '/dashboard', protected: true, navigation: { label: '总览', icon: 'grid', order: 10 } },
  { id: 'accounts', prefix: '/accounts', protected: true, navigation: { label: '账号管理', icon: 'users', order: 20 } },
  { id: 'sync-runs', prefix: '/sync-runs', protected: true },
  { id: 'audit', prefix: '/audit', protected: true, navigation: { label: '审计日志', icon: 'list', order: 70 } },
  { id: 'logout', prefix: '/logout', protected: true },
]
export const CORE_NAVIGATION: readonly NavigationItem[] = CORE_ROUTES.flatMap(route => route.navigation === undefined ? []
  : [{ id: route.id, prefix: route.prefix, ...route.navigation }])
export function buildNavigation(manifests: readonly ModuleManifest[] = MODULE_REGISTRY.map(module => module.manifest)): NavigationItem[] {
  return [...CORE_NAVIGATION, ...manifests.flatMap(manifest => manifest.navigation === undefined || manifest.navigationGroup !== undefined ? []
    : [{ id: manifest.id, prefix: manifest.prefix, ...manifest.navigation }])].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}
export function buildNavigationGroups(manifests: readonly ModuleManifest[] = MODULE_REGISTRY.map(module => module.manifest)): Readonly<Record<string, string>> {
  const groups: Record<string, string> = {}
  for (const manifest of manifests) {
    if (manifest.navigationGroup === undefined) continue
    const parent = manifests.find(item => item.id === manifest.navigationGroup)
    if (parent?.navigation === undefined || parent.navigationGroup !== undefined) throw new Error('模块导航分类无效')
    groups[manifest.prefix] = parent.prefix
  }
  return Object.freeze(groups)
}
