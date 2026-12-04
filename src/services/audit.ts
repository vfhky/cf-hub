/**
 * 审计写入（spec §7.6；plan Task 9）。
 *
 * `writeAudit` 是**追加写**原语：一行一条，字段为时间 / `jti` / 账号 / 动作 /
 * 目标 / 结果 / 请求 ID（与 `migrations/0001_init.sql` 的 `audit` 表一一对应）。
 *
 * 不变量：
 * - 追加写，不覆盖、不更新既有行。
 * - **不记 Token 明文、不记 Cookie、不记密码**（spec §7.6）——本模块不接收这些
 *   值，调用方传进来的也只是动作/目标/结果这类非敏感元数据。
 * - 时间由调用方给定（通常 `new Date().toISOString()`），便于与变更同事务写入时
 *   两处时间一致；缺省取当前时间。
 * - 与 D1 侧变更**同一事务**：`auditInsertStatement` 产出未执行的 prepared
 *   statement，调用方把它与变更语句一起交给 `db.batch(...)`（D1 的 batch 即
 *   事务，任一语句失败整体回滚）；`writeAudit` 是单条便捷入口（如"CF 已应用但
 *   本地未记账"时补记 `failed`），此时它自己就是一次自动提交。
 * - 失败不吞：写不进去就抛，绝不静默丢审计。
 */

import { exec, type ReadPrepareDb, type SqlStatement } from '../db/client'

/** 一条审计记录。`ts` 是 ISO-8601 UTC 字符串；可空字段用 `null`。 */
export interface AuditEntry {
  /** 时间（ISO-8601 UTC）。缺省取当前时间。 */
  ts?: string
  /** 会话 `jti`（无会话上下文时 `null`）。 */
  jti: string | null
  /** 账号 id（与账号无关的动作为 `null`）。 */
  account: string | null
  /** 动作名，如 `zone.create`、`token.decrypt_failed`。 */
  action: string
  /** 目标（zone id、域名等；无明确目标时 `null`）。 */
  target: string | null
  /** 结果：`ok` / `failed`（spec §7.6、§9）。 */
  result: string
  /** 请求 ID，用于跨日志/审计串联（spec §7.5 脱敏响应里也只出这个）。 */
  request_id: string | null
}

const INSERT_SQL = `INSERT INTO audit (ts, jti, account, action, target, result, request_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`

function toArgs(entry: AuditEntry): [string, string | null, string | null, string, string | null, string, string | null] {
  return [
    entry.ts ?? new Date().toISOString(),
    entry.jti,
    entry.account,
    entry.action,
    entry.target,
    entry.result,
    entry.request_id,
  ]
}

/**
 * 产出 `audit` 插入语句（未执行）。
 *
 * 与变更语句一起交给 `db.batch([...变更, auditInsertStatement(db, entry)])`，
 * 二者即在同一 D1 事务内写入（spec §7.6："审计写入与 D1 侧变更在同一 D1 事务内"）。
 */
export function auditInsertStatement(db: D1Database, entry: AuditEntry): D1PreparedStatement
export function auditInsertStatement(db: ReadPrepareDb, entry: AuditEntry): SqlStatement
export function auditInsertStatement(db: D1Database | ReadPrepareDb, entry: AuditEntry): D1PreparedStatement | SqlStatement {
  return db.prepare(INSERT_SQL).bind(...toArgs(entry))
}

/** 追加写一条审计（自动提交）。需与变更同事务时用 `auditInsertStatement`。 */
export async function writeAudit(db: D1Database, entry: AuditEntry): Promise<void> {
  await exec(db, INSERT_SQL, ...toArgs(entry))
}