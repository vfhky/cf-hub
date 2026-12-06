import type { CfErrorKind } from './errors'
import { query, type ReadPrepareDb, type SqlStatement } from '../../db/client'

/** 能力记账标签，不是 Token 权限组 ID；读写调用的证据不得混用。 */
export const CF_SCOPES = {
  zone: { read: ['Zone:Read'], write: ['Zone:Write'] },
  workersDomain: { read: ['Workers Metadata:Read'], write: ['Workers Scripts:Write'] },
  dns: { read: ['DNS:Read'], write: ['DNS:Write'] },
} as const
export type ScopeOperation = 'read' | 'write'
export const MISSING_SCOPE_PREFIX = 'missing:'
export const missingScopeEntry = (scope: string): string => `${MISSING_SCOPE_PREFIX}${scope}`

export function parseScopes(raw: string | null): string[] {
  return raw?.split(',').map(value => value.trim()).filter(Boolean) ?? []
}

export function computeScopeResult(current: string | null, scopes: readonly string[], kind: CfErrorKind | 'ok'): string | null {
  const entries = parseScopes(current)
  const mine = new Set(scopes.map(missingScopeEntry))
  const retained = entries.filter(entry => !mine.has(entry))
  const next = kind === 'missing_scope' ? [...retained, ...mine] : kind === 'ok' ? retained : entries
  return next.length === 0 ? null : next.join(',')
}

/** 产出待提交语句；业务变更与审计由 MutationService 提交。 */
export function prepareScopeResult(db: D1Database, rowId: string, scopes: readonly string[], kind: CfErrorKind | 'ok', probedAt: string): Promise<D1PreparedStatement>
export function prepareScopeResult(db: ReadPrepareDb, rowId: string, scopes: readonly string[], kind: CfErrorKind | 'ok', probedAt: string): Promise<SqlStatement>
export async function prepareScopeResult(
  db: D1Database | ReadPrepareDb, rowId: string, scopes: readonly string[], kind: CfErrorKind | 'ok', probedAt: string,
): Promise<D1PreparedStatement | SqlStatement> {
  const rows = await query<{ scopes: string | null }>(db, 'SELECT scopes FROM accounts WHERE id = ?', rowId)
  return db.prepare(`UPDATE accounts SET scopes = ?,
    scopes_probed_at = CASE WHEN ? = 'ok' THEN ? ELSE scopes_probed_at END WHERE id = ?`)
    .bind(computeScopeResult(rows[0]?.scopes ?? null, scopes, kind), kind, probedAt, rowId)
}

export function capabilityNote(scopes: string | null, probedAt: string | null, relevantScopes?: readonly string[]): string {
  const missing = parseScopes(scopes).filter(entry => entry.startsWith(MISSING_SCOPE_PREFIX)
    && (relevantScopes === undefined || relevantScopes.includes(entry.slice(MISSING_SCOPE_PREFIX.length))))
  if (missing.length > 0) return `该账号 Token 缺 ${missing.map(entry => entry.slice(MISSING_SCOPE_PREFIX.length)).join('、')}，已跳过`
  return !probedAt ? '权限未验证' : '已验证部分调用，权限未全面验证'
}
