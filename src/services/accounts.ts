/**
 * 账号数据访问（spec §7.2、§11）。
 *
 * 本模块**不直接写 D1**：写语句以 `D1PreparedStatement` 的形式返回，由
 * `services/mutation.ts` 的 `runMutation` 与审计在**同一事务**里执行
 * （CLAUDE.md"所有写操作走 MutationService；模块不直接写 D1"）。
 *
 * Token 只以密文 + nonce 落库（`token_cipher` / `nonce`），AAD 绑定账号行 id：
 * 把 A 行的密文粘到 B 行会解密失败。明文只在 `encryptToken` 调用期间存在。
 */

import { encryptToken } from '../crypto/token'
import { query } from '../db/client'

/** 账号行（dashboard 展示用；**不含密文/nonce**，避免模板拿到敏感列）。 */
export interface AccountRow {
  id: string
  name: string
  cfAccountId: string
  scopes: string | null
}

/** `accounts` 表的完整行（内部用）。 */
interface FullAccountRow {
  id: string
  name: string
  cf_account_id: string
  scopes: string | null
}

/** 建账号要落库的字段（明文 token 不出本函数的调用方）。 */
export interface NewAccount {
  /** 账号行 id（同时是解密 AAD）。 */
  id: string
  name: string
  cfAccountId: string
  tokenCipher: string
  nonce: string
}

const UPSERT_SQL = 'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)'

/** 列出全部账号（按名称排序，稳定展示）。只取非敏感列。 */
export async function listAccounts(db: D1Database): Promise<AccountRow[]> {
  const rows = await query<FullAccountRow>(
    db,
    'SELECT id, name, cf_account_id, scopes FROM accounts ORDER BY name',
  )
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    cfAccountId: r.cf_account_id,
    scopes: r.scopes,
  }))
}

/** 账号数（dashboard 的计数用）。 */
export async function countAccounts(db: D1Database): Promise<number> {
  const rows = await query<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM accounts')
  return rows[0]?.n ?? 0
}

/** 构造插入账号的语句（由 `runMutation` 在事务里执行）。 */
export function insertAccountStatement(db: D1Database, account: NewAccount): D1PreparedStatement {
  return db
    .prepare(UPSERT_SQL)
    .bind(account.id, account.name, account.cfAccountId, account.tokenCipher, account.nonce)
}

/** 构造删除账号的语句（zones / worker_domains 靠外键 CASCADE 一并删除）。 */
export function deleteAccountStatement(db: D1Database, id: string): D1PreparedStatement {
  return db.prepare('DELETE FROM accounts WHERE id = ?').bind(id)
}

/**
 * 用加密密钥把明文 Token 加密成待落库的密文与 nonce。
 *
 * 明文只在本函数入参期间存在；AAD = 账号行 id。调用方拿到结果后应立即丢弃明文。
 */
export async function sealToken(
  encKey: CryptoKey,
  accountId: string,
  plaintext: string,
): Promise<{ cipher: string; nonce: string }> {
  return encryptToken(encKey, accountId, plaintext)
}