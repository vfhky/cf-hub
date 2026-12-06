/** 官方目标确认后才写CF；仅返回业务审计和本次写证据，不写资源副本。 */
import { CfError, cfErrorFromResponse } from '../../integrations/cf/errors'
import { CfReadTimeoutError } from '../../integrations/cf/read'
import { readCfResult } from '../../integrations/cf/response'
import { parseZoneResult } from '../../integrations/cf/resources'
import { WorkspaceContextError } from '../../services/workspace'
import { operationStateStatement } from '../../services/operation-state'
import type { CfAccount, ModuleMutationOutcome, ModuleRouteDeps } from '../types'
import { getLiveZone } from './queries'
import { zoneManifest } from './manifest'
import { REQUIRED_SCOPES } from './shared'
import { escapeHtml } from '../../views/html'

export type ZoneAction = 'create' | 'pause' | 'resume' | 'delete'
export const ZONE_CF_CALLS = Object.freeze({ create: 1, pause: 2, resume: 2, delete: 2 })
export async function applyZoneChange(deps: Pick<ModuleRouteDeps, 'db' | 'readCf' | 'cfRequest'>, account: CfAccount,
  action: ZoneAction, form: FormData, zoneId?: string): Promise<ModuleMutationOutcome> {
  const audit = { action: `zone.${action}`, target: zoneId ?? null }
  let attempted = false, httpStatus: number | null = null
  try {
    const name = form.get('name')
    if (action === 'create' && (typeof name !== 'string' || name.trim() === '')) throw new WorkspaceContextError()
    if (action !== 'create') {
      if (!zoneId) throw new WorkspaceContextError()
      const zone = await getLiveZone(deps.readCf, account, zoneId)
      if (action === 'delete' && (typeof form.get('confirm_name') !== 'string' || String(form.get('confirm_name')).trim() !== zone.name)) {
        return { statements: [], audit: { ...audit, result: 'failed' }, html: '<div class="error">名称确认不匹配，请重新打开确认页</div>' }
      }
    }
    attempted = true
    const response = await deps.cfRequest(account, action === 'create' ? '/zones' : `/zones/${encodeURIComponent(zoneId!)}`, {
      method: action === 'create' ? 'POST' : action === 'delete' ? 'DELETE' : 'PATCH',
      ...(action === 'delete' ? {} : { body: JSON.stringify(action === 'create'
        ? { name: String(name).trim(), account: { id: account.accountId }, jump_start: false } : { paused: action === 'pause' }) }),
    })
    if (response instanceof CfError) throw response
    httpStatus = response.status
    if (!response.ok) throw await cfErrorFromResponse(response)
    let createdId: string | undefined
    await readCfResult(response, value => {
      if (action === 'delete') {
        if (typeof value !== 'object' || value === null || Array.isArray(value) || (value as { id?: unknown }).id !== zoneId) throw new CfError('other', response.status)
      } else {
        const zones = parseZoneResult(value), zone = zones[0]
        if (zones.length !== 1 || !zone || zone.accountId !== account.accountId
          || (action === 'create' ? zone.name !== String(name).trim() : zone.id !== zoneId || zone.paused !== (action === 'pause'))) throw new CfError('other', response.status)
        createdId = zone.id
      }
    })
    return { statements: [operationStateStatement({ module: zoneManifest.id, accountId: account.rowId, operation: 'write' },
      { result: 'ok', httpStatus, checkedAt: new Date().toISOString() })], cfApplied: true,
      audit: { ...audit, target: zoneId ?? createdId ?? null, result: 'ok' }, cfSummary: `cf:status=${httpStatus}`, html: '<div class="notice">Zone变更已提交</div>' }
  } catch (error) {
    if (!(error instanceof CfError) && !(error instanceof CfReadTimeoutError) && !(error instanceof WorkspaceContextError)) throw error
    const status = error instanceof CfError ? error.status : httpStatus
    const kind = error instanceof CfError ? error.kind : 'other'
    return { statements: attempted ? [operationStateStatement({ module: zoneManifest.id, accountId: account.rowId, operation: 'write' },
      { result: 'failed', kind, stage: status !== null && status >= 200 && status < 300 ? 'validation' : 'upstream', httpStatus: status, checkedAt: new Date().toISOString() })] : [],
      audit: { ...audit, result: 'failed' }, html: `<div class="error">${error instanceof WorkspaceContextError ? '目标或域名输入无效'
        : kind === 'missing_scope' ? `该Token对当前操作被拒绝（${escapeHtml(REQUIRED_SCOPES.join('、'))}），原因未确定` : kind === 'rate_limited' ? 'CF请求限流，请稍后重试' : 'Zone变更失败，请核实后再操作'}</div>` }
  }
}
