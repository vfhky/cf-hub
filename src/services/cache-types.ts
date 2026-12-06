/** 缓存展示行的公共契约；页面不依赖路由实现。 */
export interface AccountRow {
  id: string
  name: string
  cf_account_id: string
  scopes: string | null
  scopes_probed_at: string | null
}
export type AccountOption = Pick<AccountRow, 'id' | 'name'>
export type ZoneVisibility = 'unknown' | 'seen' | 'unseen'
export interface ZoneRow {
  visibility?: ZoneVisibility
  account_id: string
  zone_id: string
  name: string
  status: string
  paused: number | null
  assigned_ns: string | null
}
export interface DnsRecordRow {
  account_id: string
  zone_id: string
  record_id: string
  type: string
  name: string
  content: string | null
  ttl: number
  priority: number | null
  proxied: number | null
  proxiable: number | null
  record_json: string
  synced_at: string | null
}
export interface WorkerDomainRow {
  account_id: string
  domain: string
  domain_id: string | null
  worker_name: string
  zone: string | null
  status: string
}
