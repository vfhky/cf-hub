/**
 * 配置基座（spec §7.1、§10）。
 *
 * fail-closed：4 个 secret 缺任一（或为空）即抛 `ConfigError`，绝不默认放行。
 * 本模块不读 process.env、不写日志、不回显任何值——错误信息只带 secret 名字。
 */

/** 4 个必需 secret 的名字。顺序即校验顺序。 */
export const REQUIRED_SECRETS = [
  'SESSION_SECRET',
  'TOKEN_ENC_KEY',
  'ADMIN_USERNAME',
  'ADMIN_PASSWORD_HASH',
] as const

export type RequiredSecret = (typeof REQUIRED_SECRETS)[number]

/** subrequest 预算缺省值（免费档，spec §10）。可被 SUBREQUEST_BUDGET 覆盖。 */
export const DEFAULT_SUBREQUEST_BUDGET = 50

/**
 * AES-256-GCM 要求的密钥字节数。
 *
 * `crypto/token.ts` 的 `importKey` 把 `TOKEN_ENC_KEY` 按 UTF-8 编码后直接当原始密钥，
 * 故这里校验的是**编码后的字节数**而非字符数（非 ASCII 字符占多字节）。
 */
export const TOKEN_ENC_KEY_BYTES = 32

/**
 * `ADMIN_PASSWORD_HASH` 的形状：`pbkdf2-sha256$<iters>$<salt-b64>$<dk-b64>`。
 *
 * 只校验形状不校验派生结果——真正的校验在 `verifyPassword`（畸形串一律返回 false）。
 * 在这里拦一道是为了把"永远登不进去"变成启动期明确的 503，而不是每个请求都回
 * "密码错误"。
 */
const PASSWORD_HASH_PATTERN =
  /^pbkdf2-sha256\$[1-9][0-9]*\$[A-Za-z0-9+/]+={0,2}\$[A-Za-z0-9+/]+={0,2}$/

export interface Config {
  SESSION_SECRET: string
  TOKEN_ENC_KEY: string
  ADMIN_USERNAME: string
  ADMIN_PASSWORD_HASH: string
  /** 每请求可发起的 CF subrequest 上限，来自配置不来自代码（spec §10）。 */
  SUBREQUEST_BUDGET: number
}

/** 配置错误。消息只含 secret 名，绝不含值（防 A1 泄露）。 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

/**
 * 运行时 env 中本模块关心的部分。
 *
 * 不写成 `Env` 的子类型：4 个 secret 的名字刻意不出现在生成的环境类型里
 * （仓库不出现任何密钥，类型上也不留值的位置），由这里单独声明。
 */
export interface ConfigEnv {
  SESSION_SECRET?: string
  TOKEN_ENC_KEY?: string
  ADMIN_USERNAME?: string
  ADMIN_PASSWORD_HASH?: string
  SUBREQUEST_BUDGET?: string
}

function requireSecret(env: ConfigEnv, name: RequiredSecret): string {
  const value = env[name]
  // 非字符串或空/纯空白都算缺失：空 ADMIN_USERNAME 是配置错误而非"放行所有人"。
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigError(`缺少必需配置: ${name}`)
  }
  return value
}

/**
 * `TOKEN_ENC_KEY` 必须是恰好 32 字节。
 *
 * 长度不对**必须**在启动期拦住：否则 `importKey` 会在每个请求上抛 `DataError`
 * （"Invalid key length"），全站 500——而 500 与真正的配置错误在响应里无从区分，
 * 排查时只会看到"页面打不开"。
 */
function requireTokenEncKey(env: ConfigEnv): string {
  const value = requireSecret(env, 'TOKEN_ENC_KEY')
  if (new TextEncoder().encode(value).length !== TOKEN_ENC_KEY_BYTES) {
    throw new ConfigError(`TOKEN_ENC_KEY 必须为 ${TOKEN_ENC_KEY_BYTES} 字节`)
  }
  return value
}

/** `ADMIN_PASSWORD_HASH` 形状校验（见 `PASSWORD_HASH_PATTERN` 的说明）。 */
function requirePasswordHash(env: ConfigEnv): string {
  const value = requireSecret(env, 'ADMIN_PASSWORD_HASH')
  if (!PASSWORD_HASH_PATTERN.test(value)) {
    throw new ConfigError('ADMIN_PASSWORD_HASH 格式不正确')
  }
  return value
}

function parseBudget(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_SUBREQUEST_BUDGET
  // 只接受纯十进制正整数串：'50abc'、'1e3'、'-1'、'0' 都是配置错误，不静默取 50。
  if (!/^[0-9]+$/.test(raw.trim())) {
    throw new ConfigError('SUBREQUEST_BUDGET 必须为正整数')
  }
  const budget = Number.parseInt(raw.trim(), 10)
  if (!Number.isSafeInteger(budget) || budget <= 0) {
    throw new ConfigError('SUBREQUEST_BUDGET 必须为正整数')
  }
  return budget
}

export function loadConfig(env: ConfigEnv): Config {
  const config = {
    SESSION_SECRET: requireSecret(env, 'SESSION_SECRET'),
    TOKEN_ENC_KEY: requireTokenEncKey(env),
    ADMIN_USERNAME: requireSecret(env, 'ADMIN_USERNAME'),
    ADMIN_PASSWORD_HASH: requirePasswordHash(env),
    SUBREQUEST_BUDGET: parseBudget(env.SUBREQUEST_BUDGET),
  }
  return config
}