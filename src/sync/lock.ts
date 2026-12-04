/** 全局租约与任务审计分离；只有当前拥有者能提交进度或释放锁。 */
export const GLOBAL_LOCK_ROW_ID = 'lock:global'
export const LOCK_STALE_AFTER_SECONDS = 15 * 60

export class LockError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LockError'
  }
}

function assertOwner(owner: string): void {
  if (typeof owner !== 'string' || owner.trim() === '') throw new LockError('owner 不能为空')
}

export async function acquireLock(
  db: D1Database,
  owner: string,
  now = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  assertOwner(owner)
  const result = await db.prepare(`
    INSERT INTO sync_locks (name, owner, expires_at) VALUES (?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
    WHERE sync_locks.expires_at <= ?
    RETURNING owner
  `).bind(GLOBAL_LOCK_ROW_ID, owner, now + LOCK_STALE_AFTER_SECONDS, now).all()
  return result.results.length === 1
}

export async function releaseLock(db: D1Database, owner: string): Promise<void> {
  assertOwner(owner)
  await db.prepare('DELETE FROM sync_locks WHERE name = ? AND owner = ?')
    .bind(GLOBAL_LOCK_ROW_ID, owner).run()
}

/** 资格断言与变更在同一事务；断言失败必须使整个 batch 回滚，不能只跳过状态更新。 */
export async function commitWithLock(
  db: D1Database,
  owner: string,
  statements: D1PreparedStatement[],
): Promise<void> {
  assertOwner(owner)
  const now = Math.floor(Date.now() / 1000)
  await db.batch([
    db.prepare(`SELECT CASE WHEN EXISTS (
      SELECT 1 FROM sync_locks WHERE name = ? AND owner = ? AND expires_at > ?
    ) THEN 1 ELSE json('invalid sync lease') END`).bind(GLOBAL_LOCK_ROW_ID, owner, now),
    ...statements,
    db.prepare('UPDATE sync_locks SET expires_at = ? WHERE name = ? AND owner = ?')
      .bind(now + LOCK_STALE_AFTER_SECONDS, GLOBAL_LOCK_ROW_ID, owner),
  ])
}
