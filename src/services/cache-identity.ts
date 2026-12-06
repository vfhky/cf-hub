/** 缓存身份白名单；业务写入和同步使用同一作用域及递增版本。 */
import { query, statement, type ReadPrepareDb, type SqlStatement } from '../db/client'
import { encodeSyncScope } from '../sync/scope'

export const CACHE_TARGETS = {
  zone: { table: 'zones', id: 'zone_id' },
  'workers-domain': { table: 'worker_domains', id: 'domain_id' },
  'dns-records': { table: 'dns_records', id: 'record_id' },
} as const
export type SyncCacheTarget = keyof typeof CACHE_TARGETS
export interface CacheScope {
  target: SyncCacheTarget
  accountId: string
  zoneId?: string
}

export function cacheScopeId(scope: CacheScope): string {
  encodeSyncScope({ accountId: scope.accountId, zoneId: scope.zoneId })
  if (!scope.accountId || !Object.hasOwn(CACHE_TARGETS, scope.target)
    || (scope.target === 'dns-records' ? scope.zoneId === undefined : scope.zoneId !== undefined)) throw new Error('无效缓存作用域')
  return scope.zoneId ?? ''
}

export async function getCacheVersion(db: D1Database | ReadPrepareDb, scope: CacheScope): Promise<number> {
  const scopeId = cacheScopeId(scope)
  const rows = await query<{ version: number }>(db,
    'SELECT version FROM cache_versions WHERE target = ? AND account_id = ? AND scope_id = ?',
    scope.target, scope.accountId, scopeId)
  return rows[0]?.version ?? 0
}

export class CacheChangedError extends Error {
  constructor() { super('资源已变更，重新同步') }
}

/** 与缓存写入同 batch 执行；前置读取不替代此最终守卫。 */
export function cacheVersionGuard(scope: CacheScope, expected: number): SqlStatement {
  const scopeId = cacheScopeId(scope)
  if (!Number.isSafeInteger(expected) || expected < 0) throw new Error('无效缓存版本')
  return statement(`SELECT CASE WHEN COALESCE((SELECT version FROM cache_versions
    WHERE target = ? AND account_id = ? AND scope_id = ?), 0) = ?
    THEN 1 ELSE json('invalid cache version') END`).bind(scope.target, scope.accountId, scopeId, expected)
}

export function incrementCacheVersion(scope: CacheScope): SqlStatement {
  const scopeId = cacheScopeId(scope)
  return statement(`INSERT INTO cache_versions (target, account_id, scope_id, zone_id, version)
    VALUES (?, ?, ?, ?, 1) ON CONFLICT(target, account_id, scope_id)
    DO UPDATE SET version = cache_versions.version + 1`)
    .bind(scope.target, scope.accountId, scopeId, scope.zoneId ?? null)
}
