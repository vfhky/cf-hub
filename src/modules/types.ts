/** 纯元信息与执行工厂分离；运行时资源只经窄能力注入。 */
import type { Hono } from 'hono'
import type { AppEnv } from '../app-types'
import type { ReadPrepareDb, SqlStatement } from '../db/client'
import type { Budget } from '../services/budget'
import type { MutationRequest, MutationOutcome, MutationResult } from '../services/mutation'
import type { SyncCursor } from '../sync/cursor'
import type { CfError } from '../integrations/cf/errors'
import type { CfReadRequest } from '../integrations/cf/read'
import type { SyncCacheTarget } from '../services/cache-identity'
import type { PaginationProof } from '../integrations/cf/pagination'
import type { OperationResult } from '../services/operation-state'
import type { SyncScope } from '../sync/scope'

export type ModuleHonoEnv = AppEnv
export interface RouteDef { method: 'GET' | 'POST'; path: string }
export interface ModuleManifest {
  id: string
  prefix: string
  requiresScopes: readonly string[]
  routes: readonly RouteDef[]
  auditEvents: readonly string[]
  sync?: { taskId: string; scope: 'account' | 'zone' }
  syncHistory?: { taskId: string; scope: 'account' | 'zone' }
  navigation?: { label: string; icon: string; order: number; accountRequired?: boolean }
  navigationGroup?: string
}
export interface SyncTaskDef {
  taskId: string
  cache?: SyncCacheTarget
  scope?: SyncScope
  minimumCfCalls?: number
  createCursor: () => Promise<SyncCursor>
  runPage: (accountRowId: string, page: number, budget: Budget) => Promise<SyncPageResult>
}
export interface SyncPageResult {
  status: 'page' | 'complete' | 'retry' | 'forbidden' | 'restart' | 'skipped'
  proof?: PaginationProof
  failure?: OperationResult
  httpStatus?: number | null
  statements: (SqlStatement | D1PreparedStatement)[]
  /** 完整快照守卫通过时才同批提交的成功证据。 */
  completeStatements?: (SqlStatement | D1PreparedStatement)[]
  seenIds: string[]
  nextPage: number | null
}
export type CfAccount = { rowId: string; accountId: string }
export type ModuleMutationRequest = Omit<MutationRequest, 'db'> & { minimumCfCalls?: number }
export type ModuleMutationOutcome = Omit<MutationOutcome, 'statements'> & { statements: SqlStatement[] }
export type ModuleMutationApply = (ctx: { db: ReadPrepareDb }, req: ModuleMutationRequest) => Promise<ModuleMutationOutcome>
export interface ModuleSyncDeps {
  db: ReadPrepareDb
  cfRequest: (account: CfAccount, path: string, budget: Budget, init?: RequestInit) => Promise<Response | CfError>
}
export interface ModuleRouteDeps {
  db: ReadPrepareDb
  readCf: CfReadRequest
  dnsCountPageSize: number
  cfRequest: (account: CfAccount, path: string, init?: RequestInit) => Promise<Response | CfError>
  mutate: (req: ModuleMutationRequest, apply: ModuleMutationApply) => Promise<MutationResult>
  scheduleSync?: (ctx: Pick<ExecutionContext, 'waitUntil'>, scope?: SyncScope) => Promise<'queued' | 'busy' | 'budget_insufficient' | 'deferred'>
}
export interface ModuleDefinition {
  manifest: ModuleManifest
  createRoutes: (deps: ModuleRouteDeps) => Hono<AppEnv>
  createSync?: (deps: ModuleSyncDeps, scope?: SyncScope) => SyncTaskDef
}
