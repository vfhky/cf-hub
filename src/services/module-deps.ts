/** 模块能力的服务层装配；模块不持有真实D1句柄或加密密钥。 */
import { compileStatement, createReadPrepareDb } from '../db/client'
import { cfRequestResult } from '../integrations/cf/client'
import type { ModuleDefinition, ModuleRouteDeps, ModuleSyncDeps } from '../modules/types'
import type { Budget } from './budget'
import { runMutation } from './mutation'
import { runSync } from '../sync/runner'
import { acquireLock } from '../sync/lock'

/** 手动同步需预留锁、后台页/终态与响应页面读取额度。 */
const MANUAL_SYNC_D1_MINIMUM = 10

export function createModuleSyncDeps(db: D1Database, key: CryptoKey): ModuleSyncDeps {
  return {
    db: createReadPrepareDb(db),
    cfRequest: (account, path, budget, init) => cfRequestResult(db, key, account, path, budget, init),
  }
}

export function createModuleRouteDeps(db: D1Database, key: CryptoKey, budget: Budget, d1Budget: Budget, definition: ModuleDefinition): ModuleRouteDeps {
  const syncDeps = createModuleSyncDeps(db, key)
  return {
    db: syncDeps.db,
    cfRequest: (account, path, init) => syncDeps.cfRequest(account, path, budget, init),
    mutate: (req, apply) => runMutation({ ...req, db }, async () => {
      const outcome = await apply({ db: syncDeps.db }, req)
      return { ...outcome, statements: outcome.statements.map(value => compileStatement(db, value)) }
    }),
    scheduleSync: async ctx => {
      if (d1Budget.remaining < MANUAL_SYNC_D1_MINIMUM) return 'budget_insufficient'
      const task = definition.createSync(syncDeps)
      const lockOwner = crypto.randomUUID()
      if (!await acquireLock(db, lockOwner)) return 'busy'
      ctx.waitUntil(runSync(db, ctx, { task, budget, d1Budget, lockOwner }))
      return 'queued'
    },
  }
}
