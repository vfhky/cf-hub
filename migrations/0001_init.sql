-- cf-hub 初始 schema（spec §11）。
--
-- 6 张表：accounts / zones / worker_domains / audit / sessions / sync_runs。
-- 约定：
--   * 时间统一用 ISO-8601 UTC 字符串（D1 无原生时间类型，字符串可排序、可读）。
--   * Token 只存密文与 nonce（token_cipher / nonce），仓库与库里都无明文。
--   * 会话存 D1 不存 KV（spec §7.3、§11）；KV 仅限流计数。
--   * zones 不含激活进度字段（spec §2、§11）。
--   * sync_runs 带游标，供预算耗尽后续跑（spec §10）。

CREATE TABLE IF NOT EXISTS accounts (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  cf_account_id     TEXT NOT NULL,
  token_cipher      TEXT NOT NULL,
  nonce             TEXT NOT NULL,
  scopes            TEXT,
  scopes_probed_at  TEXT
);

CREATE TABLE IF NOT EXISTS zones (
  account_id           TEXT NOT NULL,
  zone_id              TEXT NOT NULL,
  name                 TEXT NOT NULL,
  status               TEXT NOT NULL,
  ns_delegation        TEXT,
  assigned_ns          TEXT,
  expires_at           TEXT,
  custom_domain_count  INTEGER NOT NULL DEFAULT 0,
  synced_at            TEXT,
  PRIMARY KEY (account_id, zone_id),
  FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS worker_domains (
  account_id   TEXT NOT NULL,
  domain       TEXT NOT NULL,
  worker_name  TEXT NOT NULL,
  zone         TEXT,
  status       TEXT NOT NULL,
  synced_at    TEXT,
  PRIMARY KEY (account_id, domain),
  FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audit (
  ts           TEXT NOT NULL,
  jti          TEXT,
  account      TEXT,
  action       TEXT NOT NULL,
  target       TEXT,
  result       TEXT NOT NULL,
  request_id   TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  jti          TEXT PRIMARY KEY,
  sub          TEXT NOT NULL,
  issued_at    TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  revoked      INTEGER NOT NULL DEFAULT 0,
  ver          INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id           TEXT PRIMARY KEY,
  task         TEXT NOT NULL,
  status       TEXT NOT NULL,
  cursor       TEXT,
  started_at   TEXT,
  finished_at  TEXT
);

CREATE INDEX IF NOT EXISTS idx_zones_account ON zones (account_id);
CREATE INDEX IF NOT EXISTS idx_worker_domains_account ON worker_domains (account_id);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit (ts);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS idx_sync_runs_task_status ON sync_runs (task, status);