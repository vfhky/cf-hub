/**
 * D1 薄封装（spec §6：裸 prepared statement，不引 ORM）。
 *
 * 只暴露两个原语：
 *   - `query<T>` 跑 SELECT 并返回结果行数组；
 *   - `exec` 跑写操作（INSERT/UPDATE/DELETE/DDL），丢弃结果。
 *
 * 参数一律走 `?` 占位符绑定，绝不字符串拼接 SQL——调用方拼 SQL 会把不可信
 * 输入（Zone 名、域名等）变成注入点。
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

/**
 * 测试接缝：内存 D1（真 SQL 语义、真事务回滚），供服务层测试注入 `MutationDeps`。
 *
 * 生产路径不用它——线上是 `env.DB`（Miniflare/workerd 的真 D1）。测试里用它而
 * 不是 `vi.spyOn(env.DB, ...)`：spy 只能模拟"抛错"，无法表达"batch 中途失败则
 * 变更整体回滚"；内存 store 让 `batch` 真正具备事务语义（任一语句失败则前面写
 * 入的一条都不留），断言的是行为而不是 mock 调用次数。
 *
 * 支持的语句形状刻意收窄到测试用得到的那几条（`accounts`/`zones`/`audit` 的
 * INSERT、全列 `SELECT`、`SELECT <列> … WHERE id = ?`、`SELECT COUNT(*)`、以及
 * `DELETE FROM <table>` 清表），不是通用 SQL 引擎。
 */
export interface MemoryDbOptions {
  /**
   * 让**第一次** `batch` 调用整体抛错：模拟"事务根本没开始"（D1 不可达）。
   * `DELETE` 等清理走 `exec`，不计入 batch 次数。
   *
   * 注意：这条路径**不经过**语句循环，故不会触发回滚分支。要测"变更已写、审计
   * 失败 → 整体回滚"，用 `failStatementAt`。
   */
  failFirstBatch?: boolean
  /**
   * 让**第一次** `batch` 调用里的第 n 条语句抛错（1 起算，如 2 = 审计那条）。
   * 前 n-1 条已经写进表，抛错后走快照恢复——用于断言"变更真的被回滚了"
   * （`zoneCount() === 0` 不是恒真，而是回滚的结果）。不指定则不失败。
   */
  failStatementAt?: number
  /**
   * 让所有 `INSERT INTO audit` 抛错：模拟"连补记的 failed 审计都写不进"。
   * 用于断言管线**不静默**（`auditFailed` 标记 + `console.error`）。
   */
  failAuditWrites?: boolean
}

interface MemoryTable {
  rows: Record<string, SqlValue>[]
  columns: string[]
}

export interface MemoryDb extends D1Database {
  /** 建测试用表（等价于迁移建表）。测试开始处调用一次。 */
  defineSchema(): void
}

