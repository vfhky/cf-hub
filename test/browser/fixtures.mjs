/** 虚构CF上游只存在于Node验收宿主，不向产品注入测试配置或绑定。 */
export const FIXTURE_ACCOUNTS = [
  { name: '账号 A（虚构）', cfAccountId: 'cf-a', token: 'fixture-token-a' },
  { name: '账号 B（虚构）', cfAccountId: 'cf-b', token: 'fixture-token-b' },
]
function result(value, info) { return Response.json({ success: true, result: value, ...(info ? { result_info: info } : {}) }) }
function rejected(status = 403) { return Response.json({ success: false, errors: [{ ...(status === 403 ? { code: 9109 } : {}), message: 'fixture request rejected' }] }, { status }) }
function page(items, url) {
  const size = Number(url.searchParams.get('per_page') ?? 50), index = Number(url.searchParams.get('page') ?? 1)
  const values = items.slice((index - 1) * size, index * size)
  return result(values, { page: index, per_page: size, count: values.length, total_count: items.length, total_pages: Math.max(1, Math.ceil(items.length / size)) })
}
export function createFixtureUpstream() {
  const zones = FIXTURE_ACCOUNTS.flatMap((account, index) => Array.from({ length: index === 0 ? 55 : 7 }, (_, i) => ({
    id: `zone-${index === 0 ? 'a' : 'b'}-${i}`, name: `${index === 0 ? 'alpha' : 'beta'}${i}.example.test`,
    account: { id: account.cfAccountId }, status: 'active', paused: false, name_servers: ['ns1.fixture.example.test', 'ns2.fixture.example.test'],
  })))
  const records = new Map(zones.map(zone => [zone.id, []]))
  records.set('zone-a-0', [...Array.from({ length: 55 }, (_, i) => ({ id: `record-${String(i).padStart(3, '0')}`, type: 'A',
    name: `n${String(i).padStart(3, '0')}.alpha0.example.test`, content: '192.0.2.1', ttl: 300, proxied: false, proxiable: true, meta: {}, settings: {} })),
    { id: 'txt-long', type: 'TXT', name: 'text.alpha0.example.test', content: 'fixture-long-text-'.repeat(250), ttl: 1, proxied: false, proxiable: false, meta: {} },
    { id: 'srv-readonly', type: 'SRV', name: '_fixture._tcp.alpha0.example.test', ttl: 300, proxied: false, proxiable: false, meta: {}, data: { priority: 0, weight: 5, port: 443, target: 'srv.example.test' } },
    { id: 'https-readonly', type: 'HTTPS', name: 'https.alpha0.example.test', ttl: 300, proxied: false, proxiable: false, meta: {}, data: { priority: 1, target: '.', value: 'alpn=h2' } }])
  const domains = new Map(FIXTURE_ACCOUNTS.map(account => [account.cfAccountId, []]))
  let sequence = 0
  const state = { zones, records, domains, nextFailure: null, readGate: null }
  const handle = async request => {
    const url = new URL(request.url), path = url.pathname.replace(/^\/client\/v4/, '')
    if (state.nextFailure && path.includes(state.nextFailure.path)) { const status = state.nextFailure.status; state.nextFailure = null; return rejected(status) }
    const account = FIXTURE_ACCOUNTS.find(account => request.headers.get('authorization') === `Bearer ${account.token}`)
    if (!account) return rejected()
    if (request.method === 'GET') await state.readGate?.(url)
    if (path === '/user/tokens/verify') return result({ id: 'fixture-verification', status: 'active' })
    if (path === '/zones' && request.method === 'GET') return page(zones.filter(zone => zone.account.id === account.cfAccountId
      && zone.account.id === url.searchParams.get('account.id')
      && (!url.searchParams.has('name') || zone.name.includes(url.searchParams.get('name').replace(/^contains:/, '')))
      && (!url.searchParams.has('status') || zone.status === url.searchParams.get('status')))
      .sort((a, b) => a.name.localeCompare(b.name)), url)
    if (path === '/zones' && request.method === 'POST') {
      const body = await request.json()
      if (!domains.has(body.account?.id) || body.account.id !== account.cfAccountId) return rejected()
      const zone = { id: `created-zone-${++sequence}`, name: body.name, account: body.account, status: 'pending', paused: false, name_servers: ['ns.fixture.example.test'] }
      zones.push(zone); records.set(zone.id, []); return result(zone)
    }
    const zoneMatch = /^\/zones\/([^/]+)$/.exec(path)
    if (zoneMatch) {
      const zone = zones.find(value => value.id === zoneMatch[1])
      if (!zone) return rejected(404)
      if (zone.account.id !== account.cfAccountId) return rejected()
      if (request.method === 'PATCH') Object.assign(zone, await request.json())
      if (request.method === 'DELETE') { zones.splice(zones.indexOf(zone), 1); records.delete(zone.id); return result({ id: zone.id }) }
      return result(zone)
    }
    const dns = /^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/.exec(path)
    if (dns) {
      const list = records.get(dns[1])
      if (!list) return rejected(404)
      if (zones.find(zone => zone.id === dns[1])?.account.id !== account.cfAccountId) return rejected()
      const record = list.find(value => value.id === dns[2])
      if (request.method === 'GET') return dns[2] ? record ? result(record) : rejected(404) : page(list.filter(record =>
        (!url.searchParams.has('name.contains') || record.name.includes(url.searchParams.get('name.contains')))
        && (!url.searchParams.has('type') || record.type === url.searchParams.get('type'))), url)
      if (request.method === 'POST') {
        const body = await request.json()
        const created = { ...body, id: `created-record-${++sequence}`, proxied: body.proxied ?? false, proxiable: ['A', 'AAAA', 'CNAME'].includes(body.type), meta: {} }
        list.push(created); return result(created)
      }
      if (!record) return rejected(404)
      if (request.method === 'DELETE') { list.splice(list.indexOf(record), 1); return result({ id: record.id }) }
      if (request.method === 'PATCH') { Object.assign(record, await request.json()); return result(record) }
    }
    const worker = /^\/accounts\/([^/]+)\/workers\/domains(?:\/([^/]+))?$/.exec(path)
    if (worker) {
      const list = domains.get(worker[1])
      if (!list) return rejected(404)
      if (worker[1] !== account.cfAccountId) return rejected()
      if (request.method === 'GET') return result(list)
      if (request.method === 'PUT') {
        const body = await request.json()
        if (!zones.some(zone => zone.id === body.zone_id && zone.account.id === worker[1])) return rejected()
        const domain = { id: `created-domain-${++sequence}`, hostname: body.hostname, service: body.service, zone_id: body.zone_id, enabled: true }
        list.push(domain); return result(domain)
      }
      const index = list.findIndex(domain => domain.id === worker[2])
      if (request.method === 'DELETE' && index >= 0) { const [domain] = list.splice(index, 1); return result({ id: domain.id }) }
    }
    return rejected(404)
  }
  handle.state = state
  return handle
}
