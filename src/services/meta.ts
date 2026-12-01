/**
 * 元数据层：meta 表的读写与"首次启动是否完成"判定（spec §11；plan Task 1）。
 *
 * meta 存的是**非密钥的运行时配置**（盐、口令校验值、管理员用户名与 hash、
 * 会话密钥）。账号 Token 的加密密钥不在这里——它来自 secret，缺任一必需
 * secret 即拒绝服务（fail-closed），绝不落库。
 *
 * 写操作走裸 prepared statement（`?` 绑定，绝不拼接 SQL），与 `db/client.ts`
 * 的两个原语一致，不引入第三套。
 *
 * `isSetupComplete` 的判定是 `admin_username` 与 `admin_password_hash` 两行都
 * 存在——刻意不引入 `setup_done` 标志位：标志位与凭据分两条语句写，中间崩溃会
 * 留下"已完成但无凭据"的砖，而"凭据在不在"本身就是幂等的事实。
 */

import { exec, query } from '../db/client'

/** meta 表里登记的 key（非密钥的运行时配置项）。 */
export const META_KEYS = {
  sessionSecret: 'sessionSecret',
  encKeySalt: 'encKeySalt',
  encKeyCheck: 'encKeyCheck',
  adminUsername: 'adminUsername',
  adminPasswordHash: 'adminPasswordHash',
} as const

export type MetaKey = (typeof META_KEYS)[keyof typeof META_KEYS]

/** 读一个 meta 值；不存在返回 null。 */
export async function getMeta(db: D1Database, key: string): Promise<string | null> {
  const rows = await query<{ value: string }>(
    db,
    'SELECT value FROM meta WHERE key = ?',
    key,
  )
  return rows[0]?.value ?? null
}

/** 写一个 meta 值（存在即覆盖）。 */
export async function setMeta(db: D1Database, key: string, value: string): Promise<void> {
  // 存在即覆盖：meta 是配置而非追加日志，重复写同一 key 以最后一次为准。
  await exec(
    db,
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    value,
  )
}

/**
 * 首次启动是否已完成：管理员用户名与口令 hash 两行都在。
 *
 * 两行齐备才算完成——只有用户名没有 hash（半写入）视为未完成，向导会重走，
 * 从而自愈中间崩溃留下的半成品状态。
 */
export async function isSetupComplete(db: D1Database): Promise<boolean> {
  const rows = await query<{ key: string }>(
    db,
    'SELECT key FROM meta WHERE key IN (?, ?)',
    META_KEYS.adminUsername,
    META_KEYS.adminPasswordHash,
  )
  return rows.length === 2
}