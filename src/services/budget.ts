/**
 * Subrequest 预算：显式受控资源（spec §10、C1；plan Task 10）。
 *
 * 额度由调用级装配传入，CF 唯一出口在每次 HTTP 请求前扣减。
 * 不把 CF HTTP 预算当作 D1 调用或线上运行成本的完整预算。
 *
 * 档位来自配置不来自代码：`Budget` 只接受一个正整数 `limit`，生产侧由
 * `Config.SUBREQUEST_BUDGET` 传入；额度调大不保证一轮能同步全部资源。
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
   * 超额申请在发请求前拒绝，剩余额度不变。
   *
   * @throws {BudgetError} n 非法或超过剩余额度。
   */
  consume(n: number): void {
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new BudgetError('consume 只接受非负整数')
    }
    if (n > this.#remaining) throw new BudgetError('CF 请求预算已耗尽')
    this.#remaining -= n
  }
}