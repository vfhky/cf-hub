/**
 * MutationService：变更统一管线（spec §9、§7.6、A3；plan Task 9）。
 *
 * 模块**不直接写 D1**。所有写操作只有这一条路：
 *
 *   二次确认 token 校验 → 模块执行 CF 调用 → D1 事务写变更+审计 → 失效缓存 → 返回 HTML 片段
 *
 * 二次确认与审计因此在**结构上**无法被单个模块绕过——A3 承诺的是"模块无法绕过
 * 审计管线"，而不是"审计与 CF 强一致"（后者平台不允许，见下）。
 *
 * 时序（spec §7.6）：
 * - CF 调用是外部 HTTP，**不可回滚，也不进 D1 事务**。故顺序是"模块调 CF 成功 →
 *   D1 事务写变更 + 审计"，而不是反过来。
 * - 若 CF 成功但 D1 事务失败（D1 异常、Worker 被回收），记一条 `failed` 审计
 *   （带请求 ID 与 CF 响应摘要），**不反向调用 CF 撤销**——反向调用可能失败且
 *   不幂等（删 Zone 的反向是建 Zone，CF 重新分配的 NS 不同，不是真正撤销）。
 *   这叫"CF 已应用但本地未记账"，属可接受的最终一致，不是 bug。
 *
 * 二次确认 token：`expectedConfirmToken` 由路由层在渲染表单时生成（见
 * `newConfirmToken`），随表单回传。管线做**常量时间比较**，缺失/空白/不匹配
 * 一律拒绝，**先于任何 CF 调用**。fail-closed：没配 `expectedConfirmToken`
 * 就等于没有期望值，任何提交都拒绝——绝不"没配就放行"。
 *
 * 审计（spec §7.6）：不记 Token 明文、不记 Cookie、不记密码。第一道防线是
 * 本模块只接收动作/目标/结果这类非敏感元数据；`redact` 是**兜底而非保证**
 * （只覆盖 `key=value` 形态，裸 token / Cookie / `Bearer …` 不在覆盖范围内，
 * 见该函数注释）。
 *
 * 缓存失效在事务提交之后（`invalidateCache` 钩子）：先提交再失效，避免"先失效
 * 后回滚"把有效缓存清掉。钩子抛错不影响已提交的变更，只补记一条 `failed`。
 */

import { auditInsertStatement, writeAudit, type AuditEntry } from './audit'

/** 二次确认 token 有效期：10 分钟（一次性、短窗口）。 */
export const CONFIRM_TOKEN_TTL_SECONDS = 10 * 60

/** 二次确认缺失/不匹配。消息是固定串，绝不含 token 原文（防 A1 泄露）。 */
export class ConfirmationRequiredError extends Error {
  constructor() {
    super('需要二次确认')
    this.name = 'ConfirmationRequiredError'
  }
}

/** 管线结果状态。`rejected` = 二次确认没过；`failed` = 已记 `failed` 审计。 */
export type MutationStatus = 'ok' | 'rejected' | 'failed'

/** 审计结果：只允许这两个值（spec §7.6、§9）。 */
export type AuditResult = 'ok' | 'failed'

export interface MutationResult {
  status: MutationStatus
  /** 成功路径的 HTML 片段；失败路径为脱敏错误片段。 */
  html: string
  /** 本次变更的请求 ID（同时写进审计）。 */
  requestId: string
  /**
   * 补记的 `failed` 审计本身也写失败。此时变更已成功提交、但"CF 已应用/本地
   * 未记账"连审计痕迹都没留下——只能靠本条 + `console.error` 的信号人工追查。
   * 绝不影响已提交的变更，也绝不把这种情况伪装成"审计已记"。
   */
  auditFailed?: boolean
}

/** 一次变更请求。模块路由从 Hono `Context` 组装后交给 `runMutation`。 */
export interface MutationRequest {
  /** D1 绑定。模块经本管线写，不自己写。 */
  db: D1Database
  /** 表单回传的二次确认 token；缺失/不匹配即拒绝。 */
  confirmToken: string | undefined
  /** 本次变更期望的二次确认 token（路由层渲染表单时生成）。 */
  expectedConfirmToken: string | undefined
  /** 会话 `jti`（审计用；无会话上下文时 `null`）。 */
  jti: string | null
  /** 目标账号 id（审计用）。 */
  account: string | null
  /** 请求 ID；缺省由管线生成。 */
  requestId?: string
}

/** 模块侧执行体：打 CF，并返回要在**同一事务**里写的变更与审计事件。 */
export interface MutationOutcome {
  /** 变更语句（与审计一起进 `db.batch`，即同一 D1 事务）。 */
  statements: D1PreparedStatement[]
  /** 审计事件（ts/jti/account/request_id 由管线补齐）。 */
  audit: {
    action: string
    target: string | null
    /** 只允许这两个值（spec §7.6、§9）：写库前强校验，非法值即抛。 */
    result: AuditResult
  }
  /** 成功时返回给页面的 HTML 片段。 */
  html: string
  /**
   * CF 响应摘要（如 `cf:status=200,code=0`）。D1 事务失败时随 `failed` 审计
   * 一起落库（spec §7.6"带请求 ID 与 CF 响应摘要"）。不含响应体原文。
   */
  cfSummary?: string
}

