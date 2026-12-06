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
export function dnsSnapshotMatches(cached, records, target, parseRecord) {
  try {
    if (cached.length !== records.length || new Set(cached.map(row => row.record_id)).size !== cached.length) return false
    return records.every(raw => {
      const row = cached.find(row => row.account_id === target.accountId && row.zone_id === target.zoneId && row.record_id === raw.id)
      const record = parseRecord(raw)
      return row && isDeepStrictEqual(JSON.parse(row.record_json), raw)
        && ['type', 'name', 'content', 'ttl', 'priority'].every(field => row[field] === record[field])
        && ['proxied', 'proxiable'].every(field => row[field] === (record[field] === null ? null : Number(record[field])))
    })
  } catch { return false }
}

/** 真实账号只做同步和逐字段GET对账；本地表单与官方出口各自拒绝业务写入。 */
export async function runReadonlyWorkspace({ browser, rows, sync, runtime, outbound, options, accounts, inputAccounts, check, report, root, mark, countRequests }) {
  report.readonly = []
  report.blocked = []
  await browser.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  for (const [index, input] of inputAccounts.entries()) {
    const account = accounts.find(account => account.cf_account_id === input.cfAccountId)
    const zonePath = `${runtime.zoneManifest.prefix}?account=${encodeURIComponent(account.id)}`
    await sync(zonePath, runtime.zoneManifest, account.id)
    const reader = { file: options.accountsFile, accountId: input.cfAccountId, base: runtime.CF_API_BASE, pageSize: runtime.WORKSPACE_PAGE_SIZE, parseOffsetPage: runtime.parseOffsetPage, outbound }
    mark('readonly_official_zones')
    const rawZones = await readReadonlyPages(reader, `/zones?${new URLSearchParams({ 'account.id': input.cfAccountId })}`)
    const zones = runtime.parseZoneResult(rawZones)
    const cachedZones = await rows('SELECT * FROM zones WHERE account_id=?', account.id)
    check('readonly_zones_full_cache_fields', rawZones.every(zone => zone.account?.id === input.cfAccountId) && cachedZones.length === zones.length && zones.every(zone => {
      const row = cachedZones.find(row => row.zone_id === zone.id)
      return row && row.visibility === 'seen' && row.name === zone.name && row.status === zone.status && row.paused === (zone.paused === null ? null : Number(zone.paused))
        && row.assigned_ns === runtime.joinNs(zone.name_servers) && row.ns_delegation === (zone.ns_delegation ?? null) && row.expires_at === (zone.expires_at ?? null)
    }))
    const beforeZonePages = countRequests(), renderedZones = []
    for (let page = 1; page <= Math.max(1, Math.ceil(zones.length / runtime.WORKSPACE_PAGE_SIZE)); page++) {
      await browser.navigate(`${zonePath}&page=${page}`)
      renderedZones.push(...await browser.evaluate(`Array.from(document.querySelectorAll('td[data-label="Zone"] a')).map(a=>({id:decodeURIComponent(new URL(a.href).pathname.split('/').pop()),name:a.textContent,account:new URL(a.href).searchParams.get('account')}))`))
    }
    check('readonly_zones_ui_full_scope', renderedZones.length === zones.length && new Set(renderedZones.map(zone => zone.id)).size === zones.length && renderedZones.every(row => row.account === account.id && zones.some(zone => zone.id === row.id && zone.name === row.name)) && countRequests() === beforeZonePages)
    let dnsCount = 0, blockedZones = 0
    for (const [zoneIndex, zone] of zones.entries()) {
      const dnsPath = `${runtime.dnsManifest.prefix}?${new URLSearchParams({ account: account.id, zone: zone.id })}`
      await browser.navigate(`${runtime.zoneManifest.prefix}/${encodeURIComponent(zone.id)}?account=${encodeURIComponent(account.id)}`)
      await browser.click(`a[href*="${runtime.dnsManifest.prefix}"][href*="zone=${encodeURIComponent(zone.id)}"]`, true)
      const run = await sync(dnsPath, runtime.dnsManifest, account.id, zone.id, 'ok-or-failed')
      if (run.status === 'failed') {
        mark('readonly_dns_failure_state')
        const state = (await rows('SELECT result, kind, http_status FROM operation_state WHERE module=? AND account_id=? AND zone_id=? AND operation=?', runtime.dnsManifest.id, account.id, zone.id, 'read'))[0]
        const response = await withReadonlyToken(options.accountsFile, input.cfAccountId, token => outbound(new Request(`${runtime.CF_API_BASE}/zones/${encodeURIComponent(zone.id)}/dns_records?per_page=${runtime.WORKSPACE_PAGE_SIZE}`, { method: 'GET', headers: { authorization: `Bearer ${token}` } })))
        check('readonly_dns_official_403_visible_not_empty', response.status === 403 && state?.result === 'failed' && state.kind === 'missing_scope' && state.http_status === 403 && await browser.evaluate(`document.body.innerText.includes('最近同步失败')&&!document.body.innerText.includes('完整同步后缓存为空')`))
        report.blocked.push({ account: index + 1, zone: zoneIndex + 1, reason: 'dns_read_forbidden', httpStatus: 403 })
        blockedZones++
        continue
      }
      mark('readonly_official_dns')
      const records = await readReadonlyPages(reader, `/zones/${encodeURIComponent(zone.id)}/dns_records`)
      const cached = await rows('SELECT * FROM dns_records WHERE account_id=? AND zone_id=?', account.id, zone.id)
      check('readonly_dns_full_cache_json_and_fields', dnsSnapshotMatches(cached, records, { accountId: account.id, zoneId: zone.id }, runtime.parseDnsRecord))
      dnsCount += records.length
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
      for (const record of records) {
        await browser.navigate(`${runtime.dnsManifest.prefix}/${encodeURIComponent(record.id)}?${new URLSearchParams({ account: account.id, zone: zone.id })}`)
        const detail = await browser.evaluate(`JSON.parse(document.querySelector('pre').textContent)`)
        check('readonly_dns_detail_complete_json', isDeepStrictEqual(detail, record))
      }
      check('readonly_dns_get_cf_zero', countRequests() === beforeDnsPages)
      if (zone === zones[0]) { await browser.navigate(dnsPath); await browser.screenshot(join(root, `readonly-account-${index + 1}.png`)) }
    }
    report.readonly.push({ account: index + 1, zones: zones.length, dnsRecords: blockedZones ? null : dnsCount, verifiedDnsRecords: dnsCount, dnsZonesVerified: zones.length - blockedZones, dnsZonesBlocked: blockedZones })
  }
  if (report.blocked.length) {
    report.excluded.push('部分真实DNS清单因官方403未能读取')
    mark('readonly_dns_permissions')
    throw new Error('真实DNS读取权限不足')
  }
}
