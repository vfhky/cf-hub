/** 核心分类与模块manifest合成唯一导航；路由保护复用核心前缀，不另维护模块列表。 */
import { MODULE_REGISTRY } from '../modules/registry'
import type { ModuleManifest } from '../modules/types'

export interface NavigationItem { id: string; prefix: string; label: string; icon: string; order: number }
export const CORE_NAVIGATION: readonly NavigationItem[] = [
  { id: 'overview', prefix: '/dashboard', label: '总览', icon: 'grid', order: 10 },
  { id: 'accounts', prefix: '/accounts', label: '账号管理', icon: 'users', order: 20 },
  { id: 'sync-runs', prefix: '/sync-runs', label: '同步任务', icon: 'refresh', order: 60 },
  { id: 'audit', prefix: '/audit', label: '审计日志', icon: 'list', order: 70 },
]
export function buildNavigation(manifests: readonly ModuleManifest[] = MODULE_REGISTRY.map(module => module.manifest)): NavigationItem[] {
  return [...CORE_NAVIGATION, ...manifests.flatMap(manifest => manifest.navigation === undefined ? []
    : [{ id: manifest.id, prefix: manifest.prefix, ...manifest.navigation }])].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}
