/**
 * 密码校验（spec §7.4、§10；plan Task 5）。
 *
 * WebCrypto PBKDF2-SHA256，默认 10k 迭代，每部署随机盐（盐存 hash 串内，故 hash
 * 串自包含：`pbkdf2-sha256$<iters>$<salt>$<dk>`）。比较用常数时间：长度不同也不提前
 * 返回，统一走完再比，避免因长度/前缀短路泄露信息（A2 防线的一部分）。
 *
 * 不变量：
 * - 密码明文只在调用期间以 `Uint8Array`/字符串存在，不落盘、不进日志、不进错误链。
 * - 校验失败一律返回 `false`（不抛、不降级）：登录层据此拒绝，不因畸形 hash 变 500。
 * - 本模块不读 env、不写 D1；管理员口令 hash（meta 里的 `adminPasswordHash`）由调用方（登录）传入。
 */

/**
 * PBKDF2 迭代次数。10k 是为了塞进 Cloudflare 免费档单次请求 10ms CPU 预算（迭代数再高会
 * 超时）。代价是抗暴破改由口令熵承担：前提是管理员口令 ≥32 字符。
 * hash 串自带迭代数（`pbkdf2-sha256$<iters>$<salt>$<dk>`），校验时从串里读，故调这个常量
 * 不影响已生成的 hash。
 */
export const PBKDF2_ITERATIONS = 10_000

/** 随机盐字节数。16 字节 = 128 bit，足够。 */
export const SALT_BYTES = 16

/** 派生密钥长度（字节）。32 字节 = 256 bit。 */
const DK_BYTES = 32

/** hash 串前缀，便于将来换算法时区分（自包含格式的版本位）。 */
const SCHEME = 'pbkdf2-sha256'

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

/**
 * 常数时间比较两个等长字节串。
 *
 * 刻意不短路：即使 `a.length !== b.length` 也照样把较短/较长的那份走完，
 * 最后统一返回 0/1，避免"长度不同就立刻返回"泄露长度侧信道。
 * 长度不等时结果必为不等（返回 1），但仍消耗与较长串等长的循环。
 */
function constantTimeEqual(a: Uint8Array, b: Uint8Array): number {
  const max = Math.max(a.length, b.length)
  let diff = a.length ^ b.length // 长度不同 → 非零
  for (let i = 0; i < max; i++) {
    // 越界侧取 0；两份都越界时 0^0=0，不影响 diff。
    const x = i < a.length ? a[i] : 0
    const y = i < b.length ? b[i] : 0
    diff |= x ^ y
  }
  return diff === 0 ? 0 : 1
}

/** 生成每部署随机盐（base64）。 */
export function generateSalt(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(SALT_BYTES)))
}

/** 把密码 + 盐派生为 32 字节密钥（PBKDF2-SHA256，迭代数由调用方给）。 */
async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  )
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt,
      iterations,
    },
    keyMaterial,
    DK_BYTES * 8,
  )
  return new Uint8Array(bits)
}

/**
 * 用给定盐对密码做 PBKDF2，返回自包含 hash 串
 * `pbkdf2-sha256$<iterations>$<salt-b64>$<dk-b64>`。
 *
 * 盐由调用方给（通常是 `generateSalt()` 的结果），因为 D1 里盐与 hash 同行存。
 */
export async function hashPassword(password: string, salt: string): Promise<string> {
  const saltBytes = fromBase64(salt)
  const dk = await derive(password, saltBytes, PBKDF2_ITERATIONS)
  return [SCHEME, String(PBKDF2_ITERATIONS), salt, toBase64(dk)].join('$')
}

/**
 * 校验密码是否匹配 hash 串。
 *
 * 任何异常路径（畸形串、算法不符、迭代数非法、base64 坏）一律返回 `false`：
 * 登录层据此拒绝，不因坏配置变 500；也不把底层错误（可能含细节）往上抛。
 */
export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    const parts = hash.split('$')
    if (parts.length !== 4) return false
    const [scheme, iterStr, saltB64, dkB64] = parts
    if (scheme !== SCHEME) return false

    const iterations = Number(iterStr)
    // 只接受正整数迭代数；0/NaN/负数/小数都算畸形。
    if (!Number.isSafeInteger(iterations) || iterations <= 0) return false

    const salt = fromBase64(saltB64)
    const expected = fromBase64(dkB64)
    // 派生结果长度必须与存储值一致，否则常数时间比较无意义。
    const candidate = await derive(password, salt, iterations)
    if (candidate.length !== expected.length) return false

    // 常数时间比较；不短路。
    return constantTimeEqual(candidate, expected) === 0
  } catch {
    // 畸形输入/底层异常：拒绝，不抛、不降级（fail-closed）。
    // 底层错误被吞掉，不进错误链（可能含盐/派生细节）。
    return false
  }
}