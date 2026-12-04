-- 旧行保留原值；未知暂停状态和 Domain ID 不通过猜测回填。
ALTER TABLE zones ADD COLUMN paused INTEGER;
ALTER TABLE worker_domains ADD COLUMN domain_id TEXT;
