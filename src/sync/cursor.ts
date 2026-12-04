/** 账号身份快照与页位置；旧数字游标或无效 JSON 只能保守重启。 */
export interface SyncCursor {
  version: 1
  accounts: string[]
  accountIndex: number
  page: number
}

export function readSyncCursor(raw: string | null): SyncCursor | null {
  let value: unknown
  try { value = JSON.parse(raw ?? '') } catch { return null }
  if (typeof value !== 'object' || value === null) return null
  const cursor = value as SyncCursor
  if (cursor.version !== 1 || !Array.isArray(cursor.accounts)
    || cursor.accounts.some(id => typeof id !== 'string' || id.trim() === '')
    || new Set(cursor.accounts).size !== cursor.accounts.length
    || !Number.isSafeInteger(cursor.accountIndex) || cursor.accountIndex < 0 || cursor.accountIndex > cursor.accounts.length
    || !Number.isSafeInteger(cursor.page) || cursor.page < 1
    || (cursor.accountIndex === cursor.accounts.length && cursor.page !== 1)) return null
  return { version: 1, accounts: cursor.accounts, accountIndex: cursor.accountIndex, page: cursor.page }
}
