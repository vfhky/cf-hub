/** 轻量摘要分项读取；不统计DNS，不以当前Zone页长度代替官方总数。 */
import type { CfReadRequest } from '../integrations/cf/read'
import type { CfAccount } from '../modules/types'
import { listLiveZones } from '../modules/zone/queries'
import { listLiveWorkerDomains } from '../modules/workers-domain/queries'
import { captureLive, type LiveResult } from './live-read'

export interface AccountLiveSummary { accountId: string; zones: LiveResult<number | null>; workers: LiveResult<number> }
export async function loadLiveSummary(readCf: CfReadRequest, account: CfAccount): Promise<AccountLiveSummary> {
  const [zones, workers] = await Promise.all([
    captureLive(async () => (await listLiveZones(readCf, account, { page: 1 })).total),
    captureLive(async () => (await listLiveWorkerDomains(readCf, account)).length),
  ])
  return { accountId: account.rowId, zones, workers }
}