/** 模块执行体签名。`ctx` 只给窄依赖（`db`），模块拿不到别的。 */
export type MutationApply = (
  ctx: { db: D1Database },
  req: MutationRequest,
) => Promise<MutationOutcome>

export interface RunMutationOptions {
  /** 生成请求 ID；缺省 `crypto.randomUUID()`。 */
  newRequestId?: () => string
  /** 当前时间（ISO-8601）；缺省 `new Date().toISOString()`。 */
  now?: () => string
  /** 缓存失效钩子（事务提交后调用）。 */
  invalidateCache?: (req: MutationRequest) => Promise<void> | void
  /**
   * 反向调用 CF 的钩子。**只为断言"绝不调用"而存在**（spec §7.6 明令禁止）：
   * 生产实现不传；测试传一个 spy，断言它在任何失败路径上调用次数为 0。
   */
  cfReverseCall?: (req: unknown) => Promise<unknown>
}

/** 绝不能进审计的敏感值（兜底抹掉，spec §7.6）。 */
const SENSITIVE_KEYS = [
  'token',
  'password',
  'passwd',
  'cookie',
  'set-cookie',
  'authorization',
  'secret',
  'confirm_token',
  'confirmtoken',
  'api_key',
  'apikey',
] as const

/**
 * 从字符串里抹掉敏感值——**仅覆盖 `key=value` / `key: value` / `"key":"value"`
 * 三种形态**（spec §7.6 的兜底）。
 *
 * 已知盲区（不要依赖它兜底）：
 * - 裸值（没有 key 前缀的 token 串）不会被抹掉；
 * - `__Host-cfhub=payload.sig` 里的 `cfhub` 不在 `SENSITIVE_KEYS`，不会被抹掉；
 * - `Bearer <token>` 之类没有 `=`/`:` 的形态不会被抹掉。
 *
 * 故真正的防线是"敏感值根本不进管线"：模块只应把动作/目标/摘要这类非敏感元
 * 数据交给 `runMutation`，`redact` 只是最后一道网，不是保证。
 */
export function redact(value: string): string {
  let out = value
  for (const key of SENSITIVE_KEYS) {
    // 三种常见形态：key=value / key: value / "key":"value"。
    // 每个形态各自替换，避免一个正则的捕获组把另一个形态的字符吃进来。
    out = out.replace(new RegExp(`(${key}\\s*[:=]\\s*)([^\\s,;"'}]+)`, 'gi'), '$1[redacted]')
    out = out.replace(new RegExp(`("${key}"\\s*:\\s*")([^"]*)(")`, 'gi'), '$1[redacted]$3')
  }
  return out
}

/** 默认转义（spec §7.5：模板默认转义，DNS 内容按不可信处理）。 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 拒绝路径的 HTML 片段：脱敏、不含任何请求内容。 */
function rejectedHtml(): string {
  return '<div class="error">需要二次确认</div>'
}

/** 失败路径的 HTML 片段：只出错误码与请求 ID（spec §7.5）。 */
function failedHtml(requestId: string): string {
  return `<div class="error">变更失败（请求 ID: ${escapeHtml(requestId)}）</div>`
}

/**
 * 常数时间比较两个字符串。
 *
 * 刻意不短路：长度不同也照样把较长的一份走完，最后统一返回，避免"长度不同就
 * 立刻返回"泄露长度侧信道。
 */
function constantTimeEqualStr(a: string, b: string): boolean {
  const ab = new TextEncoder().encode(a)
  const bb = new TextEncoder().encode(b)
  const max = Math.max(ab.length, bb.length)
  let diff = ab.length ^ bb.length // 长度不同 → 非零
  for (let i = 0; i < max; i++) {
    diff |= (i < ab.length ? ab[i] : 0) ^ (i < bb.length ? bb[i] : 0)
  }
  return diff === 0
}

/** 把 CF 响应摘要并入 target（audit 表无自由文本列）。 */
function withSummary(target: string | null, summary: string | undefined): string | null {
  if (summary === undefined || summary === '') return target
  const suffix = redact(summary)
  return target === null ? suffix : `${target}|${suffix}`
}

/**
 * 审计写入尽力而为，但**绝不静默**（spec §7.6、audit.ts 的不变量"失败不吞"）。
 *
 * 在"CF 已应用 / D1 未记账"这条路径上，`failed` 审计是 CF 改动在本地唯一的痕迹；
 * 若它也写失败，事件就彻底消失。故此处把失败**显式暴露**：
 * - `console.error` 只带请求 ID 与固定错误码，**绝不含 entry 内容**（防 A1）；
 * - 返回 `false`，调用方据此把结果状态降级为 `failed`（绝不把变更伪装成成功）。
 */
