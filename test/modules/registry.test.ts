/** 纯模块清单与执行定义分离；注册与查询均使用生产实现。 */
import { describe, it, expect } from 'vitest'
import { Hono } from 'hono'
import { MODULE_REGISTRY, getModule, findModule, UnknownModuleError } from '../../src/modules/registry'
import type { ModuleDefinition, ModuleManifest, RouteDef, SyncTaskDef } from '../../src/modules/types'

const fixtureManifest: ModuleManifest = {
  id: '__fixture__',
  prefix: '/fixture',
  requiresScopes: ['Zone:Read'],
  routes: [{ method: 'GET', path: '/' }],
  sync: { taskId: 'fixture-sync', scope: 'account' },
  auditEvents: ['fixture.read'],
}
const fixtureDefinition = {
  manifest: fixtureManifest,
  createRoutes: () => new Hono(),
  createSync: () => ({
    taskId: 'fixture-sync',
    createCursor: async () => ({ version: 1, accounts: [], accountIndex: 0, page: 1 }),
    runPage: async () => ({ status: 'complete', statements: [], seenIds: [], nextPage: null }),
  }),
} satisfies ModuleDefinition

describe('模块契约：ModuleManifest / RouteDef / SyncTaskDef', () => {
  it('模块分类由清单映射而非在DNS页面硬编码', async () => {
    const navigation = await import('../../src/views/navigation')
    expect('buildNavigationGroups' in navigation).toBe(true)
    const build = (navigation as unknown as { buildNavigationGroups: (manifests: readonly ModuleManifest[]) => Readonly<Record<string, string>> }).buildNavigationGroups
    expect(build(MODULE_REGISTRY.map(module => module.manifest))['/dns-records']).toBe('/zones')
    const parent = { ...fixtureManifest, id: 'parent', prefix: '/parent', navigation: { label: '父分类', icon: 'list', order: 30 } }
    const child = { ...fixtureManifest, navigationGroup: 'parent' }
    expect(build([parent, child])).toEqual({ '/fixture': '/parent' })
    expect(navigation.buildNavigation([parent, child]).map(item => item.prefix)).not.toContain('/fixture')
  })
  it('注册表是编译期常量数组，没有运行时注册入口', () => {
    expect(Array.isArray(MODULE_REGISTRY)).toBe(true)
    expect(typeof (MODULE_REGISTRY as unknown as { register?: unknown }).register).toBe('undefined')
  })
  it('注册表内 id 和挂载前缀唯一', () => {
    const ids = MODULE_REGISTRY.map(m => m.manifest.id)
    const prefixes = MODULE_REGISTRY.map(m => m.manifest.prefix)
    expect(new Set(ids).size).toBe(ids.length)
    expect(new Set(prefixes).size).toBe(prefixes.length)
  })
  it('每个生产定义保留纯清单和路由，不登记同步工厂', () => {
    for (const definition of MODULE_REGISTRY) {
      const m = definition.manifest
      expect(m.id).not.toBe('')
      expect(m.prefix.startsWith('/')).toBe(true)
      expect(Array.isArray(m.requiresScopes)).toBe(true)
      expect(Array.isArray(m.routes)).toBe(true)
      expect(Array.isArray(m.auditEvents)).toBe(true)
      expect(typeof definition.createRoutes).toBe('function')
      expect(typeof definition.createSync).toBe('undefined')
      expect(m.sync).toBeUndefined()
    }
  })
  it('manifest 完整 JSON 往返，不丢弃 handler 或同步函数', () => {
    for (const { manifest } of MODULE_REGISTRY) {
      expect(JSON.parse(JSON.stringify(manifest))).toEqual(manifest)
      expect(typeof manifest.syncHistory).toBe('object')
      expect(manifest.syncHistory?.taskId).not.toBe('')
      expect(['account', 'zone']).toContain(manifest.syncHistory?.scope)
      for (const route of manifest.routes) expect('handler' in route).toBe(false)
    }
  })
  it('RouteDef 仅声明 method + 相对 path', () => {
    const route: RouteDef = { method: 'POST', path: '/:id/delete' }
    expect(route).toEqual({ method: 'POST', path: '/:id/delete' })
  })
  it('SyncTaskDef 暴露账号快照与页执行接口', () => {
    const sync: SyncTaskDef = fixtureDefinition.createSync()
    expect(sync.taskId).toBe('fixture-sync')
    expect(typeof sync.createCursor).toBe('function')
    expect(typeof sync.runPage).toBe('function')
  })
  it('ModuleManifest 包含稳定挂载前缀', () => {
    expect(fixtureManifest.prefix).toBe('/fixture')
    expect(fixtureManifest.id).toBe('__fixture__')
  })
})

describe('编译期注册与查询', () => {
  it('getModule 未知 id 抛 UnknownModuleError，不返回 undefined', () => {
    expect(() => getModule('no-such-module')).toThrow(UnknownModuleError)
  })
  it('注册表包含 zone 模块', () => {
    expect(getModule('zone').id).toBe('zone')
  })
  it('manifest 声明 requiresScopes', () => {
    expect(getModule('zone').requiresScopes).toContain('Zone:Write')
  })
  it('zone 定义保留同步历史身份但不提供生产Cron工厂', () => {
    expect(findModule(MODULE_REGISTRY, 'zone')?.createSync).toBeUndefined()
    expect(getModule('zone').syncHistory?.taskId).toBe('syncZones')
  })
  it('findModule 在可注入注册表中返回对应定义', () => {
    expect(findModule([fixtureDefinition], '__fixture__')).toBe(fixtureDefinition)
  })
  it('getModule 不接受未注册夹具', () => {
    expect(() => getModule('__fixture__')).toThrow(UnknownModuleError)
    expect(MODULE_REGISTRY.map(m => m.manifest.id)).not.toContain('__fixture__')
  })
})
