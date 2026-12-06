/** DNS官方只读能力；Zone归属先验证，分页与计数不读取旧资源副本。 */
import type { CfReadRequest } from '../../integrations/cf/read'
import type { CfAccount } from '../types'
import type { CfZone } from '../../integrations/cf/resources'
import { CfError } from '../../integrations/cf/errors'
import { parseCfEnvelope, readCfResult } from '../../integrations/cf/response'
import { parseLiveOffsetPage, type LivePage } from '../../integrations/cf/pagination'
import { WORKSPACE_PAGE_SIZE } from '../../config'
import { WorkspaceContextError } from '../../services/workspace'
import { getLiveZone } from '../zone/queries'
import { parseDnsRecord, normalizeDnsName, DnsValidationError, type DnsRecord } from './schema'

export interface DnsQuery { q?: string; type?: string; page: number }
export interface DnsCount { zoneId: string; count: number | null }
function recordsInZone(values: unknown[], zone: CfZone): DnsRecord[] {
  try {
    const records = values.map(parseDnsRecord)
    for (const record of records) normalizeDnsName(`${record.name.replace(/\.$/, '')}.`, zone.name)
    if (new Set(records.map(record => record.id)).size !== records.length) throw new DnsValidationError()
    return records
  } catch (error) {
    if (!(error instanceof DnsValidationError)) throw error
    throw new CfError('other', 200)
  }
}
function readPage(readCf: CfReadRequest, account: CfAccount, zone: CfZone, query: DnsQuery, pageSize: number): Promise<LivePage<DnsRecord>> {
  if (!Number.isSafeInteger(query.page) || query.page < 1 || !Number.isSafeInteger((query.page - 1) * pageSize)) throw new WorkspaceContextError()
  const params = new URLSearchParams({ page: String(query.page), per_page: String(pageSize) })
  if (query.q) params.set('name.contains', query.q)
  if (query.type) params.set('type', query.type)
  return readCf(account, `/zones/${encodeURIComponent(zone.id)}/dns_records?${params}`, async response => {
    const envelope = parseCfEnvelope(await response.text(), response.status)
    if (!Array.isArray(envelope.result)) throw new CfError('other', response.status)
    const items = recordsInZone(envelope.result, zone)
    return { ...parseLiveOffsetPage(envelope.result_info, query.page, pageSize, items.length, Boolean(query.q || query.type)), items }
  })
}
export async function listLiveDns(readCf: CfReadRequest, account: CfAccount, zoneId: string, query: DnsQuery): Promise<{ zone: CfZone; page: LivePage<DnsRecord> }> {
  const zone = await getLiveZone(readCf, account, zoneId)
  const first = await readPage(readCf, account, zone, query, WORKSPACE_PAGE_SIZE)
  const page = first.outOfRange && first.lastPage !== undefined
    ? await readPage(readCf, account, zone, { ...query, page: first.lastPage }, WORKSPACE_PAGE_SIZE) : first
  return { zone, page }
}
export async function getLiveDns(readCf: CfReadRequest, account: CfAccount, zoneId: string, recordId: string): Promise<{ zone: CfZone; record: DnsRecord }> {
  const zone = await getLiveZone(readCf, account, zoneId)
  const record = await readCf(account, `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`, response => readCfResult(response, value => {
    const record = recordsInZone([value], zone)[0]!
    if (record.id !== recordId) throw new CfError('other', response.status)
    return record
  }))
  return { zone, record }
}
export async function countLiveDns(readCf: CfReadRequest, account: CfAccount, zoneId: string, pageSize: number): Promise<DnsCount> {
  const zone = await getLiveZone(readCf, account, zoneId)
  const page = await readPage(readCf, account, zone, { page: 1 }, pageSize)
  return { zoneId: zone.id, count: page.total }
}
