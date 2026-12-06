/** D1 查询/执行原语，以及供模块构造待提交 SQL 描述的窄能力适配。 */

/** 绑定参数类型：D1 只接受可存储的标量。 */
export type SqlValue = string | number | null

/** 不持有D1句柄或执行方法的待提交语句。 */
export interface SqlStatement {
  readonly kind: 'sql-statement'
  readonly sql: string
  readonly bindings: readonly SqlValue[]
  bind(...args: SqlValue[]): SqlStatement
}
export interface ReadPrepareDb {
  read<T = Record<string, unknown>>(sql: string, ...args: SqlValue[]): Promise<T[]>
  prepare(sql: string): SqlStatement
}

export function statement(sql: string, args: SqlValue[] = []): SqlStatement {
  return Object.freeze({ kind: 'sql-statement' as const, sql, bindings: Object.freeze(args), bind: (...values: SqlValue[]) => statement(sql, values) })
}

/** 仅允许单条SELECT；写语句只构造描述，实际执行由提交服务负责。 */
export function createReadPrepareDb(db: D1Database): ReadPrepareDb {
  return Object.freeze({
    read: async <T>(sql: string, ...args: SqlValue[]): Promise<T[]> => {
      if (!/^\s*SELECT\b/i.test(sql) || sql.includes(';')) throw new Error('只读查询不允许此语句')
      return query<T>(db, sql, ...args)
    },
    prepare: (sql: string) => statement(sql),
  })
}

/** 仅提交服务把描述转换成真实D1语句；原生语句保留核心服务兼容性。 */
export function compileStatement(db: D1Database, value: SqlStatement | D1PreparedStatement): D1PreparedStatement {
  if ('kind' in value && value.kind === 'sql-statement') return db.prepare(value.sql).bind(...value.bindings)
  return value as D1PreparedStatement
}

/** 跑查询，返回结果行。 */
export async function query<T = Record<string, unknown>>(
  db: D1Database | ReadPrepareDb,
  sql: string,
  ...args: SqlValue[]
): Promise<T[]> {
  if ('read' in db) return db.read<T>(sql, ...args)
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
