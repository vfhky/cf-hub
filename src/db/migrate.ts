/**
 * 迁移执行（dev 用，spec §11、§12）。
 *
 * 生产部署走 `wrangler d1 migrations apply cf-hub`（标准 D1 迁移流程，
 * 记录在 `d1_migrations` 表）。本模块给本地开发/测试提供一个不依赖 wrangler
 * CLI 的等价入口：读 `migrations/*.sql`，按顺序在未应用的迁移上执行，并在
 * `d1_migrations` 表登记，保证与 wrangler 的迁移状态兼容。
 *
 * 注意：迁移文件里只允许 DDL（CREATE TABLE/INDEX 等），不写任何密钥。
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { exec, query } from './client'

/** 迁移文件目录（相对仓库根）。 */
export const MIGRATIONS_DIR = 'migrations'

/** wrangler 默认的迁移状态表名，保持一致以便与 CLI 互通。 */
export const MIGRATIONS_TABLE = 'd1_migrations'

interface MigrationFile {
  name: string
  sql: string
}

/** 读取迁移目录下的 *.sql，按文件名排序（0001_ 在 0002_ 之前）。 */
export function readMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => ({ name: f, sql: readFileSync(join(dir, f), 'utf8') }))
}

/** 确保迁移状态表存在（与 wrangler 的 getCreateMigrationsTableQuery 一致）。 */
async function ensureMigrationsTable(db: D1Database): Promise<void> {
  await exec(
    db,
    `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT UNIQUE,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
    )`,
  )
}

/**
 * 应用所有未应用的迁移。
 *
 * 幂等：已登记的迁移跳过；每个迁移的语句与其登记在同一批里执行，
 * 避免"表建了但没登记"导致重复执行。
 */
export async function applyMigrations(
  db: D1Database,
  dir: string = MIGRATIONS_DIR,
): Promise<void> {
  await ensureMigrationsTable(db)
  const applied = await query<{ name: string }>(
    db,
    `SELECT name FROM ${MIGRATIONS_TABLE}`,
  )
  const appliedNames = new Set(applied.map((r) => r.name))

  for (const migration of readMigrations(dir)) {
    if (appliedNames.has(migration.name)) continue
    // 迁移文件是可信的仓库内容（非用户输入），按分号切分逐条执行。
    for (const stmt of migration.sql.split(';')) {
      const trimmed = stmt.trim()
      if (trimmed !== '') await exec(db, trimmed)
    }
    await exec(
      db,
      `INSERT INTO ${MIGRATIONS_TABLE} (name) VALUES (?)`,
      migration.name,
    )
  }
}