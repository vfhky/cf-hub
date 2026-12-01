/**
 * 测试夹具：把首次运行会写入的六行 meta 直接播种进 D1（plan Task 5）。
 *
 * 各测试文件原先往 `env` 塞 4 个 secret 来通过 fail-closed 启动校验；配置面收口到
 * 单个 `TOKEN_PASSPHRASE` 后，管理员凭据、会话密钥、加密盐/校验值/迭代数改由 meta 承载，
 * 故测试改为在 `beforeEach` 里调一次本函数播种这六行，替掉"塞 4 个 secret"的做法。
 *
 * 用 `env.DB`（真 D1）而非 `test/helpers/memory-db.ts`：meta 的 SQL 形状（`key`/`value`
 * 主键 + UPSERT）内存库不支持，且 `getEncKey`/`getSessionSecret` 走的是真 D1 路径。
 *
 * 不变量：只写非密钥的运行时配置；账号 Token 的加密密钥来自口令派生，绝不落库。
 */

import { exec } from '../../src/db/client'
import { META_KEYS } from '../../src/services/meta'
import { generateSalt, hashPassword } from '../../src/crypto/password'
import {
  deriveKey,
  generateEncKeySalt,
  makeKeyCheck,
  KEY_DERIVATION_ITERATIONS,
} from '../../src/crypto/token'

/** meta 写入语句（存在即覆盖），与 `services/meta.ts` 的 UPSERT 同形。 */
const UPSERT_SQL =
  'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'

/** 首次运行要播种的凭据。 */
export interface SeedSetupOptions {
  /** 管理员用户名。 */
  username: string
  /** 管理员明文密码（本函数现算 hash 后写库，明文不落库）。 */
  password: string
  /**
   * 账号 Token 加密口令（`TOKEN_PASSPHRASE`）。
   *
   * 加密盐/校验值必须用**这个**口令派生——`getEncKey` 启动时拿 `TOKEN_PASSPHRASE`
   * 复核校验值，两者不一致会 503。与 `password`（管理员登录密码）是两套独立凭据。
   */
  passphrase: string
}

/**
 * 播种首次运行的六行 meta：管理员用户名、口令 hash、会话密钥、加密盐、加密校验值、迭代数。
 *
 * 加密盐/校验值与 `getEncKey` 的产物对齐：盐随机生成、校验值用**加密口令**（非管理员
 * 密码）按 `KEY_DERIVATION_ITERATIONS` 派生的密钥加密固定明文——故 `getEncKey` 启动时
 * 能命中缓存/复核通过，不会 503。
 */
export async function seedSetup(db: D1Database, options: SeedSetupOptions): Promise<void> {
  const passwordHash = await hashPassword(options.password, generateSalt())
  const salt = generateEncKeySalt()
  // 校验值用加密口令（TOKEN_PASSPHRASE）派生，与 getEncKey 的复核口径一致。
  const check = await makeKeyCheck(await deriveKey(options.passphrase, salt))
  // 会话密钥：32 随机字节 base64（与 `writeSetupCredentials` 同法）。
  const sessionSecret = (() => {
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    let binary = ''
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
    return btoa(binary)
  })()

  await db.batch([
    db.prepare(UPSERT_SQL).bind(META_KEYS.adminUsername, options.username),
    db.prepare(UPSERT_SQL).bind(META_KEYS.adminPasswordHash, passwordHash),
    db.prepare(UPSERT_SQL).bind(META_KEYS.sessionSecret, sessionSecret),
    db.prepare(UPSERT_SQL).bind(META_KEYS.encKeySalt, salt),
    db.prepare(UPSERT_SQL).bind(META_KEYS.encKeyCheck, check),
  ])
}

/** 清空 meta 表（用例间隔离）：播种前调一次，保证从空 meta 起。 */
export async function clearMeta(db: D1Database): Promise<void> {
  await exec(db, 'DELETE FROM meta')
}