/** 官方归属和响应验证在写管线内完成；旧缓存不提供目标身份或写入授权。 */
import type { CfAccount, ModuleMutationOutcome, ModuleRouteDeps } from '../types'
import { CfError, cfErrorFromResponse } from '../../integrations/cf/errors'
import { CfReadTimeoutError } from '../../integrations/cf/read'
import { readCfResult } from '../../integrations/cf/response'
import { parseWorkerDomainResult } from '../../integrations/cf/resources'
import { WorkspaceContextError } from '../../services/workspace'
import { operationStateStatement } from '../../services/operation-state'
import { getLiveZone } from '../zone/queries'
import { listLiveWorkerDomains } from './queries'
import { workersDomainManifest } from './manifest'
import { REQUIRED_SCOPES } from './shared'
import { escapeHtml } from '../../views/html'

export interface WorkerCreateInput { hostname: string; service: string; zoneId: string }
export interface WorkerDeleteTarget { hostname: string; domainId: string }
export const WORKER_DOMAIN_CF_CALLS = Object.freeze({ create: 2, delete: 2 })
type Deps = Pick<ModuleRouteDeps, 'db' | 'readCf' | 'cfRequest'>
function hostname(value: string): string {
  const name = value.trim()
  if (!name || /[\s\u0000-\u001f\u007f\\/@#?:%]/u.test(name)) throw new WorkspaceContextError()
  let normalized: string
  try { normalized = new URL(`https://${name}.invalid`).hostname.slice(0, -'.invalid'.length) }
  catch { throw new WorkspaceContextError() }
  if (!normalized || normalized.length > 253 || normalized.split('.').some(label => label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) throw new WorkspaceContextError()
  return normalized
}
async function applyChange(deps: Deps, account: CfAccount, action: 'create' | 'delete', target: string,
  prepare: () => Promise<{ path: string; body?: string; verify: (response: Response) => Promise<void> }>): Promise<ModuleMutationOutcome> {
  let attempted = false, httpStatus: number | null = null
  const audit = { action: `worker_domain.${action}`, target }
  try {
    const change = await prepare()
    attempted = true
    const response = await deps.cfRequest(account, change.path, { method: action === 'create' ? 'PUT' : 'DELETE', ...(change.body === undefined ? {} : { body: change.body }) })
    if (response instanceof CfError) throw response
    httpStatus = response.status
    if (!response.ok) throw await cfErrorFromResponse(response)
    await change.verify(response)
    return { statements: [operationStateStatement({ module: workersDomainManifest.id, accountId: account.rowId, operation: 'write' },
      { result: 'ok', httpStatus, checkedAt: new Date().toISOString() })], cfApplied: true,
      audit: { ...audit, result: 'ok' }, cfSummary: `cf:status=${httpStatus}`, html: '<div class="notice">自定义域变更已提交</div>' }
  } catch (error) {
    if (!(error instanceof CfError) && !(error instanceof CfReadTimeoutError) && !(error instanceof WorkspaceContextError)) throw error
    const status = error instanceof CfError ? error.status : httpStatus, kind = error instanceof CfError ? error.kind : 'other'
    return { statements: attempted ? [operationStateStatement({ module: workersDomainManifest.id, accountId: account.rowId, operation: 'write' },
      { result: 'failed', kind, stage: status !== null && status >= 200 && status < 300 ? 'validation' : 'upstream', httpStatus: status, checkedAt: new Date().toISOString() })] : [],
      audit: { ...audit, result: 'failed' }, html: `<div class="error">${!attempted ? '目标无效或归属校验失败，请重新打开资源页核实' : kind === 'missing_scope'
        ? `操作被拒绝，原因未确定；所需权限：${escapeHtml(REQUIRED_SCOPES.join('、'))}` : kind === 'rate_limited' ? 'CF请求限流，请稍后重试' : '自定义域变更失败，响应未通过校验或请求失败'}</div>` }
  }
}
export function applyWorkerCreate(deps: Deps, account: CfAccount, input: WorkerCreateInput): Promise<ModuleMutationOutcome> {
  return applyChange(deps, account, 'create', input.hostname, async () => {
    const name = hostname(input.hostname), service = input.service.trim()
    if (!service || !input.zoneId.trim()) throw new WorkspaceContextError()
    const zone = await getLiveZone(deps.readCf, account, input.zoneId)
    if (name !== zone.name && !name.endsWith(`.${zone.name}`)) throw new WorkspaceContextError()
    return { path: `/accounts/${encodeURIComponent(account.accountId)}/workers/domains`, body: JSON.stringify({ hostname: name, service, zone_id: zone.id }),
      verify: async response => { await readCfResult(response, value => {
        if (Array.isArray(value)) throw new CfError('other', response.status)
        const created = parseWorkerDomainResult(value)[0]
        if (created.name !== name || created.workerName !== service || (created.zoneId !== null && created.zoneId !== zone.id)) throw new CfError('other', response.status)
      }) } }
  })
}
export function applyWorkerDelete(deps: Deps, account: CfAccount, target: WorkerDeleteTarget): Promise<ModuleMutationOutcome> {
  return applyChange(deps, account, 'delete', target.hostname, async () => {
    const name = hostname(target.hostname)
    if (!target.domainId.trim()) throw new WorkspaceContextError()
    const domains = await listLiveWorkerDomains(deps.readCf, account)
    const current = domains.find(domain => domain.name === name && domain.id === target.domainId)
    if (!current) throw new WorkspaceContextError()
    return { path: `/accounts/${encodeURIComponent(account.accountId)}/workers/domains/${encodeURIComponent(current.id)}`,
      verify: async response => { await readCfResult(response, value => {
        if (typeof value !== 'object' || value === null || Array.isArray(value) || (value as { id?: unknown }).id !== current.id) throw new CfError('other', response.status)
      }) } }
  })
}
