import { describe, expect, it } from 'vitest'

async function schema() {
  const api = await import('../../src/modules/dns/schema').catch(() => null)
  expect(api?.parseDnsInput, 'DNS输入数据契约尚未实现').toBeTypeOf('function')
  if (!api) throw new Error('DNS数据契约尚未实现')
  return api
}
function form(values: Record<string, string> = {}) {
  const result = new FormData()
  for (const [key, value] of Object.entries({ type: 'A', name: '@', content: '192.0.2.1', ttl: '300', ...values })) result.set(key, value)
  return result
}
function record(values: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'record-fixture', type: 'A', name: 'example.test', content: '192.0.2.1', ttl: 300,
    proxied: false, proxiable: true, meta: {}, ...values }
}

describe('DNS名称与五类输入', () => {
  it.each([
    ['@', 'example.test'], ['www', 'www.example.test'], ['WWW.Example.Test.', 'www.example.test'],
    ['_acme-challenge', '_acme-challenge.example.test'], ['*', '*.example.test'],
    ['*.service', '*.service.example.test'], ['例子', 'xn--fsqu00a.example.test'],
    ['other.test', 'other.test.example.test'],
  ])('名称 %s 转换为当前Zone内完整名称', async (name, expected) => {
    const api = await schema()
    expect(api.parseDnsInput(form({ name }), 'example.test').name).toBe(expected)
  })
  it('Unicode Zone和绝对IDN名称统一Punycode', async () => {
    const api = await schema()
    expect(api.parseDnsInput(form({ name: 'www.例子.test.' }), '例子.test').name).toBe('www.xn--fsqu00a.test')
  })
  it.each(['outside.test.', 'bad..name', 'a.*', 'a*b', 'foo/bar', 'bad name', '%65vil', 'user@host', 'host:80', 'a'.repeat(64)])('拒绝越界或非法DNS名称 %s', async name => {
    const api = await schema()
    expect(() => api.parseDnsInput(form({ name }), 'example.test')).toThrow(api.DnsValidationError)
  })
  it('完整DNS名称不能超过253字节', async () => {
    const api = await schema()
    expect(() => api.parseDnsInput(form({ name: Array(4).fill('a'.repeat(63)).join('.') }), 'example.test')).toThrow(api.DnsValidationError)
  })
  it.each(['256.0.0.1', '127.1', '0x7f.0.0.1', '01.2.3.4', '192.0.2', '2001:db8::1'])('A不接受非完整IPv4 %s', async content => {
    const api = await schema()
    expect(() => api.parseDnsInput(form({ content }), 'example.test')).toThrow(api.DnsValidationError)
  })
  it.each(['2001:db8::1', '::1', '::ffff:192.0.2.1'])('AAAA保留有效IPv6 %s', async content => {
    const api = await schema()
    expect(api.parseDnsInput(form({ type: 'AAAA', content }), 'example.test').content).toBe(content)
  })
  it.each(['2001:::1', 'fe80::1%eth0', '[::1]', '192.0.2.1', '2001:db8::gg'])('拒绝非法IPv6 %s', async content => {
    const api = await schema()
    expect(() => api.parseDnsInput(form({ type: 'AAAA', content }), 'example.test')).toThrow(api.DnsValidationError)
  })
  it('CNAME hostname做IDN转换且不能指向自身', async () => {
    const api = await schema()
    expect(api.parseDnsInput(form({ type: 'CNAME', name: 'www', content: '例子.test.' }), 'example.test').content).toBe('xn--fsqu00a.test')
    expect(() => api.parseDnsInput(form({ type: 'CNAME', content: 'EXAMPLE.TEST.' }), 'example.test')).toThrow(api.DnsValidationError)
  })
  it.each(['_mail.example.test', '*.example.test', 'https://example.test', 'mail:25', '192.0.2.1'])('MX/CNAME内容必须是hostname %s', async content => {
    const api = await schema()
    expect(() => api.parseDnsInput(form({ type: 'MX', content, priority: '10' }), 'example.test')).toThrow(api.DnsValidationError)
  })
  it.each(['0', '65535'])('MX顶层priority允许边界 %s', async priority => {
    const api = await schema()
    const input = api.parseDnsInput(form({ type: 'MX', content: 'mail.example.test', priority }), 'example.test')
    expect(api.dnsWritePayload(input)).toEqual({ type: 'MX', name: 'example.test', content: 'mail.example.test', ttl: 300, priority: Number(priority) })
  })
  it.each(['', '-1', '65536', '1.5', '1e2'])('MX拒绝非法priority %s', async priority => {
    const api = await schema()
    expect(() => api.parseDnsInput(form({ type: 'MX', content: 'mail.example.test', priority }), 'example.test')).toThrow(api.DnsValidationError)
  })
  it('TXT不裁剪空白、不重写引号、不切片长文本', async () => {
    const api = await schema()
    const content = `  "fixture text"\n${'x'.repeat(4096)}  `
    expect(api.dnsWritePayload(api.parseDnsInput(form({ type: 'TXT', content }), 'example.test')).content).toBe(content)
  })
  it.each(['1', '30', '60', '86400'])('DNS-only允许Auto及套餐相关TTL %s', async ttl => {
    const api = await schema()
    expect(api.parseDnsInput(form({ ttl }), 'example.test').ttl).toBe(Number(ttl))
  })
  it.each(['0', '2', '29', '86401', '1.5', '1e2'])('拒绝非法TTL %s', async ttl => {
    const api = await schema()
    expect(() => api.parseDnsInput(form({ ttl }), 'example.test')).toThrow(api.DnsValidationError)
  })
  it('代理开启强制Auto，但编辑须有实际proxiable证据', async () => {
    const api = await schema()
    expect(api.dnsWritePayload(api.parseDnsInput(form({ proxied: 'on' }), 'example.test')).ttl).toBe(1)
    const current = api.parseDnsRecord(record({ proxiable: false }))
    expect(() => api.parseDnsInput(form({ proxied: 'on' }), 'example.test', current)).toThrow(api.DnsValidationError)
  })
  it.each(['MX', 'TXT'])('%s不能通过伪造表单打开代理', async type => {
    const api = await schema()
    expect(() => api.parseDnsInput(form({ type, content: 'mail.example.test', priority: '10', proxied: 'on' }), 'example.test')).toThrow(api.DnsValidationError)
  })
  it('不能为开启代理默默丢弃已有flatten_cname设置', async () => {
    const api = await schema()
    const current = api.parseDnsRecord(record({ type: 'CNAME', name: 'www.example.test', content: 'target.example.test', settings: { flatten_cname: true } }))
    expect(() => api.parseDnsInput(form({ type: 'CNAME', name: 'www', content: 'target.example.test', proxied: 'on' }), 'example.test', current)).toThrow(api.DnsValidationError)
  })
  it('编辑类型不得通过POST转换', async () => {
    const api = await schema()
    expect(() => api.parseDnsInput(form({ type: 'TXT' }), 'example.test', api.parseDnsRecord(record()))).toThrow(api.DnsValidationError)
  })
  it.each(['HTTPS', 'SRV', 'CAA', 'TYPE999'])('未知/非本期类型%s不能写入', async type => {
    const api = await schema()
    expect(() => api.parseDnsInput(form({ type }), 'example.test')).toThrow(api.DnsValidationError)
  })
})

