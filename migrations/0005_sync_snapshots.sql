-- 锁与任务审计分离；旧内部锁不是任务进度，不参与恢复。
CREATE TABLE IF NOT EXISTS sync_locks (
  name TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_seen (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  PRIMARY KEY (run_id, account_id, resource_id),
  FOREIGN KEY (run_id) REFERENCES sync_runs (id) ON DELETE CASCADE,
  FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE CASCADE
);

DELETE FROM sync_runs WHERE id = 'lock:global';
