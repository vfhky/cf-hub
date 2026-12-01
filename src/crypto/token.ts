/**
 * Token 加解密（spec §6、§7.2）。
 *
 * WebCrypto AES-256-GCM，96-bit 随机 nonce，密文 = `nonce ‖ ciphertext ‖ tag`
 * （base64 存 D1）。AAD 绑定账号行 ID：把 A 行密文粘到 B 行会解密失败，
 * 阻断"换行复用密文"这类篡改。
 *
 * 明文只在加解密调用期间存在，用完即弃：不缓存到模块层、不写日志、不进错误链。
 * 解密失败抛 `DecryptError`，不降级、不跳过（可能是密钥轮换或篡改）。
 */

/** GCM 推荐 nonce 长度：96-bit = 12 字节。 */
const NONCE_BYTES = 12

/**
 * PBKDF2 迭代次数（口令 → AES 密钥）。OWASP 2023 对 PBKDF2-SHA256 的建议下限 600k。
 *
 * 导出而非写死：免费档 CPU 吃紧时需一处可调，不各处分叉。
 */
export const KEY_DERIVATION_ITERATIONS = 600_000

/** 加密密钥盐字节数。16 字节 = 128 bit，足够。 */
export const ENC_KEY_SALT_BYTES = 16

/** 派生密钥长度（字节）。32 字节 = 256 bit，AES-256。 */
const ENC_KEY_BYTES = 32

/**
 * 密钥校验明文（固定常量）。`makeKeyCheck` 用派生密钥加密它，`verifyKeyCheck`
 * 解密成功即证明口令正确——无需另存校验串，也不暴露口令本身。
 */
const KEY_CHECK_PLAINTEXT = 'cf-hub key check v1'

/**
 * 派生密钥缓存：只缓存一个 (盐, 密钥)。缓存键是**盐不是口令**——口令明文绝不
 * 进模块层（不变量）。换盐即 miss，重新派生。
 */
let cache: { salt: string; key: CryptoKey } | null = null

/** 解密失败统一抛这个错。消息是固定串，绝不含明文/密文/密钥（防 A1 泄露）。 */
export class DecryptError extends Error {
  constructor() {
    super('Token 解密失败')
    this.name = 'DecryptError'
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** 把 32 字符的 TOKEN_ENC_KEY 原始字符串导入为 AES-256-GCM 密钥。 */
export async function importKey(raw: string): Promise<CryptoKey> {
  const bytes = new TextEncoder().encode(raw)
  return crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ])
}

/** 生成加密密钥用的随机盐（base64）。每部署随机一次，存 D1 供派生时取用。 */
export function generateEncKeySalt(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(ENC_KEY_SALT_BYTES)))
}

/**
 * 用口令 + 盐派生 AES-256-GCM 密钥（PBKDF2-SHA256，600k 迭代）。
 *
 * 命中缓存直接返回**同一个** `CryptoKey` 对象（缓存键是盐）；换盐即重新派生。
 * 口令明文只在本函数入参期间存在，绝不缓存、不落盘、不进日志/错误链。
 */
export async function deriveKey(passphrase: string, saltB64: string): Promise<CryptoKey> {
  if (cache !== null && cache.salt === saltB64) return cache.key

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  )
  const key = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: fromBase64(saltB64),
      iterations: KEY_DERIVATION_ITERATIONS,
    },
    keyMaterial,
    { name: 'AES-GCM', length: ENC_KEY_BYTES * 8 },
    false,
    ['encrypt', 'decrypt'],
  )
  cache = { salt: saltB64, key }
  return key
}

/**
 * 生成密钥校验值：用派生密钥加密固定明文常量，取 base64。
 *
 * 校验值不含口令、不含盐，可随配置存 D1 供启动期比对。
 */
export async function makeKeyCheck(key: CryptoKey): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
  const data = new TextEncoder().encode(KEY_CHECK_PLAINTEXT)
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, data),
  )
  const blob = new Uint8Array(nonce.length + sealed.length)
  blob.set(nonce, 0)
  blob.set(sealed, nonce.length)
  return toBase64(blob)
}

/**
 * 校验密钥是否匹配给定校验值：解密成功即真，任何失败返回 false（不抛）。
 *
 * 用于启动期确认口令正确——错误口令得到 false 而非 500，且不泄露任何细节。
 */
export async function verifyKeyCheck(key: CryptoKey, checkB64: string): Promise<boolean> {
  try {
    const blob = fromBase64(checkB64)
    const iv = blob.slice(0, NONCE_BYTES)
    const sealed = blob.slice(NONCE_BYTES)
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, sealed)
    return true
  } catch {
    // 解密失败（口令不符/校验值损坏）：拒绝，不抛、不降级，底层错误不进错误链。
    return false
  }
}

/**
 * 加密账号 Token。
 *
 * 返回 `cipher`（`nonce ‖ ciphertext ‖ tag` 的 base64，自包含）与 `nonce`
 * （单独 base64，供 D1 的 nonce 列）。AAD = `accountRowId`。
 */
export async function encryptToken(
  key: CryptoKey,
  accountRowId: string,
  plaintext: string,
): Promise<{ cipher: string; nonce: string }> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
  const aad = new TextEncoder().encode(accountRowId)
  const data = new TextEncoder().encode(plaintext)

  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, key, data),
  )
  // sealed = ciphertext ‖ tag（WebCrypto 已把 tag 追加在密文尾部）。
  const blob = new Uint8Array(nonce.length + sealed.length)
  blob.set(nonce, 0)
  blob.set(sealed, nonce.length)

  return { cipher: toBase64(blob), nonce: toBase64(nonce) }
}

/**
 * 解密账号 Token。
 *
 * `cipher` 是 `encryptToken` 产出的自包含 `nonce ‖ ciphertext ‖ tag` blob
 * （base64）。AAD = `accountRowId`；任何失败（换行、篡改、密钥不符）一律抛
 * `DecryptError`，不降级。
 */
export async function decryptToken(
  key: CryptoKey,
  accountRowId: string,
  cipher: string,
): Promise<string> {
  try {
    const blob = fromBase64(cipher)
    // 自包含布局：前 12 字节是 nonce，其余是 ciphertext ‖ tag。
    const iv = blob.slice(0, NONCE_BYTES)
    const sealed = blob.slice(NONCE_BYTES)
    const aad = new TextEncoder().encode(accountRowId)
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
      key,
      sealed,
    )
    return new TextDecoder().decode(plain)
  } catch {
    // 不降级、不把底层错误（可能含密文细节）往上抛。
    throw new DecryptError()
  }
}