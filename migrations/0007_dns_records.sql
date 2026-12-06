-- DNS 归属由账号、Zone、记录三元身份确定；缺失内容不能转换为空字符串。
CREATE TABLE dns_records (
  account_id TEXT NOT NULL,
  zone_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  content TEXT,
  ttl INTEGER NOT NULL CHECK (typeof(ttl) = 'integer' AND ttl >= 1),
  priority INTEGER,
  proxied INTEGER CHECK (proxied IN (0, 1)),
  proxiable INTEGER CHECK (proxiable IN (0, 1)),
  record_json TEXT NOT NULL CHECK (json_valid(record_json)),
  synced_at TEXT,
  PRIMARY KEY (account_id, zone_id, record_id),
  FOREIGN KEY (account_id, zone_id) REFERENCES zones (account_id, zone_id) ON DELETE CASCADE
);
CREATE INDEX idx_dns_records_list ON dns_records (account_id, zone_id, name, type, record_id);
