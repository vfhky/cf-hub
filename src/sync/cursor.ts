/** 账号身份快照与页位置；有效旧游标的未完成多页快照必须重取当前账号。 */
export interface SyncCursorV1 {
  version: 1
  accounts: string[]
  accountIndex: number
  page: number
}
export interface SnapshotProgress {
  received: number
  total?: number
  totalPages?: number
  version?: number
}
export interface SyncCursorV2 extends Omit<SyncCursorV1, 'version'> {
  version: 2
  hadFailures: boolean
  restartReason?: 'cache_changed'
  snapshot: SnapshotProgress
}
export type SyncCursor = SyncCursorV1 | SyncCursorV2

const nonnegativeInteger = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0

export function readSyncCursor(raw: string | null): SyncCursor | null {
  let value: unknown
  try { value = JSON.parse(raw ?? '') } catch { return null }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const cursor = value as SyncCursor
  if (![1, 2].includes(cursor.version) || !Array.isArray(cursor.accounts)
    || cursor.accounts.some(id => typeof id !== 'string' || id.trim() === '' || id.trim() !== id)
    || new Set(cursor.accounts).size !== cursor.accounts.length
    || !nonnegativeInteger(cursor.accountIndex) || cursor.accountIndex > cursor.accounts.length
    || !Number.isSafeInteger(cursor.page) || cursor.page < 1
    || (cursor.accountIndex === cursor.accounts.length && cursor.page !== 1)) return null
  const position = { accounts: cursor.accounts, accountIndex: cursor.accountIndex, page: cursor.page }
  if (cursor.version === 1) return { version: 1, ...position }
  const snapshot = cursor.snapshot
  if (typeof cursor.hadFailures !== 'boolean' || (cursor.restartReason !== undefined && cursor.restartReason !== 'cache_changed')
    || typeof snapshot !== 'object' || snapshot === null
    || !nonnegativeInteger(snapshot.received)
    || (snapshot.total !== undefined && (!nonnegativeInteger(snapshot.total) || snapshot.total < snapshot.received))
    || (snapshot.totalPages !== undefined && !nonnegativeInteger(snapshot.totalPages))
    || (snapshot.version !== undefined && !nonnegativeInteger(snapshot.version))) return null
  return { version: 2, ...position, hadFailures: cursor.hadFailures,
    ...(cursor.restartReason === undefined ? {} : { restartReason: cursor.restartReason }),
    snapshot: { received: snapshot.received, ...(snapshot.total === undefined ? {} : { total: snapshot.total }),
      ...(snapshot.totalPages === undefined ? {} : { totalPages: snapshot.totalPages }),
      ...(snapshot.version === undefined ? {} : { version: snapshot.version }) } }
}

export function createSyncCursor(accounts: string[]): SyncCursorV2 {
  return { version: 2, accounts, accountIndex: 0, page: 1, hadFailures: false, snapshot: { received: 0 } }
}
export function upgradeSyncCursor(cursor: SyncCursor): SyncCursorV2 {
  return cursor.version === 2 ? cursor : { ...cursor, version: 2, page: 1, hadFailures: false, snapshot: { received: 0 } }
}
