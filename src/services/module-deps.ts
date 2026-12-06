/** 模块能力的服务层装配；模块不持有真实D1句柄或加密密钥。 */
import { compileStatement, createReadPrepareDb } from '../db/client'
import { cfRequestResult } from '../integrations/cf/client'
import type { ModuleDefinition, ModuleRouteDeps, ModuleSyncDeps } from '../modules/types'
import { BudgetError, type Budget } from './budget'
import { runMutation } from './mutation'
import { runSync } from '../sync/runner'
import { acquireLock, releaseLock } from '../sync/lock'
import { assertSyncScope } from '../sync/scope'
import { readActiveSyncRun } from '../sync/run-state'
import { SYNC_LIMITS, DEFAULT_LIVE_READ_LIMITS, type Config } from '../config'
import { createCfReadRequest } from '../integrations/cf/read'

export function createModuleSyncDeps(db: D1Database, key: CryptoKey): ModuleSyncDeps {
  return {
    db: createReadPrepareDb(db),
    cfRequest: (account, path, budget, init) => cfRequestResult(db, key, account, path, budget, init),
  }
}

export function createLiveReadDeps(db: D1Database, key: CryptoKey, budget: Budget,
  limits: Pick<Config, 'CF_READ_TIMEOUT_MS' | 'DNS_COUNT_PAGE_SIZE'>): Pick<ModuleRouteDeps, 'db' | 'readCf' | 'dnsCountPageSize'> {
  return {
    db: createReadPrepareDb(db),
    readCf: createCfReadRequest((account, path, init) => cfRequestResult(db, key, account, path, budget, init), limits.CF_READ_TIMEOUT_MS),
    dnsCountPageSize: limits.DNS_COUNT_PAGE_SIZE,
  }
}

export function createModuleRouteDeps(db: D1Database, key: CryptoKey, budget: Budget, d1Budget: Budget, definition: ModuleDefinition,
  limits: Pick<Config, 'CF_READ_TIMEOUT_MS' | 'DNS_COUNT_PAGE_SIZE'> = DEFAULT_LIVE_READ_LIMITS): ModuleRouteDeps {
  const syncDeps = createModuleSyncDeps(db, key)
  const { createSync } = definition
  const sync = definition.manifest.sync
  return {
    ...createLiveReadDeps(db, key, budget, limits),
    cfRequest: (account, path, init) => syncDeps.cfRequest(account, path, budget, init),
    mutate: (req, apply) => runMutation({ ...req, db }, async () => {
      if (req.minimumCfCalls !== undefined && (!Number.isSafeInteger(req.minimumCfCalls) || req.minimumCfCalls < 1
        || budget.remaining < req.minimumCfCalls)) throw new BudgetError('CF请求预算不足')
      const outcome = await apply({ db: syncDeps.db }, req)
      return { ...outcome, statements: outcome.statements.map(value => compileStatement(db, value)) }
    }),
    scheduleSync: sync === undefined || createSync === undefined ? undefined : async (ctx, scope = {}) => {
      if (d1Budget.remaining < SYNC_LIMITS.startD1 + SYNC_LIMITS.pageD1 + SYNC_LIMITS.finishD1 + SYNC_LIMITS.manualResponseD1) return 'budget_insufficient'
      await assertSyncScope(db, scope, sync.scope === 'zone')
      const task = createSync(syncDeps, scope)
      if (budget.remaining < (task.minimumCfCalls ?? 1)) return 'budget_insufficient'
      const lockOwner = crypto.randomUUID()
      if (!await acquireLock(db, lockOwner)) return 'busy'
      let queued = false
      try {
        const active = await readActiveSyncRun(db, task.taskId, scope)
        if (active?.next_attempt_at && active.next_attempt_at > new Date().toISOString()) return 'deferred'
        ctx.waitUntil(runSync(db, ctx, { task, budget, d1Budget, lockOwner }))
        queued = true
        return 'queued'
      } finally {
        if (!queued) await releaseLock(db, lockOwner)
      }
    },
  }
}
