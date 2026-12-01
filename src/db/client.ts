/**
 * D1 薄封装（spec §6：裸 prepared statement，不引 ORM）。
 *
 * 只暴露两个原语：
 *   - `query<T>` 跑 SELECT 并返回结果行数组；
 *   - `exec` 跑写操作（INSERT/UPDATE/DELETE/DDL），丢弃结果。
 *
 * 参数一律走 `?` 占位符绑定，绝不字符串拼接 SQL——调用方拼 SQL 会把不可信
 * 输入（Zone 名、域名等）变成注入点。
 *
 * **测试接缝不在这里**：服务层测试用的内存 D1（约 170 行的假 SQL 引擎）在
 * `test/helpers/memory-db.ts`。它只有测试用得到，放在 `src/` 会被打进 Worker 包
 * （Task 15 移出）。
 */

/** 绑定参数类型：D1 只接受可存储的标量。 */
export type SqlValue = string | number | null

/** 跑查询，返回结果行。 */
export async function query<T = Record<string, unknown>>(
  db: D1Database,
  sql: string,
  ...args: SqlValue[]
): Promise<T[]> {
  const stmt = args.length > 0 ? db.prepare(sql).bind(...args) : db.prepare(sql)
  const result = await stmt.all<T>()
  return result.results
}

/** 跑写操作，丢弃结果。 */
export async function exec(
  db: D1Database,
  sql: string,
  ...args: SqlValue[]
): Promise<void> {
  const stmt = args.length > 0 ? db.prepare(sql).bind(...args) : db.prepare(sql)
  await stmt.run()
}