async function safeAudit(db: D1Database, entry: AuditEntry): Promise<boolean> {
  try {
    await writeAudit(db, entry)
    return true
  } catch {
    // 只出请求 ID 与固定串：entry 里可能有 target/摘要，一律不进日志。
    console.error(`audit write failed request_id=${entry.request_id ?? 'none'}`)
    return false
  }
}

/**
 * 统一写管线。
 *
 * 任一步失败即 D1 侧回滚 + 审计记 `failed`（CF 调用不可回滚，见 spec §7.6）。
 */
export async function runMutation(
  req: MutationRequest,
  apply: MutationApply,
  options: RunMutationOptions = {},
): Promise<MutationResult> {
  const requestId = req.requestId ?? (options.newRequestId ?? (() => crypto.randomUUID()))()
  const now = options.now ?? (() => new Date().toISOString())

  // 1) 二次确认：缺失/空白/不匹配一律拒绝，且**先于任何 CF 调用**。
  //    fail-closed：没配 expectedConfirmToken（undefined/空白）就没有期望值，
  //    任何提交都拒绝——绝不"没配就放行"。
  const expected = req.expectedConfirmToken
  const given = req.confirmToken
  if (
    typeof expected !== 'string' ||
    expected.trim() === '' ||
    typeof given !== 'string' ||
    given.trim() === '' ||
    !constantTimeEqualStr(given, expected)
  ) {
    // 拒绝不是变更：不写审计（审计记的是"发生过变更"），直接返回。
    return { status: 'rejected', html: rejectedHtml(), requestId }
  }

  // 2) 模块执行 CF 调用（事务外：外部 HTTP 不可回滚、不进 D1 事务）。
  let outcome: MutationOutcome
  try {
    outcome = await apply({ db: req.db }, req)
  } catch {
    // CF 调用本身失败：CF 未应用，记 failed 审计（无变更需回滚）。
    const audited = await safeAudit(req.db, {
      ts: now(),
      jti: req.jti,
      account: req.account,
      action: 'mutation.apply_failed',
      target: null,
      result: 'failed',
      request_id: requestId,
    })
    return { status: 'failed', html: failedHtml(requestId), requestId, auditFailed: !audited }
  }

  const auditBase = {
    ts: now(),
    jti: req.jti,
    account: req.account,
    request_id: requestId,
  }
  // 强校验：result 只允许 'ok' | 'failed'，非法值即抛（fail-closed，不静默兜底）。
  const result = outcome.audit.result
  if (result !== 'ok' && result !== 'failed') {
    throw new Error(`invalid audit result: ${String(result)}`)
  }
  const target = outcome.audit.target === null ? null : redact(outcome.audit.target)

  // 3) D1 事务：变更 + 审计同 batch（D1 的 batch 即事务，任一失败整体回滚）。
  try {
    await req.db.batch([
      ...outcome.statements,
      auditInsertStatement(req.db, {
        ...auditBase,
        action: outcome.audit.action,
        target,
        result,
      }),
    ])
  } catch {
    // CF 已应用但 D1 未记账（spec §7.6）：记 failed 审计（带请求 ID 与 CF 响应
    // 摘要），**不反向调 CF**。这就是"CF 已应用但本地未记账"。
    // audit 表没有自由文本列，故摘要并入 target（`zone_1|cf:status=200,code=0`）。
    const audited = await safeAudit(req.db, {
      ...auditBase,
      action: outcome.audit.action,
      target: withSummary(target, outcome.cfSummary),
      result: 'failed',
    })
    // audited=false 时连这条痕迹都没留下：状态仍是 failed，但额外标记出来。
    return { status: 'failed', html: failedHtml(requestId), requestId, auditFailed: !audited }
  }

  // 4) 失效缓存（事务提交之后）。
  let auditFailed = false
  if (options.invalidateCache !== undefined) {
    try {
      await options.invalidateCache(req)
    } catch {
      // 变更已提交：缓存失效失败不回滚变更，只补记 failed 审计。
      auditFailed = !(await safeAudit(req.db, {
        ...auditBase,
        action: 'mutation.cache_invalidate_failed',
        target: null,
        result: 'failed',
      }))
    }
  }

  return { status: 'ok', html: outcome.html, requestId, auditFailed }
}

/**
 * 生成一次性二次确认 token（路由层渲染表单时调用）。
 *
 * 96 bit 随机（12 字节 base64url），足够不可猜；`compareConfirmToken` 做常量
 * 时间比较。token 本身是一次性、短窗口（`CONFIRM_TOKEN_TTL_SECONDS`）的凭据，
 * 由页面持有，不进审计、不进日志。
 */
export function newConfirmToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** 常量时间比较回传的二次确认 token 与期望值。 */
export function compareConfirmToken(given: string | undefined, expected: string | undefined): boolean {
  if (typeof given !== 'string' || typeof expected !== 'string') return false
  if (expected.trim() === '' || given.trim() === '') return false
  return constantTimeEqualStr(given, expected)
}