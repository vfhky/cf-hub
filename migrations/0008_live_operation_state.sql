-- 官方资源是写入目标真相源，操作证据不依赖历史 Zone 缓存的存在。
CREATE TABLE operation_state_live (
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
  CHECK ((zone_id IS NULL AND scope_id = '') OR (zone_id IS NOT NULL AND scope_id = zone_id)),
  CHECK (result = 'failed' OR (kind IS NULL AND stage IS NULL AND (http_status IS NULL OR http_status BETWEEN 200 AND 299)))
);
INSERT INTO operation_state_live
  (module, account_id, scope_id, zone_id, operation, result, kind, stage, http_status, checked_at)
SELECT module, account_id, scope_id, zone_id, operation, result, kind, stage, http_status, checked_at
FROM operation_state;
DROP TABLE operation_state;
ALTER TABLE operation_state_live RENAME TO operation_state;
CREATE INDEX idx_operation_account ON operation_state (account_id, module, scope_id);
