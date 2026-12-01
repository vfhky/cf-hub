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
 * 各自登记。`getModule` 的正向路径用**测试夹具** manifest 覆盖（见 "getModule 查表"
 * 一节）：夹具是测试自建的假模块，不占用 'zone' 之类真实 id，故不抢 Task 12/13。
 */
import { describe, it, expect } from 'vitest'
import {
  registry,
  getModule,
  findModule,
  UnknownModuleError,
} from '../../src/modules/registry'
import type { ModuleManifest, RouteDef, SyncTaskDef } from '../../src/modules/types'

/**
 * 测试夹具模块：只在本文件里存在，绝不进 `registry`（那是编译期常量）。
 *
 * 用一个不可能撞车的 id（`__fixture__`），Task 12/13 的真实模块 id 是
 * 'zone' / 'workers-domain'，不会冲突。
 */
const fixtureManifest: ModuleManifest = {
  id: '__fixture__',
  requiresScopes: ['Zone:Read'],
  routes: [
    { method: 'GET', path: '/fixture', handler: () => new Response('fixture') },
  ],
  auditEvents: ['fixture.read'],
}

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

  it('manifest 是纯数据：序列化后只剩函数字段被丢掉（不含 D1 句柄/闭包/密钥）', () => {
    // ModuleManifest 契约里 routes[].handler 与 sync.work 本就是函数（Task 8 的
    // 类型如此），JSON 会丢掉它们。故断言的是"除函数外的一切都能原样往返"——
    // 即 manifest 不夹带 D1 句柄、Token、闭包状态等不可序列化的东西。
    for (const m of registry) {
      const round = JSON.parse(JSON.stringify(m)) as Record<string, unknown>
      // 顶层字段：除 routes/sync（含函数）外都要原样保留。
      const { routes: _routes, sync: _sync, ...rest } = m as unknown as Record<string, unknown>
      expect(round).toMatchObject(rest)
      // routes：method/path 保留，handler（函数）被丢掉。
      const roundRoutes = (round.routes ?? []) as Record<string, unknown>[]
      expect(roundRoutes.map((r) => [r.method, r.path])).toEqual(
        m.routes.map((r) => [r.method, r.path]),
      )
      for (const r of roundRoutes) expect(r.handler).toBeUndefined()
      // sync：taskId 保留，work/run（函数）被丢掉。
      if (m.sync !== undefined) {
        const roundSync = round.sync as Record<string, unknown>
        expect(roundSync.taskId).toBe(m.sync.taskId)
        expect(roundSync.work).toBeUndefined()
      }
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

  it('SyncTaskDef 形状：taskId + work（唯一契约，没有 run）', () => {
    const sync: SyncTaskDef = { taskId: 'syncZones', work: async () => [] }
    expect(sync.taskId).toBe('syncZones')
    expect(typeof sync.work).toBe('function')
    // `run` 已从类型上移除：collectPendingSync 只认 work，留 run 会让模块被静默
    // 跳过。类型层面就不允许声明，陷阱关闭。
    expect('run' in sync).toBe(false)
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

  // Task 12 已注册 zone：正向断言（原先的 it.fails 占位随之转正）。
  it('registry 注册 zone 模块', () => {
    expect(getModule('zone').id).toBe('zone')
  })

  it('manifest 声明 requiresScopes', () => {
    expect(getModule('zone').requiresScopes).toContain('Zone:Write')
  })

  it('zone 模块声明了同步任务（Cron 派发扫得到）', () => {
    expect(getModule('zone').sync?.taskId).toBe('syncZones')
  })
})

/**
 * 正向路径用夹具覆盖。`registry` 是编译期 `const`，测试里塞不进去；而 `getModule`
 * 把"查表"这段委托给可注入的 `findModule`，所以这里直接对**真实实现**喂一个含夹具
 * 的数组——走的是生产同一份代码，不是测试自己复刻一遍查表。
 *
 * 夹具 id 是 `__fixture__`，不碰 'zone' / 'workers-domain'，不抢 Task 12/13。
 */
describe('getModule 查表（正向路径，夹具）', () => {
  it('findModule 在含夹具的注册表里查到该 manifest', () => {
    const modules = [fixtureManifest] as unknown as readonly ModuleManifest[]
    expect(findModule(modules, '__fixture__')).toBe(fixtureManifest)
  })

  it('getModule 对未注册 id 抛错（真实 registry 不含夹具）', () => {
    expect(() => getModule('__fixture__')).toThrow(UnknownModuleError)
    expect(registry.map((m) => m.id)).not.toContain('__fixture__')
  })
})
