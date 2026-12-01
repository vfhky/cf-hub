/**
 * Subrequest 预算：显式受控资源（spec §10、C1；plan Task 10）。
 *
 * C1 是平台物理限制（免费版每请求 50 个 subrequest），不是优化项。故预算不是
 * 隐式地"撞墙才知道"，而是一个**显式对象**：同步任务开头申请（`new Budget`），
 * 每发一次 CF 请求前 `consume(1)`，`exhausted` 为真即中断。
 *
 * 档位来自配置不来自代码：`Budget` 只接受一个正整数 `limit`，生产侧由
 * `Config.SUBREQUEST_BUDGET`（wrangler `[vars]`，默认 50）传入。这里不写死 50、
 * 不按档位分叉——付费部署把配置改成 1000 即整轮跑完，`partial` 续跑逻辑仍在。
 *
 * fail-closed：非正整数档位（0/负数/小数/NaN/Infinity）一律抛错，绝不静默兜底成
 * 某个默认值——静默兜底会让"配置写错"伪装成"预算很小"，最难排查。
 */

/** 预算额度非法。消息只含固定串，不含配置值（防 A1 泄露）。 */
export class BudgetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BudgetError'
  }
}

/** 同步任务共享的 subrequest 额度。 */
export class Budget {
  readonly #limit: number
  #remaining: number

  /**
   * @param limit 本任务可用的 subrequest 上限，来自配置（`SUBREQUEST_BUDGET`）。
   * @throws {BudgetError} limit 不是正整数时。
   */
  constructor(limit: number) {
    // 只接受正整数：0/负数/小数/NaN/Infinity 都是配置错误，不静默兜底。
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new BudgetError('SUBREQUEST_BUDGET 必须为正整数')
    }
    this.#limit = limit
    this.#remaining = limit
  }

  /** 本任务的额度上限（配置值原样保留，便于诊断）。 */
  get limit(): number {
    return this.#limit
  }

  /** 剩余额度。 */
  get remaining(): number {
    return this.#remaining
  }

  /** 额度是否已用尽（remaining === 0）。 */
  get exhausted(): boolean {
    return this.#remaining === 0
  }

  /**
   * 扣减 `n` 个额度。
   *
   * 扣减后 remaining 夹到 0（不出现负数）：超额申请说明调用方预算算错了，但
   * 负数没有意义，只会让后续判断变复杂。
   *
   * @throws {BudgetError} n 不是非负整数时（负数/小数/NaN 都是调用方 bug）。
   */
  consume(n: number): void {
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new BudgetError('consume 只接受非负整数')
    }
    this.#remaining = Math.max(0, this.#remaining - n)
  }
}