describe('DNS响应无损模型和请求白名单', () => {
  it('结构化未知记录保留缺失content为NULL及完整JSON，不能编辑或删除', async () => {
    const api = await schema()
    const raw = record({ type: 'SRV', content: undefined, data: { service: '_fixture', target: 'srv.example.test', port: 443 } })
    delete raw.content
    const parsed = api.parseDnsRecord(raw)
    expect(parsed.content).toBeNull()
    expect(parsed.raw).toEqual(raw)
    expect(api.dnsReadonlyReason(parsed)).not.toBeNull()
    expect(() => api.parseDnsInput(form(), 'example.test', parsed)).toThrow(api.DnsValidationError)
  })
  it.each([{ id: '' }, { name: '' }, { ttl: 0 }, { content: 1 }, { proxied: 1 }, { proxiable: 'true' }, { priority: 65536 }, { tags: [1] }, { settings: [] }, { comment: 1 }, { comment: false }])('畸形响应不能退化成空记录 %j', async fields => {
    const api = await schema()
    expect(() => api.parseDnsRecord(record(fields))).toThrow(api.DnsValidationError)
  })
  it('A/AAAA编辑按官方白名单保留高级可写字段，不发送只读meta和时间', async () => {
    const api = await schema()
    const current = api.parseDnsRecord(record({ comment: 'fixture comment', tags: ['fixture:tag'],
      settings: { ipv4_only: true, ipv6_only: false }, private_routing: true, modified_on: '2026-12-01T00:00:00Z' }))
    const payload = api.dnsWritePayload(api.parseDnsInput(form({ name: 'www', content: '198.51.100.9' }), 'example.test', current), current)
    expect(payload).toEqual({ type: 'A', name: 'www.example.test', content: '198.51.100.9', ttl: 300, proxied: false,
      comment: 'fixture comment', tags: ['fixture:tag'], settings: { ipv4_only: true, ipv6_only: false }, private_routing: true })
    expect(current.raw.modified_on).toBe('2026-12-01T00:00:00Z')
  })
  it.each([null, undefined, '', 'fixture comment'])('空注释%s不限制写入；请求只保留字符串注释', async comment => {
    const api = await schema()
    const current = api.parseDnsRecord(record({ comment, tags: [], settings: {}, meta: {} }))
    expect(api.dnsReadonlyReason(current)).toBeNull()
    const payload = api.dnsWritePayload(api.parseDnsInput(form(), 'example.test', current), current)
    if (typeof comment === 'string') expect(payload.comment).toBe(comment)
    else expect(payload).not.toHaveProperty('comment')
    expect(current.raw.comment).toBe(comment)
  })
  it('CNAME保留flatten_cname；MX/TXT不回写private_routing或伪造代理', async () => {
    const api = await schema()
    const current = api.parseDnsRecord(record({ type: 'CNAME', name: 'www.example.test', content: 'target.example.test', settings: { flatten_cname: true } }))
    expect(api.dnsWritePayload(api.parseDnsInput(form({ type: 'CNAME', name: 'www', content: 'new.example.test' }), 'example.test', current), current).settings).toEqual({ flatten_cname: true })
    const txt = api.parseDnsRecord(record({ type: 'TXT', content: 'fixture', proxiable: false }))
    expect(api.dnsWritePayload(api.parseDnsInput(form({ type: 'TXT', content: 'new' }), 'example.test', txt), txt)).not.toHaveProperty('proxied')
  })
  it.each([
    { settings: { future_setting: true } }, { settings: { ipv4_only: 'opaque' } }, { meta: { auto_added: true } },
    { meta: { managed_by_apps: true } }, { meta: { managed_by_argo_tunnel: true } }, { meta: { shadowed_by: { id: 'platform' } } },
    { locked: true }, { type: 'TXT', private_routing: true }, { content: undefined },
    { proxied: undefined }, { proxied: true, proxiable: null }, { type: 'TXT', proxied: true },
  ])('无法无损表达或平台管理记录只能只读 %j', async fields => {
    const api = await schema()
    const current = api.parseDnsRecord(record(fields))
    expect(api.dnsReadonlyReason(current)).not.toBeNull()
    expect(() => api.parseDnsInput(form(), 'example.test', current)).toThrow(api.DnsValidationError)
  })
})
