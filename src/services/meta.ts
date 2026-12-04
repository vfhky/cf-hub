/**
 * 元数据层：meta 表的读写与"首次启动是否完成"判定（spec §11；plan Task 1）。
 *
 * meta 存运行时配置及认证秘密（盐、口令校验值、管理员用户名与 hash、会话签名密钥）。
 * 账号 Token 的加密密钥不在这里——它由 `TOKEN_PASSPHRASE` + 本表的盐派生（缺该 secret
 * 即拒绝服务，fail-closed），密钥本身绝不落库。
 *
 * 写操作走裸 prepared statement（`?` 绑定，绝不拼接 SQL），与 `db/client.ts`
 * 的两个原语一致，不引入第三套。
 *
 * `isSetupComplete` 的判定是 `admin_username` 与 `admin_password_hash` 两行都
 * 存在——刻意不引入 `setup_done` 标志位：标志位与凭据分两条语句写，中间崩溃会
 * 留下"已完成但无凭据"的砖，而"凭据在不在"本身就是幂等的事实。
 */

import { exec, query } from '../db/client'
import { ConfigError } from '../config'

/** meta 表里登记的配置与认证 key。 */
export const META_KEYS = {
  sessionSecret: 'sessionSecret',
  encKeySalt: 'encKeySalt',
  encKeyCheck: 'encKeyCheck',
  encKeyKdf: 'encKeyKdf',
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
 * 写一个 meta 值，**仅当不存在时**（存在则不动）。
 *
 * 用于首次启动的盐/校验值/会话密钥：两个 isolate 并发首调时，若都用"存在即覆盖"会
 * 互相覆盖（last-writer-wins），导致盐与校验值配对错乱 → 随机 503。改成"不存在才写"
 * 后，并发首调只有一个写入生效，其余走 DO NOTHING，随后再读到的就是同一个值。
 */
export async function setMetaIfAbsent(db: D1Database, key: string, value: string): Promise<void> {
  await exec(
    db,
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING',
    key,
    value,
  )
}

/**
 * 首次启动是否已完成：管理员用户名与口令 hash 两行都在。
 *
 * 两行齐备才算完成；仅有一行是配置损坏，拒绝向导覆盖已有凭据。
 */
export async function isSetupComplete(db: D1Database): Promise<boolean> {
  const rows = await query<{ key: string }>(
    db,
    'SELECT key FROM meta WHERE key IN (?, ?)',
    META_KEYS.adminUsername,
    META_KEYS.adminPasswordHash,
  )
  if (rows.length === 1) throw new ConfigError('管理员凭据不完整')
  return rows.length === 2
}

/** 首次运行要落库的管理员凭据。会话签名密钥由 secrets 服务管理。 */
export interface SetupCredentials {
  /** 管理员用户名。 */
  username: string
  /** 已派生的口令 hash 串（`hashPassword` 的产物，自包含盐与迭代数）。 */
  passwordHash: string
}

/**
 * 仅在两行管理员凭据均不存在时原子创建，已完成不覆盖，半初始化拒绝。
 *
 * eligibility 先物化，确保两行共享同一次资格判断，不被第一行写入影响。
 * 条件判断与写入同属一条语句；并发请求不能覆盖成功者，也不轮换会话密钥。
 */
export async function writeSetupCredentials(
  db: D1Database,
  credentials: SetupCredentials,
): Promise<'created' | 'already_complete'> {
  const result = await db.prepare(`
    WITH eligibility AS MATERIALIZED (
      SELECT 1 WHERE NOT EXISTS (SELECT key FROM meta WHERE key IN (?, ?))
    ), credentials(key, value) AS (VALUES (?, ?), (?, ?))
    INSERT INTO meta (key, value)
    SELECT credentials.key, credentials.value FROM credentials CROSS JOIN eligibility
    RETURNING key
  `).bind(
    META_KEYS.adminUsername, META_KEYS.adminPasswordHash,
    META_KEYS.adminUsername, credentials.username,
    META_KEYS.adminPasswordHash, credentials.passwordHash,
  ).all<{ key: string }>()
  if (result.results.length === 2) return 'created'
  if (await isSetupComplete(db)) return 'already_complete'
  throw new ConfigError('管理员凭据不完整')
}