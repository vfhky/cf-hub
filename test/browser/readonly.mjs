/** 私有账号只临时用于表单或单次官方GET；不复制配置、不记录资源原文。 */
import { readFile, stat } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { URL } from 'node:url'
import { join } from 'node:path'

export function parseReadonlyAccounts(text) {
  const accounts = [], ids = new Set()
  for (const line of text.split(/\r?\n/).map(value => value.trim()).filter(value => value && !value.startsWith('#'))) {
    const parts = line.split(/\s+/)
    if (parts.length !== 3 || !/^[a-f0-9]{32}$/i.test(parts[1]) || ids.has(parts[1])) throw new Error('私有账号配置无效')
    ids.add(parts[1]); accounts.push({ name: parts[0], cfAccountId: parts[1], token: parts[2] })
  }
  if (!accounts.length) throw new Error('私有账号配置无效')
  return accounts
}
async function readAccounts(file) {
  try {
    const info = await stat(file)
    if (!info.isFile() || (info.mode & 0o077)) throw new Error()
    return parseReadonlyAccounts(await readFile(file, 'utf8'))
  } catch { throw new Error('私有账号配置无效') }
}
export async function loadReadonlyAccounts(file) {
  const accounts = await readAccounts(file)
  try { return accounts.map(({ name, cfAccountId }) => ({ name, cfAccountId })) }
  finally { for (const account of accounts) account.token = '' }
}
export async function withReadonlyToken(file, accountId, action) {
  const accounts = await readAccounts(file)
  let token = accounts.find(account => account.cfAccountId === accountId)?.token
  for (const account of accounts) account.token = ''
  if (!token) throw new Error('私有账号配置无效')
  try { return await action(token) }
  catch { throw new Error('只读验收调用失败') }
  finally { token = '' }
}
export async function readReadonlyPages(reader, path) {
  const collected = [], ids = new Set()
  let page = 1, frozen
  try {
    while (page !== null) {
      const url = new URL(`${reader.base}${path}`)
      url.searchParams.set('page', String(page)); url.searchParams.set('per_page', String(reader.pageSize))
      const response = await withReadonlyToken(reader.file, reader.accountId, token => reader.outbound(new Request(url.href, { method: 'GET', headers: { authorization: `Bearer ${token}` } })))
      if (!response.ok) throw new Error()
      const envelope = await response.json()
      if (envelope.success !== true || !Array.isArray(envelope.result)) throw new Error()
      const proof = reader.parseOffsetPage(envelope.result_info, page, reader.pageSize, envelope.result.length)
      const totals = { total: proof.total, pages: proof.totalPages }
      if (frozen && !isDeepStrictEqual(frozen, totals)) throw new Error()
      frozen ??= totals
      for (const record of envelope.result) {
        if (!record || typeof record.id !== 'string' || !record.id || ids.has(record.id)) throw new Error()
        ids.add(record.id); collected.push(record)
      }
      page = proof.nextPage
    }
    return collected
  } catch { throw new Error('官方只读快照无效') }
}
export function dnsLivePageMatches(items, records, parseRecord) {
  try {
    if (items.length !== records.length || new Set(items.map(row => row.id)).size !== items.length) return false
    return records.every(raw => {
      const row = items.find(row => row.id === raw.id), record = parseRecord(raw)
      return row && isDeepStrictEqual(row.raw, raw)
        && ['type', 'name', 'content', 'ttl', 'priority', 'proxied', 'proxiable'].every(field => row[field] === record[field])
    })
  } catch { return false }
}

