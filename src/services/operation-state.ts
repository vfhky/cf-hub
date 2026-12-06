/** 操作状态只记录作用域和有界元数据，不能承载凭据、DNS 内容或响应原文。 */
import { query, statement, type ReadPrepareDb, type SqlStatement } from '../db/client'
import type { CfErrorKind } from '../integrations/cf/errors'
import { encodeSyncScope } from '../sync/scope'

export interface OperationScope {
  module: string
  accountId: string
  zoneId?: string
  operation: 'read' | 'write'
}
export interface OperationResult {
  result: 'ok' | 'failed'
  kind?: CfErrorKind
  stage?: 'upstream' | 'validation' | 'local'
  httpStatus?: number | null
  checkedAt: string
}
export interface OperationState {
  module: string
  account_id: string
  scope_id: string
  zone_id: string | null
  operation: 'read' | 'write'
  result: 'ok' | 'failed'
  kind: CfErrorKind | null
  stage: 'upstream' | 'validation' | 'local' | null
  http_status: number | null
  checked_at: string
}

export function operationStateStatement(scope: OperationScope, result: OperationResult): SqlStatement {
  encodeSyncScope({ accountId: scope.accountId, zoneId: scope.zoneId })
  const status = result.httpStatus ?? null
  if (!scope.accountId || !scope.module || !['read', 'write'].includes(scope.operation)
    || !['ok', 'failed'].includes(result.result) || !result.checkedAt
    || (result.kind !== undefined && !['missing_scope', 'rate_limited', 'other'].includes(result.kind))
    || (result.stage !== undefined && !['upstream', 'validation', 'local'].includes(result.stage))
    || (status !== null && (!Number.isSafeInteger(status) || status < 100 || status > 599))
    || (result.result === 'ok' && (result.kind !== undefined || result.stage !== undefined || (status !== null && (status < 200 || status > 299))))) {
    throw new Error('无效操作状态')
  }
  return statement(`INSERT INTO operation_state
    (module, account_id, scope_id, zone_id, operation, result, kind, stage, http_status, checked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(module, account_id, scope_id, operation) DO UPDATE SET result = excluded.result,
    kind = excluded.kind, stage = excluded.stage, http_status = excluded.http_status, checked_at = excluded.checked_at`)
    .bind(scope.module, scope.accountId, scope.zoneId ?? '', scope.zoneId ?? null, scope.operation,
      result.result, result.kind ?? null, result.stage ?? null, status, result.checkedAt)
}

export function readOperationStates(db: D1Database | ReadPrepareDb, accountId?: string): Promise<OperationState[]> {
  const sql = 'SELECT module, account_id, scope_id, zone_id, operation, result, kind, stage, http_status, checked_at FROM operation_state'
  return accountId === undefined
    ? query<OperationState>(db, `${sql} ORDER BY account_id, module, scope_id, operation`)
    : query<OperationState>(db, `${sql} WHERE account_id = ? ORDER BY module, scope_id, operation`, accountId)
}
