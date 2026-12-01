/**
 * 模块编译期注册（spec §8、C5；plan Task 8）。
 *
 * C5：Workers 无法动态加载代码，模块必须编译期注册。所以这里是一个**模块级常量
 * 数组**，没有 `register()`、没有插件加载、没有运行时探测目录。新增一类资源 =
 * 新增一个模块目录 + 在这个数组里加一行，改动在编译期可见、可 review。
 *
 * `getModule` 查表；未知 id 抛 `UnknownModuleError` 而不是返回 `undefined`：
 * 调用方拿到的一定是有效 manifest，不做 `!` 断言、不静默跳过。
 *
 * 本任务只落契约与空注册表；zone / workers-domain 在 Task 12/13 各自登记。
 */

import type { ModuleManifest } from './types'
import { zoneManifest } from './zone/manifest'
import { workersDomainManifest } from './workers-domain/manifest'

/**
 * 编译期模块注册表。
 *
 * 顺序即 dashboard 展示顺序。Task 12/13 在这个数组字面量里加模块（zone、
 * workers-domain）——是**编辑源码**，不是运行时 push。
 *
 * `readonly` 是刻意的：注册表一旦在模块初始化时定型就不再变。这既让"编译期注册"
 * 在类型层面成立（`registry.push(...)` 编译不过，杜绝运行时插件），也让 `getModule`
 * 可以线性扫而无需担心快照与数组不同步（见 `getModule` 的说明）。
 */
export const registry: readonly ModuleManifest[] = [zoneManifest, workersDomainManifest]

/** 未知模块 id。消息里只有 id（模块标识不是敏感信息），不含任何配置值。 */
export class UnknownModuleError extends Error {
  constructor(id: string) {
    super(`未知模块: ${id}`)
    this.name = 'UnknownModuleError'
  }
}

/**
 * 在给定注册表里按 id 找模块；找不到返回 `undefined`。
 *
 * 从 `getModule` 里拆出来，是为了让"查表"这段逻辑**可注入**测试：生产传
 * `registry`，测试传含夹具的数组，走的是同一份实现，而不是测试自己复刻一遍。
 */
export function findModule(
  modules: readonly ModuleManifest[],
  id: string,
): ModuleManifest | undefined {
  return modules.find((m) => m.id === id)
}

/**
 * 查模块清单。
 *
 * 线性扫而非建 `Map` 索引：注册表是编译期常量、规模是个位数（v1 两个模块），
 * 线性扫的开销可忽略；而 `Map` 若在模块初始化时建，就只是数组的**快照**——一旦
 * 有人绕过 `readonly` 改了数组，`getModule` 会查不到刚注册的模块（静默失败）。
 * 直接读数组则永远与 `registry` 同步。
 *
 * @throws {UnknownModuleError} id 未注册时。绝不返回 undefined。
 */
export function getModule(id: string): ModuleManifest {
  const manifest = findModule(registry, id)
  if (manifest === undefined) throw new UnknownModuleError(id)
  return manifest
}