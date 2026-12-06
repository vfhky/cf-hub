-- 作用域、调度时间和缓存可见性不从历史权限探测结果推断。
ALTER TABLE sync_runs ADD COLUMN scope_key TEXT NOT NULL DEFAULT 'global';
ALTER TABLE sync_runs ADD COLUMN last_attempt_at TEXT;
ALTER TABLE sync_runs ADD COLUMN next_attempt_at TEXT;
ALTER TABLE zones ADD COLUMN visibility TEXT NOT NULL DEFAULT 'unknown'
  CHECK (visibility IN ('unknown', 'seen', 'unseen'));

CREATE INDEX idx_sync_scope_schedule ON sync_runs (task, scope_key, status, next_attempt_at, last_attempt_at);
CREATE INDEX idx_zones_visibility ON zones (account_id, visibility, name, zone_id);

CREATE TABLE operation_state (
  module TEXT NOT NULL,
  account_id TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  zone_id TEXT,
  operation TEXT NOT NULL CHECK (operation IN ('read', 'write')),
  result TEXT NOT NULL CHECK (result IN ('ok', 'failed')),
  kind TEXT CHECK (kind IN ('missing_scope', 'rate_limited', 'other')),
  stage TEXT CHECK (stage IN ('upstream', 'validation', 'local')),
  http_status INTEGER CHECK (http_status IS NULL OR (typeof(http_status) = 'integer' AND http_status BETWEEN 100 AND 599)),
  checked_at TEXT NOT NULL,
  PRIMARY KEY (module, account_id, scope_id, operation),
  FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, zone_id) REFERENCES zones (account_id, zone_id) ON DELETE CASCADE,
  CHECK ((zone_id IS NULL AND scope_id = '') OR (zone_id IS NOT NULL AND scope_id = zone_id)),
  CHECK (result = 'failed' OR (kind IS NULL AND stage IS NULL AND (http_status IS NULL OR http_status BETWEEN 200 AND 299)))
);
CREATE INDEX idx_operation_account ON operation_state (account_id, module, scope_id);

-- 业务变更与完整快照共享一个递增版本，普通同步页不改变它。
CREATE TABLE cache_versions (
  target TEXT NOT NULL CHECK (target IN ('zone', 'workers-domain', 'dns-records')),
  account_id TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT '',
  zone_id TEXT,
  version INTEGER NOT NULL DEFAULT 0 CHECK (typeof(version) = 'integer' AND version >= 0),
  PRIMARY KEY (target, account_id, scope_id),
  FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, zone_id) REFERENCES zones (account_id, zone_id) ON DELETE CASCADE,
  CHECK ((target = 'dns-records' AND zone_id IS NOT NULL AND scope_id = zone_id)
    OR (target IN ('zone', 'workers-domain') AND zone_id IS NULL AND scope_id = ''))
);
