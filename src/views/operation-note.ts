/** 展示持久操作证据；读写和模块必须隔离，错误不能推断为权限结论。 */
import type { AccountRow } from '../services/cache-types'
import type { OperationState } from '../services/operation-state'
import type { ModuleManifest } from '../modules/types'
import { capabilityNote } from '../integrations/cf/scopes'

function resultNote(state: OperationState): string {
  const operation = state.operation === 'read' ? '读取' : '写入'
  const result = state.result === 'ok' ? '最近调用成功（不代表全部权限）'
    : state.stage === 'local' ? '本地提交失败'
    : state.stage === 'validation' ? '响应校验失败'
    : state.kind === 'missing_scope' ? '权限不足'
    : state.kind === 'rate_limited' ? '请求限流'
    : state.http_status === null ? '请求失败（未取得 HTTP 响应）' : `请求失败（HTTP ${state.http_status}）`
  return `${operation}：${result}`
}

export function moduleOperationNote(manifest: ModuleManifest, account: AccountRow | undefined, states: OperationState[], zoneId = ''): string {
  const relevant = states.filter(state => state.account_id === account?.id && state.module === manifest.id && state.scope_id === zoneId)
  const note = capabilityNote(zoneId === '' ? account?.scopes ?? null : null, zoneId === '' ? account?.scopes_probed_at ?? null : null, manifest.requiresScopes)
  return relevant.length === 0 ? note : `${relevant.map(resultNote).join('；')}；${note}`
}

export function accountOperationNote(account: AccountRow, states: OperationState[]): string | null {
  const failures = states.filter(state => state.account_id === account.id && state.result === 'failed')
  const note = failures.map(state => `${state.module} ${resultNote(state)}`).join('；')
  return [account.scopes, note].filter(Boolean).join('；') || null
}
