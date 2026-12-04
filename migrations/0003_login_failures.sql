-- 权威登录失败状态仅保存 IP 摘要，不保存原始 IP 或凭据。
CREATE TABLE IF NOT EXISTS login_failures (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  window_started_at INTEGER NOT NULL,
  blocked_until INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS login_failures_window ON login_failures (window_started_at);
