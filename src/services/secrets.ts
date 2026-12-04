/**
 * 密钥服务：持久化盐、KDF 参数和校验值，单层缓存已复核的 AES 密钥。
 * 缓存键只含口令摘要、盐和参数，明文口令与 Token 不落库、不进日志。
 * 会话签名密钥存 D1，属于认证信任域；账号 Token 的 AES 密钥不存 D1。
 */
import { getMeta, setMetaIfAbsent, META_KEYS } from './meta'
import { query } from '../db/client'
import {
  deriveKey, generateEncKeySalt, makeKeyCheck, verifyKeyCheck,
  DEFAULT_TOKEN_KDF_PARAMS, LEGACY_TOKEN_KDF_PARAMS, type TokenKdfParams,
} from '../crypto/token'
import { ConfigError } from '../config'

let keyCache: { hash: string; salt: string; params: TokenKdfParams; key: CryptoKey } | null = null

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

async function passphraseHash(passphrase: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(passphrase))
  return toBase64(new Uint8Array(digest))
}

function parseKdf(raw: string): TokenKdfParams {
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null) throw new Error()
    const params = value as Record<string, unknown>
    if (params.algorithm !== 'PBKDF2-SHA256' || typeof params.iterations !== 'number'
      || !Number.isSafeInteger(params.iterations) || params.iterations <= 0) throw new Error()
    return { algorithm: params.algorithm, iterations: params.iterations }
  } catch {
    throw new ConfigError('加密派生参数不可用')
  }
}

async function readKeyMeta(db: D1Database) {
  const rows = await query<{ key: string; value: string }>(db,
    'SELECT key, value FROM meta WHERE key IN (?, ?, ?)',
    META_KEYS.encKeySalt, META_KEYS.encKeyCheck, META_KEYS.encKeyKdf)
  const values = new Map(rows.map(row => [row.key, row.value]))
  return {
    salt: values.get(META_KEYS.encKeySalt) ?? null,
    check: values.get(META_KEYS.encKeyCheck) ?? null,
    params: values.get(META_KEYS.encKeyKdf) ?? null,
  }
}

/** 新库使用默认参数；有盐无参数的当前基线旧库固定按 10k 兼容，不换盐。 */
export async function getEncKey(
  db: D1Database,
  passphrase: string,
  defaults: TokenKdfParams = DEFAULT_TOKEN_KDF_PARAMS,
): Promise<CryptoKey> {
  let meta = await readKeyMeta(db)
  if (meta.salt === null && (meta.check !== null || meta.params !== null)) {
    throw new ConfigError('加密元数据不完整')
  }
  if (meta.params === null) {
    const defaultJson = JSON.stringify(defaults)
    parseKdf(defaultJson)
    // 在事务内按写入时盐是否已存在选择 legacy/new 参数，兼容并发启动。
    await db.batch([
      db.prepare(`INSERT INTO meta (key, value)
        SELECT ?, CASE WHEN EXISTS (SELECT key FROM meta WHERE key = ?) THEN ? ELSE ? END
        ON CONFLICT(key) DO NOTHING`).bind(
        META_KEYS.encKeyKdf, META_KEYS.encKeySalt,
        JSON.stringify(LEGACY_TOKEN_KDF_PARAMS), defaultJson),
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
        .bind(META_KEYS.encKeySalt, generateEncKeySalt()),
    ])
    meta = await readKeyMeta(db)
  }
  if (meta.salt === null || meta.params === null) throw new ConfigError('加密元数据不完整')
  const params = parseKdf(meta.params)
  const hash = await passphraseHash(passphrase)
  const hit = keyCache !== null && keyCache.hash === hash && keyCache.salt === meta.salt
    && keyCache.params.algorithm === params.algorithm && keyCache.params.iterations === params.iterations
  const key = hit ? keyCache!.key : await deriveKey(passphrase, meta.salt, params)
  if (meta.check === null) {
    await setMetaIfAbsent(db, META_KEYS.encKeyCheck, await makeKeyCheck(key))
    meta.check = await getMeta(db, META_KEYS.encKeyCheck)
  }
  // 首调竞争者也复核实际写入的校验值，不把 DO NOTHING 当成自己的写入成功。
  if (meta.check === null || !(await verifyKeyCheck(key, meta.check))) {
    throw new ConfigError('加密口令不正确')
  }
  keyCache = { hash, salt: meta.salt, params, key }
  return key
}

/** 每部署随机生成并复用会话签名密钥；初始化向导不负责轮换。 */
export async function getSessionSecret(db: D1Database): Promise<string> {
  const existing = await getMeta(db, META_KEYS.sessionSecret)
  if (existing !== null) return existing
  const secret = toBase64(crypto.getRandomValues(new Uint8Array(32)))
  await setMetaIfAbsent(db, META_KEYS.sessionSecret, secret)
  const written = await getMeta(db, META_KEYS.sessionSecret)
  return written ?? secret
}
