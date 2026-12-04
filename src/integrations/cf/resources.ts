import { CfError } from './errors'

export interface CfZone {
  id: string
  name: string
  status: string
  paused: boolean | null
  accountId: string | null
  name_servers?: string[]
  ns_delegation?: string
  expires_at?: string
}

/** 不跳过畸形资源，否则不完整响应会被伪装成成功快照。 */
export function parseZoneResult(value: unknown): CfZone[] {
  const items = Array.isArray(value) ? value : [value]
  return items.map(item => {
    if (typeof item !== 'object' || item === null) throw new CfError('other', 200)
    const row = item as Record<string, unknown>
    if (typeof row.id !== 'string' || row.id.trim() === '' || typeof row.name !== 'string' || row.name.trim() === '') {
      throw new CfError('other', 200)
    }
    if (row.paused !== undefined && typeof row.paused !== 'boolean') throw new CfError('other', 200)
    let accountId: string | null = null
    if (row.account !== undefined) {
      const account = row.account as { id?: unknown } | null
      if (account === null || typeof account !== 'object' || typeof account.id !== 'string' || account.id === '') throw new CfError('other', 200)
      accountId = account.id
    }
    const zone: CfZone = {
      id: row.id, name: row.name, status: typeof row.status === 'string' ? row.status : 'unknown',
      paused: typeof row.paused === 'boolean' ? row.paused : null, accountId,
    }
    if (Array.isArray(row.name_servers)) zone.name_servers = row.name_servers.filter((ns): ns is string => typeof ns === 'string')
    if (typeof row.ns_delegation === 'string') zone.ns_delegation = row.ns_delegation
    if (typeof row.expires_at === 'string') zone.expires_at = row.expires_at
    return zone
  })
}

export function assertZoneAccount(zones: CfZone[], accountId: string): void {
  if (zones.some(zone => zone.accountId !== null && zone.accountId !== accountId)) throw new CfError('other', 200)
}

export interface CfWorkerDomain {
  id: string
  name: string
  zoneName: string | null
  zoneId: string | null
  status: 'enabled' | 'disabled' | 'unknown'
  workerName: string
}

export function parseWorkerDomainResult(value: unknown): CfWorkerDomain[] {
  const items = Array.isArray(value) ? value : [value]
  return items.map(item => {
    if (typeof item !== 'object' || item === null) throw new CfError('other', 200)
    const row = item as Record<string, unknown>
    if (typeof row.id !== 'string' || row.id.trim() === '' || typeof row.hostname !== 'string' || row.hostname.trim() === ''
      || typeof row.service !== 'string' || row.service.trim() === '') throw new CfError('other', 200)
    if (row.enabled !== undefined && typeof row.enabled !== 'boolean') throw new CfError('other', 200)
    return {
      id: row.id, name: row.hostname, workerName: row.service,
      zoneName: typeof row.zone_name === 'string' ? row.zone_name : null,
      zoneId: typeof row.zone_id === 'string' ? row.zone_id : null,
      status: row.enabled === true ? 'enabled' : row.enabled === false ? 'disabled' : 'unknown',
    }
  })
}
