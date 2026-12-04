/** 只控制真实 D1 读结果的交付时序，不替代 SQL 或事务执行。 */
export function interceptD1Reads(
  db: D1Database,
  afterRead: (sql: string) => Promise<void>,
): D1Database {
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>()
  function wrap(statement: D1PreparedStatement, sql: string): D1PreparedStatement {
    const wrapped = new Proxy(statement, {
      get(target, property) {
        if (property === 'bind') {
          return (...values: unknown[]) => wrap(target.bind(...values), sql)
        }
        if (property === 'all') {
          return async () => {
            const result = await target.all()
            await afterRead(sql)
            return result
          }
        }
        const value = Reflect.get(target, property)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    originals.set(wrapped, statement)
    return wrapped
  }
  return new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') return (sql: string) => wrap(target.prepare(sql), sql)
      if (property === 'batch') {
        return (statements: D1PreparedStatement[]) =>
          target.batch(statements.map(statement => originals.get(statement) ?? statement))
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void
  const promise = new Promise<void>(resolve => { open = resolve })
  return { promise, open }
}
