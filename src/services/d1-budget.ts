import { Budget, BudgetError } from './budget'

/** 一次绑定调用扣一次额度；batch 不按内部语句数重复扣，绑定参数仍逐语句受限。 */
export function withD1Budget(db: D1Database, budget: Budget): D1Database {
  const raw = new WeakMap<object, D1PreparedStatement>()
  function consume(): void {
    if (budget.exhausted) throw new BudgetError('D1 调用预算已耗尽')
    budget.consume(1)
  }
  function wrap(statement: D1PreparedStatement): D1PreparedStatement {
    const proxy = new Proxy(statement, { get(target, property) {
      if (property === 'bind') return (...values: unknown[]) => {
        if (values.length > 100) throw new BudgetError('D1 每条语句最多绑定100个参数')
        return wrap(target.bind(...values))
      }
      const value = Reflect.get(target, property)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => { consume(); return value.apply(target, args) }
    } })
    raw.set(proxy, statement)
    return proxy
  }
  return new Proxy(db, { get(target, property) {
    if (property === 'prepare') return (sql: string) => wrap(target.prepare(sql))
    if (property === 'batch') return (statements: D1PreparedStatement[]) => {
      consume()
      return target.batch(statements.map(statement => raw.get(statement) ?? statement))
    }
    const value = Reflect.get(target, property)
    if (typeof value !== 'function') return value
    return (...args: unknown[]) => { consume(); return value.apply(target, args) }
  } })
}
