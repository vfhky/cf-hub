/** DNS变更只执行验证/CF调用并产出语句；实际提交和审计由MutationService完成。 */
import { CfError, cfErrorFromResponse } from '../../integrations/cf/errors'
import { CfReadTimeoutError } from '../../integrations/cf/read'
import { readCfResult } from '../../integrations/cf/response'
import { WorkspaceContextError } from '../../services/workspace'
import { loadLiveAccount } from '../../services/live-read'
import { operationStateStatement } from '../../services/operation-state'
import type { ModuleRouteDeps, ModuleMutationOutcome } from '../types'
import { getLiveZone } from '../zone/queries'
import { getLiveDns } from './queries'
import { parseDnsRecord, parseDnsInput, validateDnsForm, dnsWritePayload, dnsReadonlyReason, DnsValidationError, type DnsInput, type DnsRecord } from './schema'
import { dnsManifest } from './manifest'

export type DnsAction = 'create' | 'update' | 'delete'
export interface DnsTarget { accountId: string; zoneId: string }
function responseInput(record: DnsRecord, zone: string): DnsInput {
  if (record.content === null) throw new DnsValidationError()
  const form = new FormData()
  for (const [key, value] of Object.entries({ type: record.type, name: `${record.name.replace(/\.$/, '')}.`, content: record.content,
    ttl: String(record.ttl), priority: String(record.priority ?? ''), proxied: record.proxied ? 'on' : '' })) form.set(key, value)
  return parseDnsInput(form, zone)
}
function assertWrittenRecord(record: DnsRecord, expected: DnsInput, payload: Record<string, unknown>, zone: string, recordId?: string): void {
  const actual = responseInput(record, zone)
  const sameContent = expected.type === 'AAAA'
    ? new URL(`http://[${actual.content}]/`).hostname === new URL(`http://[${expected.content}]/`).hostname
    : actual.content === expected.content
  if ((recordId !== undefined && record.id !== recordId) || actual.type !== expected.type || actual.name !== expected.name
    || !sameContent || record.ttl !== expected.ttl || actual.priority !== expected.priority
    || (expected.proxied !== undefined && record.proxied !== expected.proxied)) throw new DnsValidationError()
  for (const key of ['comment', 'private_routing']) if (payload[key] !== undefined && record.raw[key] !== payload[key]) throw new DnsValidationError()
  if (payload.tags !== undefined && (!Array.isArray(record.raw.tags)
    || JSON.stringify([...record.raw.tags].sort()) !== JSON.stringify([...(payload.tags as string[])].sort()))) throw new DnsValidationError()
  if (payload.settings !== undefined) {
    const settings = record.raw.settings
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)
      || Object.entries(payload.settings as Record<string, boolean>).some(([key, value]) => (settings as Record<string, unknown>)[key] !== value)) throw new DnsValidationError()
  }
}
export async function applyDnsChange(deps: Pick<ModuleRouteDeps, 'db' | 'cfRequest' | 'readCf'>, target: DnsTarget | null,
  action: DnsAction, form: FormData, recordId?: string): Promise<ModuleMutationOutcome> {
  const audit = { action: `dns_record.${action}`, target: recordId ?? target?.zoneId ?? null }
  let attempted = false, httpStatus: number | null = null
  try {
    if (!target || (action !== 'create' && !recordId)) throw new WorkspaceContextError()
    validateDnsForm(form, action)
    const ref = await loadLiveAccount(deps.db, target.accountId)
    let current: DnsRecord | undefined
    const verified = recordId === undefined ? await getLiveZone(deps.readCf, ref, target.zoneId)
      : await getLiveDns(deps.readCf, ref, target.zoneId, recordId).then(result => { current = result.record; return result.zone })
    if (current && (current.type !== form.get('expected_type') || current.name !== form.get('expected_name') || dnsReadonlyReason(current) !== null)) throw new DnsValidationError()
    const path = `/zones/${encodeURIComponent(target.zoneId)}/dns_records`
    const input = action === 'delete' ? undefined : parseDnsInput(form, verified.name, current)
    const payload = input === undefined ? undefined : dnsWritePayload(input, current)
    httpStatus = null
    attempted = true
    const response = await deps.cfRequest(ref, recordId === undefined ? path : `${path}/${encodeURIComponent(recordId)}`, {
      method: action === 'create' ? 'POST' : action === 'update' ? 'PATCH' : 'DELETE',
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    })
    if (response instanceof CfError) throw response
    httpStatus = response.status
    if (!response.ok) throw await cfErrorFromResponse(response)
    const now = new Date().toISOString()
    let record: DnsRecord | undefined
    if (action === 'delete') await readCfResult(response, value => {
      if (typeof value !== 'object' || value === null || Array.isArray(value) || (value as { id?: unknown }).id !== recordId) throw new CfError('other', response.status)
    })
    else {
      record = await readCfResult(response, parseDnsRecord)
      assertWrittenRecord(record, input!, payload!, verified.name, recordId)
    }
    return { statements: [operationStateStatement({ module: dnsManifest.id, accountId: target.accountId, zoneId: target.zoneId, operation: 'write' }, { result: 'ok', httpStatus, checkedAt: now })],
      cfApplied: true,
      audit: { ...audit, result: 'ok' }, cfSummary: `cf:status=${httpStatus}`, html: '<div class="notice">DNS变更已提交</div>' }
  } catch (error) {
    if (!(error instanceof CfError) && !(error instanceof CfReadTimeoutError) && !(error instanceof DnsValidationError) && !(error instanceof WorkspaceContextError)) throw error
    const status = error instanceof CfError ? error.status : httpStatus
    const kind = error instanceof CfError ? error.kind : 'other'
    const stage = error instanceof DnsValidationError || (status !== null && status >= 200 && status < 300) ? 'validation' : 'upstream'
    return { statements: attempted && target ? [operationStateStatement({ module: dnsManifest.id,
      accountId: target.accountId, zoneId: target.zoneId, operation: 'write' }, { result: 'failed', kind, stage, httpStatus: status, checkedAt: new Date().toISOString() })] : [],
      audit: { ...audit, result: 'failed' }, html: `<div class="error">${!attempted ? '目标或DNS输入无效、记录只读' : kind === 'missing_scope' ? '该Token对当前操作被拒绝，原因未确定' : kind === 'rate_limited' ? 'CF请求限流，请稍后重试' : 'DNS变更失败，响应未通过校验或请求失败'}</div>` }
  }
}
