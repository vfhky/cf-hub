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
 * `cipher` 既接受自包含的 `nonce ‖ ciphertext ‖ tag` blob，也接受与 `nonce`
 * 分离的纯 ciphertext+tag（兼容 D1 的 token_cipher / nonce 两列布局）。
 * AAD = `accountRowId`；任何失败（换行、篡改、密钥不符）一律抛 `DecryptError`。
 */
export async function decryptToken(
  key: CryptoKey,
  accountRowId: string,
  cipher: string,
  nonce: string,
): Promise<string> {
  try {
    const blob = fromBase64(cipher)
    let iv: Uint8Array
    let sealed: Uint8Array
    if (blob.length > NONCE_BYTES) {
      // 自包含布局：前 12 字节是 nonce。
      iv = blob.slice(0, NONCE_BYTES)
      sealed = blob.slice(NONCE_BYTES)
    } else {
      // 分离布局：nonce 来自单独参数。
      iv = fromBase64(nonce)
      sealed = blob
    }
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