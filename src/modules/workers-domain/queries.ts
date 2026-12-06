/** Workers Domains的SinglePage结果完整校验后，才允许本地筛选及分页。 */
import type { CfReadRequest } from '../../integrations/cf/read'
import type { CfAccount } from '../types'
import { CfError } from '../../integrations/cf/errors'
import { parseCfEnvelope } from '../../integrations/cf/response'
import { parseWorkerDomainResult, type CfWorkerDomain } from '../../integrations/cf/resources'
import type { LivePage } from '../../integrations/cf/pagination'
import { WORKSPACE_PAGE_SIZE } from '../../config'

export async function listLiveWorkerDomains(readCf: CfReadRequest, account: CfAccount): Promise<CfWorkerDomain[]> {
  return readCf(account, `/accounts/${encodeURIComponent(account.accountId)}/workers/domains`, async response => {
    const envelope = parseCfEnvelope(await response.text(), response.status)
    if (!Array.isArray(envelope.result)) throw new CfError('other', response.status)
    const domains = parseWorkerDomainResult(envelope.result)
    const ids = new Set<string>(), names = new Set<string>()
    for (const domain of domains) {
      const name = domain.name.toLowerCase()
      if (ids.has(domain.id) || names.has(name)) throw new CfError('other', response.status)
      ids.add(domain.id); names.add(name)
    }
    const info = envelope.result_info
    if (info !== undefined) {
      for (const field of ['page', 'count', 'total_count', 'total_pages']) {
        if (info[field] !== undefined && (!Number.isSafeInteger(info[field]) || Number(info[field]) < 0)) throw new CfError('other', response.status)
      }
      if ((info.page !== undefined && info.page !== 1) || Number(info.total_pages ?? 1) > 1
        || (info.total_pages === 0 && domains.length !== 0)
        || Number(info.total_count ?? domains.length) !== domains.length || Number(info.count ?? domains.length) !== domains.length
        || info.cursor !== undefined || info.prev_cursor !== undefined) throw new CfError('other', response.status)
    }
    return domains
  })
}
export function pageLiveWorkerDomains(domains: readonly CfWorkerDomain[], query: { q?: string; status?: string; page: number }): LivePage<CfWorkerDomain> {
  if (!Number.isSafeInteger(query.page) || query.page < 1) throw new CfError('other', 200)
  const q = query.q?.toLowerCase() ?? ''
  const items = domains.filter(domain => domain.name.toLowerCase().includes(q) && (!query.status || domain.status === query.status))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  const lastPage = Math.max(1, Math.ceil(items.length / WORKSPACE_PAGE_SIZE)), page = Math.min(query.page, lastPage)
  return { items: items.slice((page - 1) * WORKSPACE_PAGE_SIZE, page * WORKSPACE_PAGE_SIZE), page, pageSize: WORKSPACE_PAGE_SIZE,
    total: items.length, nextPage: page < lastPage ? page + 1 : null, lastPage, outOfRange: false }
}
