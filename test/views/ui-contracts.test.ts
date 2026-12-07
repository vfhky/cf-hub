import { describe, expect, it } from 'vitest'
import { basicWorkspaceContext } from '../../src/views/layout'
import { setupPage } from '../../src/views/setup'
import { accountsPanel } from '../../src/views/accounts'
import { zoneCreatePage } from '../../src/modules/zone/views'
import { workerDomainListPage } from '../../src/modules/workers-domain/views'
import { dnsDeletePage, dnsDetailPage, dnsFormPage } from '../../src/modules/dns/views'
import { parseDnsRecord, parseDnsInput } from '../../src/modules/dns/schema'
import type { CfZone } from '../../src/integrations/cf/resources'

const account = { id: 'a', name: '账号A', cf_account_id: 'cf-a', scopes: null, scopes_probed_at: null }
const context = basicWorkspaceContext([account, { id: 'b', name: '账号B' }], 'fixture-confirm', 'a')
const zone: CfZone = { id: 'zone-a', name: 'example.test', status: 'active', paused: false, accountId: 'cf-a' }
const record = (extra: Record<string, unknown> = {}) => parseDnsRecord({ id: 'record-a', type: 'MX', name: 'example.test', content: 'mail.example.test', ttl: 300, priority: 10, proxied: false, proxiable: false, ...extra })
const mutationForm = (html: string) => html.match(/<form method="post"[^>]*data-mutation[\s\S]*?<\/form>/)?.[0] ?? ''

describe('原生表单与操作目标契约', () => {
  it('首次配置在输入前告知32字符下限，两次口令字段都有原生约束且不回填', () => {
    const html = setupPage()
    for (const id of ['password', 'password_confirm']) {
      const input = html.match(new RegExp(`<input id="${id}"[^>]+>`))?.[0] ?? ''
      expect(input).toContain('minlength="32"')
      expect(input).toContain('aria-describedby="password-hint"')
      expect(input).not.toContain('value=')
    }
    expect(html).toMatch(/id="password-hint"[^>]*>[^<]*32/)
  })
  it('已有顶部账号时Zone创建只提交同一个目标，不再允许正文另选账号', () => {
    const form = mutationForm(zoneCreatePage(context))
    expect(form).toContain('action="/zones?account=a"')
    expect(form).toContain('type="hidden" name="account" value="a"')
    expect(form).not.toContain('<select')
    expect(form).toContain('账号A')
  })
  it('未选顶部账号时Zone创建仍可原生选择账号，action不夹带其它目标', () => {
    const form = mutationForm(zoneCreatePage({ ...context, accountId: undefined }))
    expect(form).toContain('action="/zones"')
    expect(form).toContain('<select id="account" name="account" required>')
    expect(form).toContain('value="b"')
  })
  it('账号删除必须先展开原生确认，说明只移除本地凭据，不回显密钥', () => {
    const html = accountsPanel([{ id: 'a', name: '<账号A>', cfAccountId: 'cf-a', scopes: null }], undefined, 'fixture-confirm')
    expect(html).toMatch(/<details class="delete-confirm"><summary[^>]*>删除<\/summary>[\s\S]*<form method="post" action="\/accounts\/a\/delete"/)
    expect(html).toContain('不会删除 Cloudflare 远端账号或资源')
    expect(html).toContain('&lt;账号A&gt;')
    expect(html).toContain('>确认删除</button>')
    expect(html).not.toMatch(/<details[^>]*\bopen\b/)
    expect(html).toContain('class="resource-table"')
    for (const label of ['账号名', 'CF Account ID', 'Token 权限', '操作']) expect(html).toContain(`data-label="${label}"`)
  })
  it('Workers删除需展开目标及绑定影响，仍保留原CSRF与官方ID', () => {
    const html = workerDomainListPage(context, [account], { status: 'ok', source: 'live', queriedAt: '2026-12-07T00:00:00Z', data: { items: [{ id: 'domain-a', name: 'worker.example.test', workerName: 'service-a', zoneId: zone.id, zoneName: zone.name, status: 'enabled' }], page: 1, pageSize: 50, total: 1, nextPage: null, outOfRange: false } }, [], {})
    expect(html).toMatch(/<details class="delete-confirm"><summary[^>]*>删除<\/summary>[\s\S]*worker\.example\.test[\s\S]*service-a[\s\S]*<form method="post"/)
    expect(html).toContain('解除域名绑定')
    expect(html).toContain('name="domain_id" value="domain-a"')
    expect(html).toContain('name="confirm_token" value="fixture-confirm"')
    expect(html).toContain('>确认删除</button>')
  })
  it('DNS数字控件提前拒绝越界值，合法TTL集合仍由后端最终校验', () => {
    const html = dnsFormPage(context, account, zone, { type: 'MX' })
    expect(html.match(/<input id="ttl"[^>]+>/)?.[0]).toMatch(/min="1" max="86400" step="1"/)
    expect(html.match(/<input id="priority"[^>]+>/)?.[0]).toMatch(/min="0" max="65535" step="1"/)
  })
  it('flatten CNAME不提供无效开启代理操作，其他字段仍可编辑且后端继续拒绝伪造代理', () => {
    const current = record({ type: 'CNAME', content: 'target.example.test', proxiable: true, priority: null, settings: { flatten_cname: true } })
    const html = dnsFormPage(context, account, zone, {}, current)
    expect(html).not.toContain('type="checkbox" name="proxied"')
    expect(html).toContain('CNAME 扁平化已开启，不能同时开启代理')
    expect(html).toContain('>确认保存</button>')
    const form = new FormData()
    for (const [key, value] of Object.entries({ type: 'CNAME', name: '@', content: 'target.example.test', ttl: '300', proxied: 'on' })) form.set(key, value)
    expect(() => parseDnsInput(form, zone.name, current)).toThrow()
  })
  it.each([['详情', dnsDetailPage], ['删除确认', dnsDeletePage]] as const)('%s展示MX的内容、TTL、代理与优先级，便于区分同名记录', (_name, render) => {
    const html = render(context, account, zone, record())
    expect(html).toContain('<dt>内容</dt><dd>mail.example.test</dd>')
    expect(html).toContain('<dt>TTL</dt><dd>300 秒</dd>')
    expect(html).toContain('<dt>代理</dt><dd>DNS-only</dd>')
    expect(html).toContain('<dt>MX优先级</dt><dd>10</dd>')
  })
  it.each([['创建', undefined], ['编辑', record({ type: 'A', content: '192.0.2.1', priority: null, proxiable: true })]] as const)('DNS%s的提交与返回链接在同一原生操作行', (_name, current) => {
    const form = mutationForm(dnsFormPage(context, account, zone, {}, current))
    expect(form).toMatch(/<div class="cell-actions">\s*<button[^>]*type="submit"[\s\S]*<a[^>]*>返回记录列表<\/a>\s*<\/div>/)
  })
  it('DNS删除提交与取消在同一原生操作行', () => {
    const form = mutationForm(dnsDeletePage(context, account, zone, record()))
    expect(form).toMatch(/<div class="cell-actions">\s*<button[^>]*type="submit"[\s\S]*<a[^>]*>取消<\/a>\s*<\/div>/)
  })
  it('删除TXT目标按原文本显示且转义，不把内容变成HTML', () => {
    const html = dnsDeletePage(context, account, zone, record({ type: 'TXT', content: '<img src=x onerror=alert(1)>\n  value  ', priority: null }))
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;\n  value  ')
    expect(html).not.toContain('<img src=x onerror=alert(1)>')
    expect(html).not.toContain('<dt>MX优先级</dt>')
  })
})
