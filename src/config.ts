/**
 * 配置基座（spec §7.1、§10）。
 *
 * fail-closed：缺 `TOKEN_PASSPHRASE`（或为空、或短于 `MIN_PASSPHRASE_LENGTH`）即抛
 * `ConfigError`，绝不默认放行。本模块不读 process.env、不写日志、不回显任何值——错误信息只带
 * secret 名字（与阈值），绝不含值。
 *
 * 配置面已收口到单个 `TOKEN_PASSPHRASE`（spec §7.2 的部署简化）：账号 Token 的
 * 加密密钥由口令 + 每部署随机盐派生（`services/secrets.ts` 的 `getEncKey`），
 * 会话密钥、管理员凭据落 meta 表（`services/meta.ts`）。口令明文只在派生那一瞬
 * 存在，不落盘、不进日志、不进错误链。
 */

/** 必需 secret 的名字。顺序即校验顺序。 */
export const REQUIRED_SECRETS = ['TOKEN_PASSPHRASE'] as const

export type RequiredSecret = (typeof REQUIRED_SECRETS)[number]

/** subrequest 预算缺省值（免费档，spec §10）。可被 SUBREQUEST_BUDGET 覆盖。 */
export const DEFAULT_SUBREQUEST_BUDGET = 50
export const DEFAULT_D1_QUERY_BUDGET = 50
export const WORKSPACE_PAGE_SIZE = 50 as const
export const DEFAULT_LIVE_READ_LIMITS = Object.freeze({
  CF_READ_TIMEOUT_MS: 8000,
  LIVE_READ_CONCURRENCY: 3,
  DNS_COUNT_PAGE_SIZE: 1,
})

/** 同步片段的控制参数与预留成本；CF额度仍来自每调用共享Budget。 */
export const SYNC_LIMITS = Object.freeze({
  retrySeconds: 60,
  startD1: 8,
  pageD1: 8,
  finishD1: 2,
  manualResponseD1: 6,
  candidateLimit: DEFAULT_D1_QUERY_BUDGET,
})

/**
 * 口令最小长度（字符）。当前 PBKDF2 缺省10k；长度下限不是随机熵或 CPU 可用性的证明。
 */
export const MIN_PASSPHRASE_LENGTH = 32

/**
 * 管理员登录口令最小长度（字符）。
 *
 * 当前要求至少32字符；应使用高熵口令，不能以长度替代随机性或以限流替代口令强度。
 */
export const MIN_ADMIN_PASSWORD_LENGTH = 32

export interface Config {
  /** 操作员口令：派生账号 Token 加密密钥用（`getEncKey`），明文不落盘。 */
  TOKEN_PASSPHRASE: string
  /** 每请求可发起的 CF subrequest 上限，来自配置不来自代码（spec §10）。 */
  SUBREQUEST_BUDGET: number
  /** 一次 fetch/scheduled 的 D1 绑定调用额度，与 CF HTTP 额度独立。 */
  D1_QUERY_BUDGET: number
  CF_READ_TIMEOUT_MS: number
  LIVE_READ_CONCURRENCY: number
  DNS_COUNT_PAGE_SIZE: number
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
 * 不写成 `Env` 的子类型：`TOKEN_PASSPHRASE` 的名字刻意不出现在生成的环境类型里
 * （仓库不出现任何密钥，类型上也不留值的位置），由这里单独声明。
 */
export interface ConfigEnv {
  TOKEN_PASSPHRASE?: string
  SUBREQUEST_BUDGET?: string
  D1_QUERY_BUDGET?: string
  CF_READ_TIMEOUT_MS?: string
  LIVE_READ_CONCURRENCY?: string
  DNS_COUNT_PAGE_SIZE?: string
}

function requireSecret(env: ConfigEnv, name: RequiredSecret): string {
  const value = env[name]
  // 非字符串或空/纯空白都算缺失：空口令是配置错误而非"放行所有人"。
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigError(`缺少必需配置: ${name}`)
  }
  return value
}

function parseBudget(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  // 只接受纯十进制正整数串：'50abc'、'1e3'、'-1'、'0' 都是配置错误，不静默取 50。
  if (!/^[0-9]+$/.test(raw.trim())) {
    throw new ConfigError(`${name} 必须为正整数`)
  }
  const budget = Number.parseInt(raw.trim(), 10)
  if (!Number.isSafeInteger(budget) || budget <= 0) {
    throw new ConfigError(`${name} 必须为正整数`)
  }
  return budget
}

function parseReadLimit(raw: string | undefined, name: string, fallback: number, min: number, max: number): number {
  const value = parseBudget(raw, name, fallback)
  if (value < min || value > max) throw new ConfigError(`${name} 超出允许范围`)
  return value
}

export function loadConfig(env: ConfigEnv): Config {
  const tokenPassphrase = requireSecret(env, 'TOKEN_PASSPHRASE')
  // 10k 迭代下抗暴破靠口令熵（非迭代数），故强制 ≥32 字符；短口令是配置错误而非"放行"。
  // 文案只带名字与阈值，绝不含口令值（防 A1 泄露）。
  if (tokenPassphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new ConfigError(`TOKEN_PASSPHRASE 至少需 ${MIN_PASSPHRASE_LENGTH} 字符`)
  }
  const config = {
    TOKEN_PASSPHRASE: tokenPassphrase,
    SUBREQUEST_BUDGET: parseBudget(env.SUBREQUEST_BUDGET, 'SUBREQUEST_BUDGET', DEFAULT_SUBREQUEST_BUDGET),
    D1_QUERY_BUDGET: parseBudget(env.D1_QUERY_BUDGET, 'D1_QUERY_BUDGET', DEFAULT_D1_QUERY_BUDGET),
    CF_READ_TIMEOUT_MS: parseReadLimit(env.CF_READ_TIMEOUT_MS, 'CF_READ_TIMEOUT_MS', DEFAULT_LIVE_READ_LIMITS.CF_READ_TIMEOUT_MS, 1000, 30000),
    LIVE_READ_CONCURRENCY: parseReadLimit(env.LIVE_READ_CONCURRENCY, 'LIVE_READ_CONCURRENCY', DEFAULT_LIVE_READ_LIMITS.LIVE_READ_CONCURRENCY, 1, 3),
    DNS_COUNT_PAGE_SIZE: parseReadLimit(env.DNS_COUNT_PAGE_SIZE, 'DNS_COUNT_PAGE_SIZE', DEFAULT_LIVE_READ_LIMITS.DNS_COUNT_PAGE_SIZE, 1, 50),
  }
  return config
}