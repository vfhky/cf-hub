import { describe, expect, it } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { URL } from 'node:url'
import { parseOffsetPage } from '../../src/integrations/cf/pagination'
import { parseDnsRecord } from '../../src/modules/dns/schema'

const accountId = 'a'.repeat(32)
async function api() {
  const value = await import(new URL('../browser/readonly.mjs', import.meta.url).href).catch(() => null)
  expect(value?.parseReadonlyAccounts, '真实只读验收读取器尚未实现').toBeTypeOf('function')
  return value!
}
async function privateFile(mode = 0o600) {
  const root = await mkdtemp(join(tmpdir(), 'cf-hub-readonly-contract-'))
  const path = join(root, 'accounts')
  await writeFile(path, `fixture-a ${accountId} fixture-private-token\n`, { mode })
  return path
}
describe('真实只读验收安全契约', () => {
  it('按三列解析私有账号文件，公开元数据不带Token', async () => {
    const module = await api()
    expect(module.parseReadonlyAccounts(`# fixture\nfixture-a ${accountId} fixture-private-token\n`)).toEqual([{ name: 'fixture-a', cfAccountId: accountId, token: 'fixture-private-token' }])
    expect(await module.loadReadonlyAccounts(await privateFile())).toEqual([{ name: 'fixture-a', cfAccountId: accountId }])
  })
  it.each(['', '# fixture', 'fixture-a private', `fixture-a ${accountId}`, `fixture-a ${accountId} private extra`, `fixture-a ${accountId} private\nfixture-b ${accountId} other`])('畸形或重复账号固定失败，不输出原始值', async text => {
    const module = await api()
    expect(() => module.parseReadonlyAccounts(text)).toThrow('私有账号配置无效')
  })
  it('拒绝非私有权限的账号文件', async () => {
    const module = await api()
    await expect(module.loadReadonlyAccounts(await privateFile(0o644))).rejects.toThrow('私有账号配置无效')
  })
  it('Token只提供给单次回调，不出现在元数据或固定错误中', async () => {
    const module = await api(), path = await privateFile()
    const length = await module.withReadonlyToken(path, accountId, (token: string) => token.length)
    expect(length).toBe('fixture-private-token'.length)
    await expect(module.withReadonlyToken(path, 'unknown', () => null)).rejects.toThrow('私有账号配置无效')
  })
  it('独立官方GET分页收集完整快照并拒绝重复ID', async () => {
    const module = await api(), path = await privateFile()
    let duplicate = false
    const reader = { file: path, accountId, base: 'https://api.cloudflare.com/client/v4', pageSize: 2, parseOffsetPage,
      outbound: async (request: Request) => {
        expect(request.method).toBe('GET')
        const page = Number(new URL(request.url).searchParams.get('page'))
        return Response.json({ success: true, result: page === 1 ? [{ id: 'one' }, { id: 'two' }] : [{ id: duplicate ? 'two' : 'three' }], result_info: { page, per_page: 2, count: page === 1 ? 2 : 1, total_count: 3, total_pages: 2 } })
      } }
    expect(await module.readReadonlyPages(reader, '/zones')).toEqual([{ id: 'one' }, { id: 'two' }, { id: 'three' }])
    duplicate = true
    await expect(module.readReadonlyPages(reader, '/zones')).rejects.toThrow('官方只读快照无效')
  })
  it('DNS对账核对三元身份、全部列与完整JSON，忽略对象键顺序', async () => {
    const module = await api()
    const record = { id: 'fixture-record', type: 'TXT', name: 'fixture.example.test', content: '', ttl: 1, proxied: false, proxiable: false, comment: 'fixture-comment', meta: {} }
    const cached = { account_id: 'local-a', zone_id: 'fixture-zone', record_id: record.id, type: record.type, name: record.name, content: '', ttl: 1, priority: null, proxied: 0, proxiable: 0, record_json: JSON.stringify(Object.fromEntries(Object.entries(record).reverse())) }
    const target = { accountId: 'local-a', zoneId: 'fixture-zone' }
    expect(module.dnsSnapshotMatches([cached], [record], target, parseDnsRecord)).toBe(true)
    for (const changed of [{ ...cached, account_id: 'local-b' }, { ...cached, zone_id: 'other' }, { ...cached, ttl: 300 }, { ...cached, record_json: JSON.stringify({ ...record, comment: '' }) }]) expect(module.dnsSnapshotMatches([changed], [record], target, parseDnsRecord)).toBe(false)
    expect(module.dnsSnapshotMatches([], [record], target, parseDnsRecord)).toBe(false)
  })
})
