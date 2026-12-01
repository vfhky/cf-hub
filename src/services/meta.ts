/**
 * 元数据层：meta 表的读写与"首次启动是否完成"判定（spec §11；plan Task 1）。
 *
 * meta 存的是**非密钥的运行时配置**（盐、口令校验值、管理员用户名与 hash、
 * 会话密钥）。账号 Token 的加密密钥不在这里——它由 `TOKEN_PASSPHRASE` + 本表的
 * 盐派生（缺该 secret 即拒绝服务，fail-closed），密钥本身绝不落库。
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

/** 会话密钥字节数：32 字节 = 256 bit。 */
const SESSION_SECRET_BYTES = 32

/**
 * meta 写入语句（存在即覆盖）。
 *
 * 与 `setMeta` 内联的那条同形；刻意另立常量而非抽公共：本任务不改 `setMeta`，
 * 两处 SQL 字面量重复是"保持既有写原语不动"的取舍，不是疏漏。
 */
const UPSERT_SQL =
  'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'

/** 生成会话密钥（随机 32 字节 base64）。 */
function generateSessionSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(SESSION_SECRET_BYTES))
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

/** 首次运行要落库的管理员凭据（会话密钥由本层生成，调用方不传）。 */
export interface SetupCredentials {
  /** 管理员用户名。 */
  username: string
  /** 已派生的口令 hash 串（`hashPassword` 的产物，自包含盐与迭代数）。 */
  passwordHash: string
}

/**
 * 一次性写入首次运行的管理员凭据与会话密钥（spec §7.2；plan Task 4）。
 *
 * 三行 meta（adminUsername / adminPasswordHash / sessionSecret）在**同一 D1 事务**内写入：
 * D1 的 batch 即事务，任一失败整体回滚——避免"写了用户名没写 hash"的半完成态（那会让
 * `isSetupComplete` 误判未完成，向导重走却覆盖不了已写用户名）。
 *
 * 落库收口在服务层（CLAUDE.md"模块不直接写 D1"）：路由只负责取 form、派生 hash、调本函数，
 * 不再自己拼 meta 行或开 batch。会话密钥在此生成（随机 32 字节 base64），故调用方不必也不应
 * 自造 `sessionSecret`——把密钥生成与写入绑在一处，杜绝"写了两行忘了第三行"。
 *
 * 不变量：
 * - 只写非密钥的运行时配置；账号 Token 的加密密钥由 `TOKEN_PASSPHRASE` 派生，绝不落库（fail-closed）。
 * - key 一律用 `META_KEYS` 常量，不写字面量。
 */
export async function writeSetupCredentials(
  db: D1Database,
  credentials: SetupCredentials,
): Promise<void> {
  await db.batch([
    db.prepare(UPSERT_SQL).bind(META_KEYS.adminUsername, credentials.username),
    db.prepare(UPSERT_SQL).bind(META_KEYS.adminPasswordHash, credentials.passwordHash),
    db.prepare(UPSERT_SQL).bind(META_KEYS.sessionSecret, generateSessionSecret()),
  ])
}