export function createMemoryDb(options: MemoryDbOptions = {}): MemoryDb {
  const tables = new Map<string, MemoryTable>()
  let batchCalls = 0

  function table(name: string, columns: string[]): MemoryTable {
    let t = tables.get(name)
    if (t === undefined) {
      t = { rows: [], columns }
      tables.set(name, t)
    }
    return t
  }

  /** 表结构（测试开始处调用，等价于迁移建表）。 */
  function define(name: string, columns: string[]): void {
    tables.set(name, { rows: [], columns })
  }

  /** 建测试用表（等价于迁移建表）。 */
  function defineSchema(): void {
    define('accounts', ['id', 'name', 'cf_account_id', 'token_cipher', 'nonce', 'scopes', 'scopes_probed_at'])
    // 与 migrations/0001_init.sql 的 zones 同列（Task 12 起模块会写全列）。
    define('zones', [
      'account_id',
      'zone_id',
      'name',
      'status',
      'ns_delegation',
      'assigned_ns',
      'expires_at',
      'custom_domain_count',
      'synced_at',
    ])
    define('audit', ['ts', 'jti', 'account', 'action', 'target', 'result', 'request_id'])
    // sync_runs：同步任务的审计行 + 全局锁行（Task 10 起 runSync 会写）。
    define('sync_runs', ['id', 'task', 'status', 'cursor', 'started_at', 'finished_at'])
  }

  function runOne(sql: string, args: SqlValue[]): SqlValue[][] {
    const text = sql.replace(/\s+/g, ' ').trim()
    const insert = /^INSERT INTO (\w+) \(([^)]+)\) VALUES \(([^)]+)\)$/i.exec(text)
    if (insert !== null) {
      const [, name, colsRaw, valsRaw] = insert
      const cols = colsRaw!.split(',').map((c) => c.trim())
      // VALUES 里只允许 `?` 占位符：调用方拼字面量就是注入面，测试也不放过。
      const placeholders = valsRaw!.split(',').map((v) => v.trim())
      if (placeholders.some((p) => p !== '?')) {
        throw new Error(`memory-db 只支持 ? 占位符: ${text}`)
      }
      if (cols.length !== args.length) {
        throw new Error(`memory-db 参数个数不符: ${text}`)
      }
      // 审计写失败接缝：模拟"连补记的 failed 审计都写不进"。
      if (options.failAuditWrites === true && /^audit$/i.test(name!)) {
        throw new Error('D1 audit write failed')
      }
      const t = table(name!, cols)
      const row: Record<string, SqlValue> = {}
      cols.forEach((c, i) => {
        row[c] = args[i] ?? null
      })
      t.rows.push(row)
      return []
    }
    const del = /^DELETE FROM (\w+)$/i.exec(text)
    if (del !== null) {
      const t = tables.get(del[1]!)
      if (t === undefined) throw new Error(`memory-db 未定义的表: ${del[1]}`)
      t.rows.length = 0
      return []
    }
    // DELETE FROM <表> WHERE <列> = ?（单条件）：测试清某一行（如释放全局锁）。
    const delWhere = /^DELETE FROM (\w+) WHERE (\w+) = \?$/i.exec(text)
    if (delWhere !== null) {
      const t = tables.get(delWhere[1]!)
      if (t === undefined) throw new Error(`memory-db 未定义的表: ${delWhere[1]}`)
      const whereCol = delWhere[2]!
      const whereValue = args[0] ?? null
      t.rows = t.rows.filter((row) => row[whereCol] !== whereValue)
      return []
    }
    // UPDATE <表> SET <列> = ?[, <列> = ?] WHERE <列> = ?（单条件、? 占位符）。
    // 同样只支持这一个形状：测试用它改一行（如换掉密文），不是通用 SQL 引擎。
    const update = /^UPDATE (\w+) SET ([A-Za-z0-9_, =?]+) WHERE (\w+) = \?$/i.exec(text)
    if (update !== null) {
      const t = tables.get(update[1]!)
      if (t === undefined) throw new Error(`memory-db 未定义的表: ${update[1]}`)
      const sets = update[2]!.split(',').map((s) => s.trim())
      const cols = sets.map((s) => /^(\w+) = \?$/.exec(s)![1]!)
      const whereCol = update[3]!
      // 绑定参数顺序：先 SET 的值，最后才是 WHERE 的值。
      const whereValue = args[args.length - 1] ?? null
      for (const row of t.rows) {
        if (row[whereCol] !== whereValue) continue
        cols.forEach((c, i) => {
          row[c] = args[i] ?? null
        })
      }
      return []
    }
    const count = /^SELECT COUNT\(\*\)(?: AS (\w+))? FROM (\w+)$/i.exec(text)
    if (count !== null) {
      const t = tables.get(count[2]!)
      if (t === undefined) throw new Error(`memory-db 未定义的表: ${count[2]}`)
      countCol = count[1] ?? 'n'
      return [[t.rows.length]]
    }
    // SELECT（测试用来读回整行做断言），可选 `WHERE id = ?` 单条件过滤。
    // 只支持这一个条件形状：调用方拼更复杂的 WHERE 就该去用真 D1，而不是扩这个引擎。
    const select = /^SELECT ([A-Za-z0-9_, ]+) FROM (\w+)(?: WHERE (\w+) = \?)?$/i.exec(text)
    if (select !== null) {
      const cols = select[1]!.split(',').map((c) => c.trim())
      const t = tables.get(select[2]!)
      if (t === undefined) throw new Error(`memory-db 未定义的表: ${select[2]}`)
      const whereCol = select[3]
      const rows =
        whereCol === undefined
          ? t.rows
          : t.rows.filter((row) => row[whereCol] === (args[0] ?? null))
      return rows.map((row) => cols.map((c) => row[c] ?? null))
    }
    throw new Error(`memory-db 不支持的语句: ${text}`)
  }

  /** 把列值数组映射成按列名索引的行对象（供 `query<T>` 断言用）。 */
  function project(cols: string[], rows: SqlValue[][]): Record<string, SqlValue>[] {
    return rows.map((r) => {
      const obj: Record<string, SqlValue> = {}
      cols.forEach((c, i) => {
        obj[c] = r[i] ?? null
      })
      return obj
    })
  }

  /** 最近一次 COUNT 查询的列名（`SELECT COUNT(*) AS n` → `n`）。 */
  let countCol = 'n'

  function statement(sql: string, args: SqlValue[]): D1PreparedStatement {
    const stmt = {
      bind(...values: unknown[]): D1PreparedStatement {
        return statement(sql, values as SqlValue[])
      },
      async run(): Promise<D1Result> {
        runOne(sql, args)
        return { success: true, meta: {} as D1Meta & Record<string, unknown>, results: [] }
      },
      async all<T>(): Promise<D1Result<T>> {
        const rows = runOne(sql, args)
        let results: Record<string, SqlValue>[]
        if (/COUNT\(\*\)/i.test(sql)) {
          results = project([countCol], rows)
        } else {
          const cols = /^SELECT ([A-Za-z0-9_, ]+) FROM/i.exec(sql.replace(/\s+/g, ' ').trim())
          results = cols === null ? [] : project(cols[1]!.split(',').map((c) => c.trim()), rows)
        }
        return { success: true, meta: {} as D1Meta & Record<string, unknown>, results: results as T[] }
      },
    }
    return stmt as unknown as D1PreparedStatement
  }

  const db = {
    prepare(sql: string): D1PreparedStatement {
      return statement(sql, [])
    },
    defineSchema,
    async batch<T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      batchCalls += 1
      if (options.failFirstBatch === true && batchCalls === 1) throw new Error('D1 unavailable')
      // 事务语义：先在副本上逐条应用，全部成功才提交；中途失败则一条都不留。
      const snapshot = new Map<string, MemoryTable>()
      for (const [k, v] of tables) snapshot.set(k, { columns: v.columns, rows: [...v.rows] })
      // 只在第一次 batch 生效；未指定 failStatementAt 则默认不失败。
      const failAt = batchCalls === 1 ? options.failStatementAt : undefined
      try {
        let i = 0
        for (const s of statements) {
          i += 1
          if (failAt === i) throw new Error('D1 statement failed')
          await (s as unknown as { run(): Promise<unknown> }).run()
        }
      } catch (err) {
        tables.clear()
        for (const [k, v] of snapshot) tables.set(k, v)
        throw err
      }
      return []
    },
    async exec(sql: string): Promise<D1ExecResult> {
      // 走 prepare().run()：带 ? 占位符的语句才能拿到 bind 的参数。
      await statement(sql, []).run()
      return { count: 0, duration: 0 }
    },
  }
  return db as unknown as MemoryDb
}