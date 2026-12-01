/**
 * 运行时密钥服务：把 meta 表的盐/校验值与操作员口令，变成活的 AES 密钥与
 * 会话签名密钥（spec §7.2、§11；plan Task 3）。
 *
 * 与 `crypto/token.ts` 的 `deriveKey` 分工不同：那条路径用给定盐直接派生，
 * 本模块走"口令 + 每部署随机盐"派生并落库/复核——口令只在内存、盐与校验值落 meta。
 * 加密密钥本身绝不落库（meta 只存非密钥运行时配置）。
 *
 * fail-closed：口令不对一律抛 `ConfigError`，绝不返回降级/空密钥。
 *
 * 缓存陷阱（Task 2 控制器裁定）：`deriveKey` 的模块缓存以**盐**为键、只有单条、
 * 不含口令。校验值又是**按部署盐**派生的密钥所生成，故复核必须落在部署盐上。错误
 * 口令若直接 `deriveKey(wrong, 部署盐)` 会命中同盐缓存里的正确密钥、骗过校验。
 *
 * 本模块自存一条 `{口令 hash, 盐, 密钥}` 缓存（口令只以 **SHA-256 hash** 形式作键，
 * 单向、不落盘、不进日志，非明文）。命中（同 hash + 同盐）即**零 PBKDF2**，只跑一次
 * `verifyKeyCheck`（单次 AES-GCM 解密，廉价）——既维持"两次调用同一对象"，又保住
 * "校验值被换即拒绝"的 fail-closed。用 hash 而非仅盐做键，才能区分"同口令重复"（命中）
 * 与"换口令"（未命中）：仅用盐会把错误口令也当命中、放行（即旧实现的 2×PBKDF2 之根因）。
 * 未命中时才真正派生：先用一次性盐挤掉 `deriveKey` 的部署盐缓存，再按部署盐派生复核
 * （一次性盐绝不落库，否则会换掉部署盐、废掉已存密文）。
 */

import { getMeta, setMetaIfAbsent, META_KEYS } from './meta'
import {
  deriveKey,
  generateEncKeySalt,
  makeKeyCheck,
  verifyKeyCheck,
} from '../crypto/token'
import { ConfigError } from '../config'

/** 已复核通过的密钥缓存（按口令 hash + 盐）。命中即零 PBKDF2，只跑一次 verifyKeyCheck。 */
let keyCache: { hash: string; salt: string; key: CryptoKey } | null = null

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

/** 口令的单向 hash（SHA-256），仅用于区分"同口令重复"与"换口令"，不落盘、不进日志。 */
async function passphraseHash(passphrase: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(passphrase))
  return toBase64(new Uint8Array(digest))
}

/**
 * 取账号 Token 的 AES 密钥：读盐（缺则生成并落库）→ 读校验值 → 命中缓存则零派生只
 * 校验，未命中则挤缓存后真正派生并落库/复核（不匹配抛 `ConfigError`）。
 *
 * 为何用 hash+盐做缓存键、未命中才派生：见文件头"缓存陷阱"。
 */
export async function getEncKey(db: D1Database, passphrase: string): Promise<CryptoKey> {
  let salt = await getMeta(db, META_KEYS.encKeySalt)
  if (salt === null) {
    // 不存在才写：并发首调时只有一个 isolate 的盐生效，其余 DO NOTHING，再读到同一个盐。
    // 若用"存在即覆盖"，两个 isolate 会互相覆盖盐/校验值 → 配对错乱 → 随机 503。
    await setMetaIfAbsent(db, META_KEYS.encKeySalt, generateEncKeySalt())
    salt = await getMeta(db, META_KEYS.encKeySalt)
    // 极端并发下仍可能读到 null（写入尚未可见）：再兜底一次，保证非 null。
    if (salt === null) salt = generateEncKeySalt()
  }

  const check = await getMeta(db, META_KEYS.encKeyCheck)
  const hash = await passphraseHash(passphrase)

  // 命中缓存（同口令 hash + 同盐）：零 PBKDF2，只跑一次 verifyKeyCheck（单次 AES-GCM
  // 解密）。用 hash 而非仅盐做键，才能把"同口令重复"（命中）与"换口令"（未命中→真正
  // 派生→校验失败→拒绝）区分开——仅用盐会把错误口令也当命中、放行。
  if (keyCache !== null && keyCache.hash === hash && keyCache.salt === salt) {
    if (check !== null && !(await verifyKeyCheck(keyCache.key, check))) {
      throw new ConfigError('加密口令不正确')
    }
    return keyCache.key
  }

  // 未命中（首次/换口令/换盐）：先用一次性盐挤掉 deriveKey 的部署盐缓存，再按部署盐
  // 真正派生一次，避免错误口令命中同盐缓存里的正确密钥、蒙混过关。
  await deriveKey(passphrase, generateEncKeySalt())
  const key = await deriveKey(passphrase, salt)
  if (check === null) {
    // 不存在才写：与盐同理，并发首调只有一个校验值生效，避免盐/校验值配对错乱。
    await setMetaIfAbsent(db, META_KEYS.encKeyCheck, await makeKeyCheck(key))
  } else if (!(await verifyKeyCheck(key, check))) {
    // 消息固定串，不含口令/盐/校验值（防 A1 泄露）。
    throw new ConfigError('加密口令不正确')
  }

  keyCache = { hash, salt, key }
  return key
}

/**
 * 取会话签名密钥：读 meta（缺则 32 随机字节 → base64 → 落库），返回。
 *
 * 每部署生成一次并复用——同 isolate 多次调用返回同值，跨 isolate 读同一行。
 */
export async function getSessionSecret(db: D1Database): Promise<string> {
  const existing = await getMeta(db, META_KEYS.sessionSecret)
  if (existing !== null) return existing

  // 不存在才写：并发首调时只有一个 isolate 的会话密钥生效，其余 DO NOTHING，再读到同一个。
  const secret = toBase64(crypto.getRandomValues(new Uint8Array(32)))
  await setMetaIfAbsent(db, META_KEYS.sessionSecret, secret)
  // 再读一次：拿到并发竞争后实际生效的值（可能是别的 isolate 写入的）。
  const written = await getMeta(db, META_KEYS.sessionSecret)
  return written ?? secret
}