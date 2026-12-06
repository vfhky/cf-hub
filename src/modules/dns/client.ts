/** DNS结果本身不能证明账号归属；同一凭据必须先读Zone并严格核对。 */
import type { CfAccount, ModuleRouteDeps, ModuleSyncDeps } from '../types'
import type { Budget } from '../../services/budget'
import { CfError } from '../../integrations/cf/errors'
import { readCfResult } from '../../integrations/cf/response'
import { parseZoneResult } from '../../integrations/cf/resources'
import { normalizeDnsName } from './schema'

export const DNS_CF_CALLS = { sync: 2, create: 2, update: 3, delete: 3 } as const
export interface VerifiedZone { id: string; name: string; accountId: string }
type DnsDeps = Pick<ModuleSyncDeps, 'cfRequest'> | Pick<ModuleRouteDeps, 'cfRequest'>

export async function assertDnsZoneOwnership(deps: DnsDeps, account: CfAccount, zoneId: string, budget?: Budget): Promise<VerifiedZone> {
  const path = `/zones/${encodeURIComponent(zoneId)}`
  const response = budget === undefined
    ? await (deps as Pick<ModuleRouteDeps, 'cfRequest'>).cfRequest(account, path)
    : await (deps as Pick<ModuleSyncDeps, 'cfRequest'>).cfRequest(account, path, budget)
  if (response instanceof CfError) throw response
  return readCfResult(response, value => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new CfError('other', response.status)
    let zone
    try { zone = parseZoneResult(value)[0] }
    catch { throw new CfError('other', response.status) }
    if (!zone || zone.id !== zoneId || zone.accountId !== account.accountId) throw new CfError('other', response.status)
    return { id: zone.id, name: normalizeDnsName('@', zone.name), accountId: zone.accountId }
  })
}
