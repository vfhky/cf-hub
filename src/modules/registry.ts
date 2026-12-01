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

/**
 * 编译期模块注册表。
 *
 * 顺序即 dashboard 展示顺序。Task 12/13 往这里加模块（zone、workers-domain）。
 */
export const registry: ModuleManifest[] = []

/** 按 id 建的索引，避免每次查表线性扫。 */
const byId = new Map<string, ModuleManifest>(registry.map((m) => [m.id, m]))

/** 未知模块 id。消息里只有 id（模块标识不是敏感信息），不含任何配置值。 */
export class UnknownModuleError extends Error {
  constructor(id: string) {
    super(`未知模块: ${id}`)
    this.name = 'UnknownModuleError'
  }
}

/**
 * 查模块清单。
 *
 * @throws {UnknownModuleError} id 未注册时。绝不返回 undefined。
 */
export function getModule(id: string): ModuleManifest {
  const manifest = byId.get(id)
  if (manifest === undefined) throw new UnknownModuleError(id)
  return manifest
}