/** 真实账号逐字段实时GET对账；变化或权限拒绝标为不完整，不依赖缓存及同步终态。 */
export async function runReadonlyWorkspace({ browser, rows, runtime, outbound, options, accounts, inputAccounts, check, report, root, mark, countRequests }) {
  report.readonly = []; report.blocked = []
  await browser.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  for (const [index, input] of inputAccounts.entries()) {
    const account = accounts.find(account => account.cf_account_id === input.cfAccountId)
    const zonePath = `${runtime.zoneManifest.prefix}?account=${encodeURIComponent(account.id)}`
    const reader = { file: options.accountsFile, accountId: input.cfAccountId, base: runtime.CF_API_BASE, pageSize: runtime.WORKSPACE_PAGE_SIZE, parseOffsetPage: runtime.parseOffsetPage, outbound }
    const read = path => withReadonlyToken(options.accountsFile, input.cfAccountId, token => outbound(new Request(`${runtime.CF_API_BASE}${path}`, { method: 'GET', headers: { authorization: `Bearer ${token}` } })))
    mark('readonly_official_zones')
    const listPath = `/zones?${new URLSearchParams({ 'account.id': input.cfAccountId, order: 'name', direction: 'asc' })}`
    const rawZones = await readReadonlyPages(reader, listPath), zones = runtime.parseZoneResult(rawZones)
    check('readonly_zones_official_scope', zones.every(zone => zone.accountId === input.cfAccountId))
    const beforeZonePages = countRequests(), renderedZones = []
    for (let page = 1; page <= Math.max(1, Math.ceil(zones.length / runtime.WORKSPACE_PAGE_SIZE)); page++) {
      await browser.navigate(`${zonePath}&page=${page}`)
      renderedZones.push(...await browser.evaluate(`Array.from(document.querySelectorAll('td[data-label="Zone"] a')).map(a=>({id:new URL(a.href).searchParams.get('zone'),name:a.textContent,account:new URL(a.href).searchParams.get('account')}))`))
    }
    check('readonly_zones_ui_full_scope', renderedZones.length === zones.length && new Set(renderedZones.map(zone => zone.id)).size === zones.length && renderedZones.every(row => row.account === account.id && zones.some(zone => zone.id === row.id && zone.name === row.name)) && countRequests() > beforeZonePages)
    let dnsCount = 0, blockedZones = 0
    for (const [zoneIndex, zone] of zones.entries()) {
      const dnsPath = `${runtime.dnsManifest.prefix}?${new URLSearchParams({ account: account.id, zone: zone.id })}`
      mark('readonly_official_dns')
      const probe = await read(`/zones/${encodeURIComponent(zone.id)}/dns_records?per_page=${runtime.DEFAULT_LIVE_READ_LIMITS.DNS_COUNT_PAGE_SIZE}`)
      if (probe.status === 403) {
        await browser.navigate(dnsPath)
        check('readonly_dns_official_403_visible_not_empty', await browser.evaluate(`document.body.innerText.includes('读取失败')&&document.body.innerText.includes('操作被拒绝')&&!document.body.innerText.includes('本次查询为空')`))
        report.blocked.push({ account: index + 1, zone: zoneIndex + 1, reason: 'dns_read_forbidden', httpStatus: 403 }); blockedZones++
        continue
      }
      if (!probe.ok) throw new Error('官方只读快照无效')
      const records = await readReadonlyPages(reader, `/zones/${encodeURIComponent(zone.id)}/dns_records`)
      const beforeDnsPages = countRequests(), rendered = []
      for (let page = 1; page <= Math.max(1, Math.ceil(records.length / runtime.WORKSPACE_PAGE_SIZE)); page++) {
        await browser.navigate(`${dnsPath}&page=${page}`)
        rendered.push(...await browser.evaluate(`Array.from(document.querySelectorAll('table.resource-table tbody tr')).map(row=>{const link=row.querySelector('td[data-label="名称"] a'),url=new URL(link.href);const text=label=>{const cell=row.querySelector('td[data-label="'+label+'"]').cloneNode(true);cell.querySelectorAll('[aria-hidden="true"]').forEach(el=>el.remove());return cell.textContent};return {id:decodeURIComponent(url.pathname.split('/').pop()),account:url.searchParams.get('account'),zone:url.searchParams.get('zone'),type:text('类型').trim(),name:link.textContent,content:text('内容'),ttl:text('TTL'),proxied:text('代理')}})`))
      }
      check('readonly_dns_ui_all_pages_fields', rendered.length === records.length && new Set(rendered.map(row => row.id)).size === records.length && rendered.every(row => {
        const raw = records.find(record => record.id === row.id)
        return raw && row.account === account.id && row.zone === zone.id && row.type === raw.type && row.name === raw.name && row.content === (typeof raw.content === 'string' ? raw.content : '未返回')
          && row.ttl === (raw.ttl === 1 ? 'Auto' : `${raw.ttl} 秒`) && row.proxied === (typeof raw.proxied !== 'boolean' ? '未知' : raw.proxied ? '已代理' : 'DNS-only')
      }))
      const details = []
      for (const record of records) {
        await browser.navigate(`${runtime.dnsManifest.prefix}/${encodeURIComponent(record.id)}?${new URLSearchParams({ account: account.id, zone: zone.id })}`)
        details.push(runtime.parseDnsRecord(await browser.evaluate(`JSON.parse(document.querySelector('pre').textContent)`)))
      }
      check('readonly_dns_detail_complete_json', dnsLivePageMatches(details, records, runtime.parseDnsRecord))
      check('readonly_dns_pages_live_cf_get', countRequests() > beforeDnsPages)
      mark('readonly_dns_changed_incomplete')
      check('readonly_dns_unchanged_during_check', isDeepStrictEqual(records, await readReadonlyPages(reader, `/zones/${encodeURIComponent(zone.id)}/dns_records`)))
      dnsCount += records.length
      if (zoneIndex === 0) { await browser.navigate(dnsPath); await browser.screenshot(join(root, `readonly-account-${index + 1}.png`)) }
    }
    mark('readonly_workers_live')
    const workersResponse = await read(`/accounts/${encodeURIComponent(input.cfAccountId)}/workers/domains`)
    const envelope = await workersResponse.json()
    if (!workersResponse.ok || envelope.success !== true) throw new Error('官方只读快照无效')
    const workers = runtime.parseWorkerDomainResult(envelope.result), renderedWorkers = []
    for (let page = 1; page <= Math.max(1, Math.ceil(workers.length / runtime.WORKSPACE_PAGE_SIZE)); page++) {
      await browser.navigate(`${runtime.workersDomainManifest.prefix}?account=${encodeURIComponent(account.id)}&page=${page}`)
      renderedWorkers.push(...await browser.evaluate(`Array.from(document.querySelectorAll('input[name="domain_id"]')).map(el=>({id:el.value,hostname:decodeURIComponent(new URL(el.form.action).pathname.split('/').slice(-2)[0])}))`))
    }
    check('readonly_workers_full_scope', renderedWorkers.length === workers.length && renderedWorkers.every(row => workers.some(worker => worker.id === row.id && worker.name === row.hostname)))
    mark('readonly_zones_changed_incomplete')
    check('readonly_zones_unchanged_during_check', isDeepStrictEqual(rawZones, await readReadonlyPages(reader, listPath)))
    report.readonly.push({ account: index + 1, zones: zones.length, workers: workers.length, dnsRecords: blockedZones ? null : dnsCount, verifiedDnsRecords: dnsCount, dnsZonesVerified: zones.length - blockedZones, dnsZonesBlocked: blockedZones })
  }
  for (const table of ['zones', 'dns_records', 'worker_domains', 'sync_runs']) check(`readonly_${table}_unchanged_empty`, (await rows(`SELECT COUNT(*) AS count FROM ${table}`))[0].count === 0)
  if (report.blocked.length) { report.excluded.push('部分真实DNS清单因官方403未能读取'); mark('readonly_dns_permissions'); throw new Error('真实DNS读取权限不足') }
}
