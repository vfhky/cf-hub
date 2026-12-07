/** DNS输入、响应与可写类型在模块内共享，不从表单推导写权限。 */
export const DNS_WRITABLE_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT'] as const
export type DnsWritableType = typeof DNS_WRITABLE_TYPES[number]
export const DNS_TTL_RANGE = { min: 1, max: 86400, step: 1 } as const
export const DNS_PRIORITY_RANGE = { min: 0, max: 65535, step: 1 } as const
export interface DnsRecord {
  id: string
  type: string
  name: string
  content: string | null
  ttl: number
  priority: number | null
  proxied: boolean | null
  proxiable: boolean | null
  raw: Record<string, unknown>
}
export interface DnsInput {
  type: DnsWritableType
  name: string
  content: string
  ttl: number
  priority?: number
  proxied?: boolean
}
export class DnsValidationError extends Error {
  constructor() { super('DNS输入或记录无效'); this.name = 'DnsValidationError' }
}
const PROXY_TYPES: readonly string[] = ['A', 'AAAA', 'CNAME']
const ADDRESS_TYPES: readonly string[] = ['A', 'AAAA']
const SETTINGS_KEYS = ['ipv4_only', 'ipv6_only']
const RESPONSE_KEYS = new Set(['id', 'type', 'name', 'content', 'ttl', 'priority', 'proxied', 'proxiable',
  'comment', 'tags', 'settings', 'private_routing', 'meta', 'created_on', 'modified_on',
  'comment_modified_on', 'tags_modified_on', 'zone_id', 'zone_name', 'locked', 'data'])
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function writableType(type: string): type is DnsWritableType {
  return (DNS_WRITABLE_TYPES as readonly string[]).includes(type)
}

