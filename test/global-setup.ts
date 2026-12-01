/**
 * 全局夹具（Node 侧，spec §11、§12）。
 *
 * 测试体跑在 workerd 里、读不到仓库文件系统，所以迁移文件在这里（Node）读好，
 * 通过 vitest 的 `provide` 传给测试，测试用 `inject` 取。
 *
 * 不直接 import `@cloudflare/vitest-plugin` 的 `readD1Migrations`：它会连带
 * 引入 undici，在 vitest pool 里会崩（`Cannot destructure property 'Console'`）。
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export interface TestMigration {
  name: string
  queries: string[]
}

declare module 'vitest' {
  export interface ProvidedContext {
    migrations: TestMigration[]
    // wrangler.toml 原文：测试体跑在 workerd 里读不到仓库文件，故在此（Node）读好传入。
    wranglerToml: string
  }
}

export async function setup(project: { provide: (key: string, value: unknown) => void }): Promise<void> {
  const dir = join(process.cwd(), 'migrations')
  const migrations = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => ({
      name: f,
      queries: readFileSync(join(dir, f), 'utf8')
        .split(';')
        .map((q) => q.trim())
        .filter((q) => q !== ''),
    }))
  project.provide('migrations', migrations)
  project.provide('wranglerToml', readFileSync(join(process.cwd(), 'wrangler.toml'), 'utf8'))
}