/**
 * 配置基座（spec §7.1、§10）。
 *
 * fail-closed：缺 `TOKEN_PASSPHRASE`（或为空）即抛 `ConfigError`，绝不默认放行。
 * 本模块不读 process.env、不写日志、不回显任何值——错误信息只带 secret 名字。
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

export interface Config {
  /** 操作员口令：派生账号 Token 加密密钥用（`getEncKey`），明文不落盘。 */
  TOKEN_PASSPHRASE: string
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
 * 不写成 `Env` 的子类型：`TOKEN_PASSPHRASE` 的名字刻意不出现在生成的环境类型里
 * （仓库不出现任何密钥，类型上也不留值的位置），由这里单独声明。
 */
export interface ConfigEnv {
  TOKEN_PASSPHRASE?: string
  SUBREQUEST_BUDGET?: string
}

function requireSecret(env: ConfigEnv, name: RequiredSecret): string {
  const value = env[name]
  // 非字符串或空/纯空白都算缺失：空口令是配置错误而非"放行所有人"。
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigError(`缺少必需配置: ${name}`)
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
    TOKEN_PASSPHRASE: requireSecret(env, 'TOKEN_PASSPHRASE'),
    SUBREQUEST_BUDGET: parseBudget(env.SUBREQUEST_BUDGET),
  }
  return config
}