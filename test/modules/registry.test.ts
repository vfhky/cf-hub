/**
 * 模块契约与编译期注册（spec §8、C5；plan Task 8）。
 *
 * 核心不变量：
 * - C5：Workers 无法动态加载代码，注册表是**编译期常量数组**，没有运行时注册
 *   入口（没有 register()/插件加载）。
 * - `requiresScopes` 是**声明**而非探测（spec §8）：模块声明所需 CF 权限，运行时
 *   按实际调用结果推断，故这里只验"声明齐备"，不验"探测结果"。
 * - `getModule` 未知 id 抛错而非返回 undefined：调用方拿到的一定是有效 manifest，
 *   不做 `!` 断言、不静默跳过（fail-closed 的一贯做法）。
 * - manifest 是纯声明：不含 D1 句柄、Token、路由闭包，可安全 JSON 序列化。
 *
 * 本任务只落契约与注册机制（注册表初始为空）；zone / workers-domain 由 Task 12/13
 * 各自登记。因此 `getModule` 的正向用例在注册表非空时才跑——用 `it.fails` 表达
 * "当前契约下必然抛 UnknownModuleError"，Task 12 落地后该用例自然翻红，提醒同步
 * 更新为 `getModule('zone')`。这样本任务不提前实现后续任务的 manifest。
 */
import { describe, it, expect } from 'vitest'
import { registry, getModule, UnknownModuleError } from '../../src/modules/registry'
import type { ModuleManifest, RouteDef, SyncTaskDef } from '../../src/modules/types'

describe('模块契约：ModuleManifest / RouteDef / SyncTaskDef', () => {
  it('registry 是编译期常量数组（C5：无运行时注册入口）', () => {
    expect(Array.isArray(registry)).toBe(true)
    // 编译期注册：模块来源只有源码，没有运行时 API 可挂。
    expect(typeof (registry as unknown as { register?: unknown }).register).toBe('undefined')
  })

  it('registry 内 id 唯一', () => {
    const ids = registry.map((m) => m.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('每个 manifest 满足契约：id/requiresScopes/routes/auditEvents 齐备，sync 可选', () => {
    for (const m of registry) {
      expect(m.id).not.toBe('')
      expect(Array.isArray(m.requiresScopes)).toBe(true)
      expect(Array.isArray(m.routes)).toBe(true)
      expect(Array.isArray(m.auditEvents)).toBe(true)
      // sync 可选：未声明是 undefined，声明时必须是对象。
      if (m.sync !== undefined) expect(typeof m.sync).toBe('object')
    }
  })

  it('manifest 是纯数据：可 JSON 序列化（不含 D1 句柄/闭包/密钥）', () => {
    for (const m of registry) {
      expect(JSON.parse(JSON.stringify(m))).toEqual(m)
    }
  })

  it('RouteDef 形状：method + path + handler', () => {
    const route: RouteDef = {
      method: 'POST',
      path: '/zones/:id/delete',
      handler: () => new Response('ok'),
    }
    expect(route.method).toBe('POST')
    expect(typeof route.handler).toBe('function')
  })

  it('SyncTaskDef 形状：taskId + run', () => {
    const sync: SyncTaskDef = { taskId: 'syncZones', run: async () => {} }
    expect(sync.taskId).toBe('syncZones')
    expect(typeof sync.run).toBe('function')
  })

  it('ModuleManifest 形状：spec §8 五个字段，sync 可缺省', () => {
    const manifest: ModuleManifest = {
      id: 'demo',
      requiresScopes: ['Zone:Write'],
      routes: [],
      auditEvents: ['zone.create'],
    }
    expect(manifest.id).toBe('demo')
    expect(manifest.sync).toBeUndefined()
  })
})

describe('registry 编译期注册（C5）', () => {
  it('getModule 未知 id 抛 UnknownModuleError，不返回 undefined', () => {
    expect(() => getModule('no-such-module')).toThrow(UnknownModuleError)
  })

  // 注册表当前为空（Task 8 只落机制）。Task 12 注册 zone 后把这里改回
  // `expect(getModule('zone').id).toBe('zone')` / `.requiresScopes` 断言。
  it.fails('registry 注册 zone 模块', () => {
    expect(getModule('zone').id).toBe('zone')
  })

  it.fails('manifest 声明 requiresScopes', () => {
    expect(getModule('zone').requiresScopes).toContain('Zone:Write')
  })
})