/** 加后缀再做IDNA转换，避免纯数字相对label被URL当成IPv4并改写。 */
function asciiName(value: string, hostname = false): string {
  const name = value.replace(/[。．｡]/g, '.').replace(/\.$/, '')
  if (!name || /[\s\u0000-\u001f\u007f\\/@#?:%]/u.test(name)) throw new DnsValidationError()
  let ascii: string
  try { ascii = new URL(`http://${name}.invalid`).hostname.slice(0, -'.invalid'.length) }
  catch { throw new DnsValidationError() }
  if (!ascii || ascii.length > 253) throw new DnsValidationError()
  const labels = ascii.split('.')
  for (const [index, label] of labels.entries()) {
    if (label === '*' && index === 0 && !hostname) continue
    if (label.length > 63 || !(hostname ? /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/ : /^[a-z0-9_-]+$/).test(label)) throw new DnsValidationError()
  }
  if (hostname && /^[\d.]+$/.test(ascii)) throw new DnsValidationError()
  return ascii
}
export function normalizeDnsName(value: string, zoneName: string): string {
  const zone = asciiName(zoneName, true)
  const trimmed = value.trim().replace(/[。．｡]/g, '.')
  if (trimmed === '@') return zone
  const absolute = trimmed.endsWith('.')
  const name = asciiName(trimmed)
  const within = name === zone || name.endsWith(`.${zone}`)
  if (absolute && !within) throw new DnsValidationError()
  return within ? name : asciiName(`${name}.${zone}`)
}
function ipv4(value: string): boolean {
  const parts = value.split('.')
  return parts.length === 4 && parts.every(part => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
}
function ipv6(value: string): boolean {
  if (!value.includes(':') || !/^[\da-fA-F:.]+$/.test(value)) return false
  try { return new URL(`http://[${value}]/`).hostname.startsWith('[') }
  catch { return false }
}
function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

/** 响应允许未知记录类型和结构化内容；可写能力另行判断。 */
export function parseDnsRecord(value: unknown): DnsRecord {
  if (!object(value) || typeof value.id !== 'string' || !value.id.trim()
    || typeof value.type !== 'string' || !/^[A-Z][A-Z0-9]*$/.test(value.type)
    || typeof value.name !== 'string' || !value.name.trim() || !integer(value.ttl, 1, Number.MAX_SAFE_INTEGER)
    || (value.content !== undefined && value.content !== null && typeof value.content !== 'string')
    || (value.priority !== undefined && value.priority !== null && !integer(value.priority, DNS_PRIORITY_RANGE.min, DNS_PRIORITY_RANGE.max))
    || ['proxied', 'proxiable', 'private_routing', 'locked'].some(key => value[key] !== undefined && value[key] !== null && typeof value[key] !== 'boolean')
    || ['settings', 'meta', 'data'].some(key => value[key] !== undefined && value[key] !== null && !object(value[key]))
    || (value.comment !== undefined && value.comment !== null && typeof value.comment !== 'string')
    || (value.tags !== undefined && value.tags !== null && (!Array.isArray(value.tags) || value.tags.some(tag => typeof tag !== 'string')))) throw new DnsValidationError()
  asciiName(value.name)
  let raw: Record<string, unknown>
  try { raw = JSON.parse(JSON.stringify(value)) as Record<string, unknown> }
  catch { throw new DnsValidationError() }
  return { id: value.id, type: value.type, name: value.name, content: value.content as string | null ?? null,
    ttl: value.ttl, priority: value.priority as number | null ?? null,
    proxied: value.proxied as boolean | null ?? null, proxiable: value.proxiable as boolean | null ?? null, raw }
}

/** 无法按官方请求白名单完整表达的记录必须保持只读，包括删除。 */
export function dnsReadonlyReason(record: DnsRecord): string | null {
  if (!writableType(record.type)) return '该记录类型仅支持只读'
  if (record.content === null) return '内容未返回，仅支持只读'
  if ((PROXY_TYPES.includes(record.type) && (record.proxied === null || (record.proxied && record.proxiable !== true)))
    || (!PROXY_TYPES.includes(record.type) && record.proxied === true)) return '代理状态不明确，仅支持只读'
  const raw = record.raw
  if (raw.locked === true) return '平台管理记录仅支持只读'
  if (raw.meta !== undefined) {
    if (!object(raw.meta)) return '平台元信息不明确，仅支持只读'
    const flags = new Set(['auto_added', 'managed_by_apps', 'managed_by_argo_tunnel', 'dead_glue', 'is_glue'])
    if (Object.entries(raw.meta).some(([key, value]) => !(flags.has(key) && value === false)
      && !(key === 'shadowed_records_count' && value === 0))) return '平台管理记录仅支持只读'
  }
  const keys = record.type === 'CNAME' ? [...SETTINGS_KEYS, 'flatten_cname'] : SETTINGS_KEYS
  if (raw.settings !== undefined && (!object(raw.settings)
    || Object.entries(raw.settings).some(([key, value]) => !keys.includes(key) || typeof value !== 'boolean'))) return '高级设置不能无损回写，仅支持只读'
  if ((raw.comment !== undefined && raw.comment !== null && typeof raw.comment !== 'string') || (raw.tags !== undefined && !Array.isArray(raw.tags))
    || (raw.private_routing !== undefined && (!ADDRESS_TYPES.includes(record.type) || typeof raw.private_routing !== 'boolean'))
    || raw.data !== undefined || Object.keys(raw).some(key => !RESPONSE_KEYS.has(key))
    || (record.type === 'MX' && record.priority === null)) return '高级字段不能无损回写，仅支持只读'
  return null
}
function field(form: FormData, key: string, fallback?: string): string {
  const value = form.get(key)
  if (value === null && fallback !== undefined) return fallback
  if (typeof value !== 'string') throw new DnsValidationError()
  return value
}
export function dnsProxyAllowed(type: string, current?: DnsRecord): boolean {
  return PROXY_TYPES.includes(type) && (!current || (current.proxiable === true
    && !(type === 'CNAME' && object(current.raw.settings) && current.raw.settings.flatten_cname === true)))
}
function inputFields(form: FormData, current?: DnsRecord): DnsInput {
  if (current && dnsReadonlyReason(current) !== null) throw new DnsValidationError()
  const type = field(form, 'type', current?.type)
  if (!writableType(type) || (current && type !== current.type)) throw new DnsValidationError()
  const name = field(form, 'name').trim()
  if (name !== '@') asciiName(name)
  let content = field(form, 'content')
  if (type !== 'TXT') content = content.trim()
  if ((type === 'A' && !ipv4(content)) || (type === 'AAAA' && !ipv6(content))) throw new DnsValidationError()
  if (type === 'CNAME' || type === 'MX') content = asciiName(content, true)
  const rawTtl = field(form, 'ttl')
  if (!/^\d+$/.test(rawTtl)) throw new DnsValidationError()
  const ttl = Number(rawTtl)
  if (ttl !== 1 && !integer(ttl, 30, DNS_TTL_RANGE.max)) throw new DnsValidationError()
  const rawProxy = field(form, 'proxied', '')
  if (!['', 'on', 'true', '1', 'false', '0', 'off'].includes(rawProxy)) throw new DnsValidationError()
  const proxied = ['on', 'true', '1'].includes(rawProxy)
  if (proxied && !dnsProxyAllowed(type, current)) throw new DnsValidationError()
  const input: DnsInput = { type, name, content, ttl: proxied ? 1 : ttl }
  if (PROXY_TYPES.includes(type)) input.proxied = proxied
  if (type === 'MX') {
    const rawPriority = field(form, 'priority')
    if (!/^\d+$/.test(rawPriority) || !integer(Number(rawPriority), DNS_PRIORITY_RANGE.min, DNS_PRIORITY_RANGE.max)) throw new DnsValidationError()
    input.priority = Number(rawPriority)
  }
  return input
}

/** 无需读取Zone即可拒绝非法字段；确认身份不是授权或全字段版本锁。 */
export function validateDnsForm(form: FormData, action: 'create' | 'update' | 'delete'): void {
  if (action !== 'delete') inputFields(form)
  if (action !== 'create') {
    const type = field(form, 'expected_type'), name = field(form, 'expected_name')
    if (!/^[A-Z][A-Z0-9]*$/.test(type)) throw new DnsValidationError()
    asciiName(name)
  }
}
export function parseDnsInput(form: FormData, zoneName: string, current?: DnsRecord): DnsInput {
  const input = inputFields(form, current)
  input.name = normalizeDnsName(input.name, zoneName)
  if (input.type === 'CNAME' && input.content === input.name) throw new DnsValidationError()
  return input
}

/** 白名单来自官方PATCH请求schema；只读meta/时间和响应对象不回传。 */
export function dnsWritePayload(input: DnsInput, current?: DnsRecord): Record<string, unknown> {
  if (!writableType(input.type) || (current && (current.type !== input.type || dnsReadonlyReason(current) !== null))) throw new DnsValidationError()
  const payload: Record<string, unknown> = { type: input.type, name: input.name, content: input.content, ttl: input.ttl }
  if (PROXY_TYPES.includes(input.type)) payload.proxied = input.proxied ?? false
  if (input.type === 'MX') payload.priority = input.priority
  if (current) {
    // 上游null表示无注释；请求schema只接受字符串，不回传null。
    for (const key of ['comment', 'tags', 'settings']) if (current.raw[key] !== undefined && (key !== 'comment' || current.raw[key] !== null)) payload[key] = current.raw[key]
    if (ADDRESS_TYPES.includes(input.type) && current.raw.private_routing !== undefined) payload.private_routing = current.raw.private_routing
  }
  return payload
}
