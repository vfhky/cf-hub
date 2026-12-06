/** 列和原始JSON来自同一响应；模块只构造语句，提交由业务服务执行。 */
import type { ReadPrepareDb, SqlStatement } from '../../db/client'
import type { DnsRecord } from './schema'

export function dnsRecordStatement(db: ReadPrepareDb, accountId: string, zoneId: string, record: DnsRecord, syncedAt: string): SqlStatement {
  return db.prepare(`INSERT INTO dns_records
    (account_id, zone_id, record_id, type, name, content, ttl, priority, proxied, proxiable, record_json, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, zone_id, record_id) DO UPDATE SET
      type = excluded.type, name = excluded.name, content = excluded.content, ttl = excluded.ttl,
      priority = excluded.priority, proxied = excluded.proxied, proxiable = excluded.proxiable,
      record_json = excluded.record_json, synced_at = excluded.synced_at`)
    .bind(accountId, zoneId, record.id, record.type, record.name, record.content, record.ttl, record.priority,
      record.proxied === null ? null : Number(record.proxied), record.proxiable === null ? null : Number(record.proxiable),
      JSON.stringify(record.raw), syncedAt)
}
