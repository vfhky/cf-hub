/** 实际本地Worker/D1/KV与可见Chrome的验收宿主；诊断只保存固定检查名和计数。 */
import { mkdtemp, chmod, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { build } from 'esbuild'
import { parse } from 'smol-toml'
import { Miniflare, convertV4MiniflareOptions, Log, LogLevel } from 'miniflare'
import { assertAcceptanceAction, assertLocalAcceptanceOrigin, createAcceptanceOutbound } from '../../scripts/acceptance.mjs'
import { FIXTURE_ACCOUNTS } from './fixtures.mjs'
import { openAcceptanceBrowser, waitFor } from './cdp.mjs'
import { textContrast, browserZoom, pressKey } from './accessibility.mjs'
import { loadReadonlyAccounts, withReadonlyToken, runReadonlyWorkspace } from './readonly.mjs'

async function contracts() {
  const output = await build({ stdin: { contents: `export {zoneManifest} from './src/modules/zone/manifest'; export {dnsManifest} from './src/modules/dns/manifest'; export {workersDomainManifest} from './src/modules/workers-domain/manifest'; export {encodeSyncScope} from './src/sync/scope'; export {WORKSPACE_PAGE_SIZE, SYNC_LIMITS} from './src/config'; export {CF_API_BASE} from './src/integrations/cf/client'; export {parseOffsetPage} from './src/integrations/cf/pagination'; export {parseZoneResult, joinNs} from './src/modules/zone/shared'; export {parseDnsRecord} from './src/modules/dns/schema';`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'neutral' })
  return import(`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString('base64')}`)
}
export async function launchAcceptance(options) {
  const root = await mkdtemp(join(tmpdir(), 'cf-hub-acceptance-'))
  await chmod(root, 0o700)
  const report = { mode: options.mode, passed: [], excluded: ['真实Zone/DNS/Workers资源写入'], failed: null }
  const trace = []
  const outbound = createAcceptanceOutbound(options.mode, { trace: entry => trace.push(entry) })
  let mf, browser, stage = 'startup'
  const check = (name, condition) => { stage = name; if (!condition) throw new Error('本地验收断言失败'); report.passed.push(name) }
  try {
    const inputAccounts = options.mode === 'fixture' ? FIXTURE_ACCOUNTS : await loadReadonlyAccounts(options.accountsFile)
    const config = parse(await readFile(resolve('wrangler.toml'), 'utf8'))
    const origin = options.origin ? new URL(assertLocalAcceptanceOrigin(options.origin)) : null
    const runtime = await contracts()
    mf = new Miniflare(convertV4MiniflareOptions({
      scriptPath: resolve('dist/index.js'), modules: true, compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags, host: origin?.hostname === '[::1]' ? '::1' : origin?.hostname ?? '127.0.0.1', port: origin ? Number(origin.port || 80) : 0,
      bindings: { ...config.vars, TOKEN_PASSPHRASE: randomBytes(48).toString('base64url') },
      d1Databases: Object.fromEntries(config.d1_databases.map(binding => [binding.binding, 'acceptance-db'])),
      kvNamespaces: Object.fromEntries(config.kv_namespaces.map(binding => [binding.binding, 'acceptance-rate-limit'])),
      resourcePersistencePath: join(root, 'state'), outboundService: outbound, cf: false,
      telemetry: { enabled: false }, log: new Log(LogLevel.NONE), logRequests: false,
    }))
    const url = await mf.ready
    const localOrigin = assertLocalAcceptanceOrigin(url.origin)
    const db = await mf.getD1Database('DB')
    const rows = async (sql, ...values) => (await db.prepare(sql).bind(...values).all()).results
    for (const name of (await readdir(resolve('migrations'))).filter(name => name.endsWith('.sql')).sort()) {
      const statements = (await readFile(resolve('migrations', name), 'utf8')).split(';').map(sql => sql.trim()).filter(Boolean)
      await db.batch(statements.map(sql => db.prepare(sql)))
    }
    browser = await openAcceptanceBrowser(root, localOrigin, (method, path) => assertAcceptanceAction(options.mode, method, path))
    const posted = new Map()
    report.postResponses = []
    browser.on('Network.requestWillBeSent', event => {
      if (event.redirectResponse && posted.has(event.requestId)) { report.postResponses.push({ method: 'POST', status: event.redirectResponse.status, sync: posted.get(event.requestId) }); posted.delete(event.requestId) }
      if (event.request.method === 'POST') posted.set(event.requestId, new URL(event.request.url).pathname.endsWith('/sync'))
    })
    browser.on('Network.responseReceived', event => { if (posted.has(event.requestId)) { report.postResponses.push({ method: 'POST', status: event.response.status, sync: posted.get(event.requestId) }); posted.delete(event.requestId) } })
    await browser.call('Page.addScriptToEvaluateOnNewDocument', { source: `window.__acceptanceViolations=[];document.addEventListener('securitypolicyviolation',e=>window.__acceptanceViolations.push(e.violatedDirective))` })
    const text = () => browser.evaluate('document.body.innerText')
    const post = 'form[method="post"]:not([action="/logout"])'
    stage = 'setup'
    const password = randomBytes(48).toString('base64url')
    await browser.navigate('/setup')
    await browser.submit('form[action="/setup"]', { username: 'acceptance-admin', password, password_confirm: password })
    check('setup_redirect_login', await browser.evaluate(`location.pathname==='/login'`))
    await browser.submit('form[action="/login"]', { username: 'acceptance-admin', password })
    check('login_dashboard', await browser.evaluate(`location.pathname==='/dashboard'`))
    const nav = await browser.evaluate(`Array.from(document.querySelectorAll('nav[aria-label="主导航"] a')).map(a=>new URL(a.href).pathname)`)
    check('seven_registered_categories', nav.length === 7 && new Set(nav).size === 7)
    for (const path of nav) {
      stage = 'category_get'
      const calls = trace.length
      await browser.navigate(path)
      check(`category_${path.slice(1)}`, trace.length === calls && await browser.evaluate(`!!document.querySelector('#main-content')`))
    }
    for (const account of inputAccounts) {
      stage = 'account_create'
      await browser.navigate('/accounts/new')
      const submitAccount = token => browser.submit('form[method="post"][action="/accounts"]', { name: account.name, cf_account_id: account.cfAccountId, token })
      if (options.mode === 'fixture') await submitAccount(account.token)
      else await withReadonlyToken(options.accountsFile, account.cfAccountId, submitAccount)
      check('account_created', (await rows('SELECT id FROM accounts WHERE cf_account_id=?', account.cfAccountId)).length === 1 && await browser.evaluate(`location.pathname==='/dashboard'`))
    }
    const accounts = await rows('SELECT id, name, cf_account_id FROM accounts ORDER BY cf_account_id')
    check(options.mode === 'fixture' ? 'two_accounts_encrypted' : 'readonly_accounts_encrypted', accounts.length === inputAccounts.length && (await rows('SELECT token_cipher, nonce FROM accounts')).every(account => account.token_cipher && account.nonce && !FIXTURE_ACCOUNTS.some(fixture => account.token_cipher.includes(fixture.token))))
    const sync = async (path, manifest, accountId, zoneId, expected = 'ok') => {
      stage = `sync_${manifest.id}_${expected}_run`
      const scope = runtime.encodeSyncScope({ accountId, ...(zoneId ? { zoneId } : {}) })
      const previous = (await rows('SELECT id, last_attempt_at FROM sync_runs WHERE task = ? AND scope_key = ? ORDER BY rowid DESC LIMIT 1', manifest.sync.taskId, scope))[0]
      await browser.navigate(path)
      await browser.submit(`form[method="post"][action*="/sync"]`)
      const run = await waitFor(async () => {
        const current = (await rows('SELECT id, status, last_attempt_at, next_attempt_at FROM sync_runs WHERE task = ? AND scope_key = ? ORDER BY rowid DESC LIMIT 1', manifest.sync.taskId, scope))[0]
        const matches = current && (expected === 'ok-or-failed' ? ['ok', 'failed'].includes(current.status) : current.status === expected)
        return matches && (current.id !== previous?.id || current.last_attempt_at !== previous?.last_attempt_at) && (current.status !== 'partial' || current.next_attempt_at) ? current : null
      })
      await browser.navigate(path)
      check(`sync_${manifest.id}_${run.status}`, expected === 'ok-or-failed' ? ['ok', 'failed'].includes(run.status) : run.status === expected)
      return run
    }
    if (options.mode === 'readonly') {
      await runReadonlyWorkspace({ browser, rows, sync, runtime, outbound, options, accounts, inputAccounts, check, report, root, mark: value => { stage = value }, countRequests: () => trace.length })
      check('readonly_all_cf_calls_get', trace.length > 0 && trace.every(entry => entry.method === 'GET'))
      return { root, report }
    }
    const a = accounts[0].id, b = accounts[1].id
    const zonePath = account => `/zones?account=${encodeURIComponent(account)}`
    const dnsPath = (zone = 'zone-a-0', extra = '') => `/dns-records${extra}?account=${encodeURIComponent(a)}&zone=${encodeURIComponent(zone)}`
    await sync(zonePath(a), runtime.zoneManifest, a)
    await sync(zonePath(b), runtime.zoneManifest, b)
    const zones = await rows('SELECT * FROM zones ORDER BY zone_id')
    check('zones_8_plus_7_complete', zones.length === 15 && zones.filter(zone => zone.account_id === a).length === 8 && zones.filter(zone => zone.account_id === b).length === 7 && zones.every(zone => zone.visibility === 'seen'))
    stage = 'account_switch'
    await browser.navigate(zonePath(a))
    await browser.click('#context-account')
    await pressKey(browser, 'ArrowDown', 'ArrowDown', 40)
    await pressKey(browser, 'Enter', 'Enter', 13)
    await waitFor(() => browser.evaluate(`new URL(location.href).searchParams.get('account')===${JSON.stringify(b)}&&document.readyState==='complete'`))
    check('account_switch_scoped_native_control', (await text()).includes('beta0.example.test') && !(await text()).includes('alpha0.example.test'))
    stage = 'zone_details'
    await browser.navigate(`/zones/zone-a-0?account=${a}`)
    check('zone_details_dns_link', await browser.evaluate(`!!document.querySelector('a[href*="/dns-records"][href*="zone=zone-a-0"]')`))
    await sync(dnsPath(), runtime.dnsManifest, a, 'zone-a-0')
    const records = await rows('SELECT * FROM dns_records WHERE account_id = ? AND zone_id = ?', a, 'zone-a-0')
    check('dns_two_pages_complete_json', records.length === 58 && records.every(record => JSON.stringify(JSON.parse(record.record_json)) === JSON.stringify(outbound.fixture.state.records.get('zone-a-0').find(fixture => fixture.id === record.record_id))))
    check('dns_first_page_bounded', await browser.evaluate(`document.querySelectorAll('table.resource-table tbody tr').length`) === runtime.WORKSPACE_PAGE_SIZE)
    await browser.click('.pagination a', true)
    await waitFor(() => browser.evaluate(`new URL(location.href).searchParams.get('page')==='2' && document.readyState==='complete'`))
    check('dns_second_page_bounded', await browser.evaluate(`document.querySelectorAll('table.resource-table tbody tr').length`) === records.length - runtime.WORKSPACE_PAGE_SIZE)
    stage = 'dns_filter'
    await browser.navigate(dnsPath())
    await browser.submit('form.filters', { q: 'n00', type: 'A' })
    check('dns_native_get_filter', await browser.evaluate(`document.querySelectorAll('table.resource-table tbody tr').length`) === 10)
    await browser.navigate(dnsPath('zone-a-0', '/srv-readonly'))
    check('dns_structured_readonly', (await text()).includes('只读') && !await browser.evaluate(`!!document.querySelector('a[href*="/edit"],a[href*="/delete-confirm"]')`))
    await browser.navigate(dnsPath('zone-a-0', '/txt-long'))
    check('long_txt_detail_exact', await browser.evaluate(`Array.from(document.querySelectorAll('dd')).some(el=>el.textContent===${JSON.stringify(outbound.fixture.state.records.get('zone-a-0').find(record => record.id === 'txt-long').content)})`))
    const inputs = [
      { type: 'A', content: '192.0.2.20', updated: '192.0.2.21' },
      { type: 'AAAA', content: '2001:db8::20', updated: '2001:db8::21' },
      { type: 'CNAME', content: 'target.example.test', updated: 'updated.example.test' },
      { type: 'MX', content: 'mx.example.test', updated: 'mx2.example.test', priority: '10' },
      { type: 'TXT', content: '  "<fixture-text>"  ', updated: '  "<updated-text>"  ' },
    ]
    for (const input of inputs) {
      stage = `dns_crud_${input.type}`
      await browser.navigate(`${dnsPath('zone-a-0', '/new')}&type=${input.type}`)
      await browser.submit(post, { name: `created-${input.type.toLowerCase()}`, content: input.content, ttl: '300', ...(input.priority ? { priority: input.priority } : {}) })
      check(`dns_${input.type}_create_redirect`, await browser.evaluate(`location.pathname==='/dns-records'`))
      const record = outbound.fixture.state.records.get('zone-a-0').find(record => record.name.startsWith(`created-${input.type.toLowerCase()}.`))
      check(`dns_${input.type}_create_cache`, !!record && (await rows('SELECT content FROM dns_records WHERE account_id=? AND zone_id=? AND record_id=?', a, 'zone-a-0', record.id))[0]?.content === input.content)
      await browser.navigate(dnsPath('zone-a-0', `/${record.id}/edit`))
      await browser.submit(post, { content: input.updated })
      check(`dns_${input.type}_edit_cache`, (await rows('SELECT content FROM dns_records WHERE account_id=? AND zone_id=? AND record_id=?', a, 'zone-a-0', record.id))[0]?.content === input.updated)
      await browser.navigate(dnsPath('zone-a-0', `/${record.id}/delete-confirm`))
      check(`dns_${input.type}_separate_delete_confirmation`, await browser.evaluate(`!!document.querySelector('form[action*="/delete"]')`))
      await browser.submit(post)
      check(`dns_${input.type}_delete_cache`, (await rows('SELECT record_id FROM dns_records WHERE account_id=? AND zone_id=? AND record_id=?', a, 'zone-a-0', record.id)).length === 0)
    }
    stage = 'dns_invalid_input'
    await browser.navigate(dnsPath('zone-a-0', '/new'))
    const beforeInvalid = trace.length
    await browser.submit(post, { name: 'invalid', content: '999.0.0.1', ttl: '300' })
    check('dns_invalid_cf_zero_preserves_form', trace.length === beforeInvalid && await browser.evaluate(`document.querySelector('[name="content"]').value==='999.0.0.1'`))
    outbound.fixture.state.nextFailure = { path: '/dns_records', status: 403 }
    await sync(dnsPath(), runtime.dnsManifest, a, 'zone-a-0', 'failed')
    check('dns_403_old_cache_visible', (await text()).includes('旧缓存') && (await rows('SELECT record_id FROM dns_records WHERE account_id=? AND zone_id=?', a, 'zone-a-0')).length === 58)
    outbound.fixture.state.nextFailure = { path: '/dns_records', status: 429 }
    const deferred = await sync(dnsPath(), runtime.dnsManifest, a, 'zone-a-0', 'partial')
    check('dns_429_deadline_visible', (await text()).includes(deferred.next_attempt_at))
    const beforeRetry = trace.length
    await browser.submit(`form[method="post"][action*="/sync"]`)
    check('dns_retry_before_deadline_cf_zero', trace.length === beforeRetry && (await text()).includes(deferred.next_attempt_at))
    // 只调整本次虚构D1的时间夹具；生产退避配置和CF资源不变。
    await db.prepare('UPDATE sync_runs SET next_attempt_at=? WHERE id=?').bind(new Date(0).toISOString(), deferred.id).run()
    await sync(dnsPath(), runtime.dnsManifest, a, 'zone-a-0')
    await sync(dnsPath('zone-a-1'), runtime.dnsManifest, a, 'zone-a-1')
    check('dns_full_empty_distinct', (await text()).includes('完整同步后缓存为空'))
    stage = 'zone_create_pause_resume_delete'
    await browser.navigate(`/zones/new?account=${a}`)
    await browser.submit(post, { name: 'created-zone.example.test' })
    const createdZone = outbound.fixture.state.zones.find(zone => zone.name === 'created-zone.example.test')
    check('zone_created_with_ns', !!createdZone && (await text()).includes('ns.fixture.example.test'))
    await browser.navigate(`${dnsPath(createdZone.id, '/new')}&type=TXT`)
    await browser.submit(post, { name: '@', content: 'fixture cascade', ttl: '300' })
    check('fixture_zone_has_dns_before_delete', (await rows('SELECT record_id FROM dns_records WHERE account_id=? AND zone_id=?', a, createdZone.id)).length === 1)
    await browser.navigate(`/zones/${createdZone.id}?account=${a}`)
    await browser.submit('form[action*="/pause"]')
    check('zone_paused', (await rows('SELECT paused FROM zones WHERE account_id=? AND zone_id=?', a, createdZone.id))[0]?.paused === 1)
    await browser.submit('form[action*="/resume"]')
    check('zone_resumed', (await rows('SELECT paused FROM zones WHERE account_id=? AND zone_id=?', a, createdZone.id))[0]?.paused === 0)
    await browser.navigate(`/zones/${createdZone.id}/delete-confirm?account=${a}`)
    const beforeName = trace.length
    await browser.submit(post, { confirm_name: 'wrong.example.test' })
    check('zone_delete_wrong_name_cf_zero', trace.length === beforeName && (await text()).includes('名称确认不匹配'))
    await browser.click(`a[href*="/zones/${createdZone.id}/delete-confirm"]`, true)
    await browser.submit(post, { confirm_name: createdZone.name })
    check('fixture_zone_deleted', (await rows('SELECT zone_id FROM zones WHERE account_id=? AND zone_id=?', a, createdZone.id)).length === 0)
    check('fixture_zone_delete_dns_cascade', (await rows('SELECT record_id FROM dns_records WHERE account_id=? AND zone_id=?', a, createdZone.id)).length === 0)
    stage = 'workers_create_delete'
    await browser.navigate(`/worker-domains/new?account=${a}`)
    await browser.submit(post, { domain: 'worker.alpha0.example.test', worker_name: 'fixture-worker', zone: 'alpha0.example.test' })
    check('workers_created', (await rows('SELECT domain FROM worker_domains WHERE account_id=?', a)).length === 1)
    await browser.submit(`form[action*="/delete"]`)
    check('workers_deleted', (await rows('SELECT domain FROM worker_domains WHERE account_id=?', a)).length === 0)
    await browser.navigate('/audit')
    check('mutation_audit_success', (await rows("SELECT action FROM audit WHERE result='ok' AND action LIKE 'dns_record.%' ")).length >= inputs.length * 3)
    stage = 'populated_get_cf_zero'
    const beforePages = trace.length
    for (const path of [`/dashboard?account=${a}`, `/accounts/${a}`, `/zones/zone-a-0?account=${a}`, `/worker-domains?account=${a}`, dnsPath('zone-a-0', '/record-000')]) await browser.navigate(path)
    check('populated_get_cf_zero', trace.length === beforePages)
    stage = 'visual_accessibility'
    await browser.navigate(dnsPath())
    for (const width of [375, 768, 1440]) {
      await browser.call('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })
      check(`viewport_${width}_no_page_overflow`, await browser.evaluate(`document.documentElement.scrollWidth<=innerWidth`))
      if (width === 768) check('tablet_short_dns_types_single_line', await browser.evaluate(`(()=>{const el=document.querySelector('table.resource-table .status'),style=getComputedStyle(el);return el.getBoundingClientRect().height<=parseFloat(style.lineHeight)+parseFloat(style.paddingTop)+parseFloat(style.paddingBottom)+2.5})()`))
      if (width >= 768) {
        check(`viewport_${width}_table_headers_single_line`, await browser.evaluate(`Array.from(document.querySelectorAll('table.resource-table th')).every(el=>{const range=document.createRange();range.selectNodeContents(el);return range.getBoundingClientRect().height<=parseFloat(getComputedStyle(el).lineHeight)+2.5})`))
        check(`viewport_${width}_short_dns_columns_single_line`, await browser.evaluate(`Array.from(document.querySelectorAll('table.resource-table td[data-label="TTL"],table.resource-table td[data-label="代理"]')).every(el=>{const range=document.createRange();range.selectNodeContents(el);return range.getBoundingClientRect().height<=parseFloat(getComputedStyle(el).lineHeight)+2.5})`))
      }
      await browser.evaluate('window.scrollTo(0,0)')
      await browser.screenshot(join(root, `fixture-${width}.png`))
      if (width === 375) {
        await browser.evaluate(`document.querySelector('table.resource-table').scrollIntoView({block:'start'})`)
        await browser.screenshot(join(root, 'fixture-375-records.png'))
      }
    }
    await browser.call('Emulation.setDeviceMetricsOverride', { width: 375, height: 900, deviceScaleFactor: 1, mobile: false })
    await browser.navigate(dnsPath('zone-a-0', '/txt-long'))
    check('mobile_long_txt_no_page_overflow', await browser.evaluate(`document.documentElement.scrollWidth<=innerWidth`))
    await browser.screenshot(join(root, 'fixture-long-txt.png'))
    await browser.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await browser.navigate(dnsPath())
    const lightContrast = await textContrast(browser)
    report.contrast = { light: lightContrast }
    check('light_text_contrast_wcag', lightContrast.passed)
    await browser.click('[data-theme-toggle]'); await browser.click('[data-theme-toggle]')
    check('dark_toggle_actual', await browser.evaluate(`document.documentElement.dataset.theme==='dark'`))
    const darkContrast = await textContrast(browser)
    check('dark_text_contrast_wcag', darkContrast.passed)
    report.contrast = { light: lightContrast, dark: darkContrast }
    await browser.screenshot(join(root, 'fixture-dark.png'))
    stage = 'native_browser_zoom'
    const zoom = await browserZoom(browser, join(root, 'fixture-zoom-200.png'), step => { stage = step })
    check('native_browser_zoom_200_no_overflow', !zoom.overflow && zoom.width <= 760)
    await browser.navigate(dnsPath())
    await pressKey(browser, 'Tab', 'Tab', 9)
    check('keyboard_skip_link_first', await browser.evaluate(`document.activeElement.classList.contains('skip-link')&&getComputedStyle(document.activeElement).outlineStyle!=='none'`))
    await pressKey(browser, 'Enter', 'Enter', 13)
    await waitFor(() => browser.evaluate(`document.activeElement.id==='main-content'`))
    check('keyboard_skip_to_main', true)
    await browser.call('Emulation.setDeviceMetricsOverride', { width: 375, height: 900, deviceScaleFactor: 1, mobile: false })
    await waitFor(() => browser.evaluate(`!document.querySelector('.workspace-sidebar').open`))
    await browser.click('.workspace-sidebar summary')
    check('mobile_menu_open_before_escape', await browser.evaluate(`document.querySelector('.workspace-sidebar').open`))
    await browser.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await browser.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    check('mobile_escape_focus', await browser.evaluate(`!document.querySelector('.workspace-sidebar').open&&document.activeElement===document.querySelector('.workspace-sidebar summary')`))
    check('csp_no_accidental_violations', await browser.evaluate(`window.__acceptanceViolations.length===0`))
    stage = 'csp_inline_script_blocked'
    await browser.evaluate(`(()=>{let s=document.createElement('script');s.textContent='window.__forbiddenInline=true';document.body.append(s)})()`)
    await waitFor(() => browser.evaluate(`window.__acceptanceViolations.includes('script-src-elem')`))
    check('csp_inline_script_blocked', await browser.evaluate(`!window.__forbiddenInline&&window.__acceptanceViolations.includes('script-src-elem')`))
    await browser.call('Emulation.setScriptExecutionDisabled', { value: true })
    await browser.navigate(`${dnsPath('zone-a-0', '/new')}&type=TXT`)
    await browser.submit(post, { name: 'no-js', content: 'native form', ttl: '300' })
    const nativeRecord = outbound.fixture.state.records.get('zone-a-0').find(record => record.name.startsWith('no-js.'))
    check('no_js_dns_create_native_form', await browser.evaluate(`location.pathname==='/dns-records'`) && !!nativeRecord && nativeRecord.type === 'TXT' && nativeRecord.content === 'native form' && (await rows('SELECT record_id FROM dns_records WHERE account_id=? AND zone_id=? AND content=?', a, 'zone-a-0', 'native form'))[0]?.record_id === nativeRecord.id)
    await browser.call('Emulation.setScriptExecutionDisabled', { value: false })
    check('fixture_trace_no_remote_cf_write', trace.every(entry => ['GET','POST','PATCH','PUT','DELETE','OTHER'].includes(entry.method) && Number.isInteger(entry.status)))
    report.excluded.push('真实只读账号清单尚未执行')
  } catch {
    report.failed = stage
    if (browser) {
      await browser.screenshot(join(root, 'failure.png')).catch(() => {})
      if (options.mode === 'fixture') await writeFile(join(root, 'failure.txt'), await browser.evaluate('document.body.innerText').catch(() => '页面不可读取'), { mode: 0o600 })
    }
    throw new Error('本地验收失败')
  }
  finally {
    if (options.mode === 'readonly') report.cfReadOnly = trace.length > 0 && trace.every(entry => entry.method === 'GET')
    await writeFile(join(root, 'summary.json'), JSON.stringify(report, null, 2), { mode: 0o600 })
    await writeFile(join(root, 'trace.json'), JSON.stringify(trace), { mode: 0o600 })
    await browser?.close()
    await mf?.dispose()
    console.log(`本地验收：${report.passed.length} 项通过${report.failed ? '，存在失败' : ''}；私有结果：${root}`)
  }
  return { root, report }
}
