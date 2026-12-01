/**
 * 运行时密钥服务：把 meta 表的盐/校验值与操作员口令，变成活的 AES 密钥与
 * 会话签名密钥（spec §7.2、§11；plan Task 3）。
 *
 * 与 `crypto/token.ts` 的 `importKey` 分工不同：那条路径用 secret 里的
 * `TOKEN_ENC_KEY`（部署期固定），本模块走"口令 + 每部署随机盐"派生——口令只在
 * 内存、盐与校验值落 meta。加密密钥本身绝不落库（meta 只存非密钥运行时配置）。
 *
 * fail-closed：口令不对一律抛 `ConfigError`，绝不返回降级/空密钥。
 *
 * 缓存陷阱（Task 2 控制器裁定）：`deriveKey` 的模块缓存以**盐**为键、只有单条、
 * 不含口令。校验值又是**按部署盐**派生的密钥所生成，故复核必须落在部署盐上。错误
 * 口令若直接 `deriveKey(wrong, 部署盐)` 会命中同盐缓存里的正确密钥、骗过校验。对策：
 * 每次先用一次性盐把部署盐缓存挤掉，再按部署盐**真正**派生一次复核（一次性盐绝不
 * 落库，否则会换掉部署盐、废掉已存密文）。
 *
 * 本模块另存一条 `{盐, 密钥}` 缓存，仅用于"两次调用返回同一对象"——复核用的诚实派生
 * 每次都是新对象，靠它维持对象同一性。它不存口令，且每次都重新诚实复核，故不会放行
 * 错误口令。
 */

import { getMeta, setMeta, META_KEYS } from './meta'
import {
  deriveKey,
  generateEncKeySalt,
  makeKeyCheck,
  verifyKeyCheck,
} from '../crypto/token'
import { ConfigError } from '../config'

/** 已复核通过的密钥缓存（按盐）。只为对象同一性，不承担口令校验。 */
let keyCache: { salt: string; key: CryptoKey } | null = null

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

/**
 * 取账号 Token 的 AES 密钥：读盐（缺则生成并落库）→ 读校验值（缺则派生并落库；
 * 存在则按本次口令诚实复核，不匹配抛 `ConfigError`）→ 返回。
 *
 * 复核为何要先挤缓存再派生、而非直接信 `deriveKey` 返回值：见文件头"缓存陷阱"。
 */
export async function getEncKey(db: D1Database, passphrase: string): Promise<CryptoKey> {
  let salt = await getMeta(db, META_KEYS.encKeySalt)
  if (salt === null) {
    salt = generateEncKeySalt()
    await setMeta(db, META_KEYS.encKeySalt, salt)
  }

  const check = await getMeta(db, META_KEYS.encKeyCheck)
  if (check === null) {
    // 首次：按部署盐派生、落库校验值、记入缓存。
    const key = await deriveKey(passphrase, salt)
    await setMeta(db, META_KEYS.encKeyCheck, await makeKeyCheck(key))
    keyCache = { salt, key }
    return key
  }

  // 校验值已存在：先用一次性盐挤掉部署盐缓存，再按部署盐真正派生一次做诚实复核。
  await deriveKey(passphrase, generateEncKeySalt())
  const verified = await deriveKey(passphrase, salt)
  if (!(await verifyKeyCheck(verified, check))) {
    // 消息固定串，不含口令/盐/校验值（防 A1 泄露）。
    throw new ConfigError('加密口令不正确')
  }

  // 命中本模块缓存则返回同一对象（满足"两次调用同一密钥"）；否则记入后返回。
  if (keyCache !== null && keyCache.salt === salt) return keyCache.key
  keyCache = { salt, key: verified }
  return verified
}

/**
 * 取会话签名密钥：读 meta（缺则 32 随机字节 → base64 → 落库），返回。
 *
 * 每部署生成一次并复用——同 isolate 多次调用返回同值，跨 isolate 读同一行。
 */
export async function getSessionSecret(db: D1Database): Promise<string> {
  const existing = await getMeta(db, META_KEYS.sessionSecret)
  if (existing !== null) return existing

  const secret = toBase64(crypto.getRandomValues(new Uint8Array(32)))
  await setMeta(db, META_KEYS.sessionSecret, secret)
  return secret
}