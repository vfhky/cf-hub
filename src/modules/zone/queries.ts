/** Zone官方实时查询；归属与当前页完整性通过后才返回，不依赖资源副本。 */
import { WORKSPACE_PAGE_SIZE } from '../../config'
import type { CfReadRequest } from '../../integrations/cf/read'
import { CfError } from '../../integrations/cf/errors'
import { parseCfEnvelope, readCfResult } from '../../integrations/cf/response'
import { parseZoneResult, type CfZone } from '../../integrations/cf/resources'
import { parseLiveOffsetPage, type LivePage } from '../../integrations/cf/pagination'
import type { CfAccount } from '../types'
import { WorkspaceContextError } from '../../services/workspace'

export interface ZoneQuery { q?: string; status?: string; page: number }
function assertAccount(zones: CfZone[], account: CfAccount): void {
  if (zones.some(zone => zone.accountId !== account.accountId) || new Set(zones.map(zone => zone.id)).size !== zones.length) throw new CfError('other', 200)
}
export async function listLiveZones(readCf: CfReadRequest, account: CfAccount, query: ZoneQuery): Promise<LivePage<CfZone>> {
  if (!Number.isSafeInteger(query.page) || query.page < 1 || !Number.isSafeInteger((query.page - 1) * WORKSPACE_PAGE_SIZE)) throw new WorkspaceContextError()
  const filtered = Boolean(query.q || query.status)
  const readPage = (page: number) => {
    const params = new URLSearchParams({ 'account.id': account.accountId, page: String(page), per_page: String(WORKSPACE_PAGE_SIZE), order: 'name', direction: 'asc', match: 'all' })
    // 官方name过滤的contains操作符位于值内；URLSearchParams负责编码用户名称。
    if (query.q) params.set('name', `contains:${query.q}`)
    if (query.status) params.set('status', query.status)
    return readCf(account, `/zones?${params}`, async response => {
      const envelope = parseCfEnvelope(await response.text(), response.status)
      if (!Array.isArray(envelope.result)) throw new CfError('other', response.status)
      const items = parseZoneResult(envelope.result)
      assertAccount(items, account)
      return { ...parseLiveOffsetPage(envelope.result_info, page, WORKSPACE_PAGE_SIZE, items.length, filtered), items }
    })
  }
  const page = await readPage(query.page)
  return page.outOfRange && page.lastPage !== undefined ? readPage(page.lastPage) : page
}
export function getLiveZone(readCf: CfReadRequest, account: CfAccount, zoneId: string): Promise<CfZone> {
  if (zoneId.trim() === '') throw new WorkspaceContextError()
  return readCf(account, `/zones/${encodeURIComponent(zoneId)}`, async response => {
    const zones = await readCfResult(response, parseZoneResult)
    assertAccount(zones, account)
    if (zones.length !== 1 || zones[0]!.id !== zoneId) throw new CfError('other', response.status)
    return zones[0]!
  })
}
