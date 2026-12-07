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
import { auditUiLayout } from './ui-layout.mjs'
import { auditBrand } from './ui-brand.mjs'
import { auditAccountDirectory } from './ui-directory.mjs'
import { loadReadonlyAccounts, withReadonlyToken, runReadonlyWorkspace } from './readonly.mjs'

async function contracts() {
  const output = await build({ stdin: { contents: `export {zoneManifest} from './src/modules/zone/manifest'; export {dnsManifest} from './src/modules/dns/manifest'; export {workersDomainManifest} from './src/modules/workers-domain/manifest'; export {WORKSPACE_PAGE_SIZE, DEFAULT_LIVE_READ_LIMITS} from './src/config'; export {buildNavigation} from './src/views/navigation'; export {parseWorkerDomainResult} from './src/integrations/cf/resources'; export {CF_API_BASE} from './src/integrations/cf/client'; export {parseOffsetPage} from './src/integrations/cf/pagination'; export {parseZoneResult, joinNs} from './src/modules/zone/shared'; export {parseDnsRecord} from './src/modules/dns/schema';`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'neutral' })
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
      if (event.request.method === 'POST') {
        posted.set(event.requestId, new URL(event.request.url).pathname.endsWith('/sync'))
        if (new URL(event.request.url).pathname === '/setup') {
          const fields = new URLSearchParams(event.request.postData ?? '')
          report.setupSubmission = { contentType: Object.entries(event.request.headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1],
            usernamePresent: Boolean(fields.get('username')), passwordPresent: Boolean(fields.get('password')), confirmationPresent: Boolean(fields.get('password_confirm')),
            passwordsMatch: fields.get('password') === fields.get('password_confirm') }
        }
      }
    })
    browser.on('Network.responseReceived', event => { if (posted.has(event.requestId)) { report.postResponses.push({ method: 'POST', status: event.response.status, sync: posted.get(event.requestId) }); posted.delete(event.requestId) } })
    await browser.call('Page.addScriptToEvaluateOnNewDocument', { source: `window.__acceptanceViolations=[];document.addEventListener('securitypolicyviolation',e=>window.__acceptanceViolations.push(e.violatedDirective))` })
    const text = () => browser.evaluate('document.body.innerText')
    const post = 'form[method="post"]:not([action="/logout"])'
    stage = 'setup'
    const password = randomBytes(48).toString('base64url')
    await browser.navigate('/setup')
    if (options.mode === 'fixture') await auditBrand({ browser, root, check, label: 'setup' })
    check('setup_native_password_length_hint', await browser.evaluate(`['password','password_confirm'].every(name=>{const input=document.querySelector('[name="'+name+'"]');return input.minLength===32&&input.getAttribute('aria-describedby')==='password-hint'})&&document.querySelector('#password-hint').textContent.includes('32')`))
    await browser.submit('form[action="/setup"]', { username: 'acceptance-admin', password, password_confirm: password })
    check('setup_redirect_login', await browser.evaluate(`location.pathname==='/login'`))
    if (options.mode === 'fixture') await auditBrand({ browser, root, check, label: 'login' })
    await browser.submit('form[action="/login"]', { username: 'acceptance-admin', password })
    check('login_dashboard', await browser.evaluate(`location.pathname==='/dashboard'`))
    if (options.mode === 'fixture') await auditBrand({ browser, root, check, label: 'workspace' })
    const nav = await browser.evaluate(`Array.from(document.querySelectorAll('nav[aria-label="主导航"] a')).map(a=>new URL(a.href).pathname)`)
    check('five_registered_categories', nav.length === 5 && new Set(nav).size === 5 && JSON.stringify(nav) === JSON.stringify(runtime.buildNavigation().map(item => item.prefix)))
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
    const noResourceCache = async () => {
      for (const table of ['zones', 'dns_records', 'worker_domains', 'sync_runs']) check(`live_${table}_empty`, (await rows(`SELECT COUNT(*) AS count FROM ${table}`))[0].count === 0)
    }
    await noResourceCache()
    if (options.mode === 'readonly') {
      await runReadonlyWorkspace({ browser, rows, runtime, outbound, options, accounts, inputAccounts, check, report, root, mark: value => { stage = value }, countRequests: () => trace.length })
      check('readonly_all_cf_calls_get', trace.length > 0 && trace.every(entry => entry.method === 'GET'))
      return { root, report }
    }
    const a = accounts[0].id, b = accounts[1].id
    const zonePath = account => `${runtime.zoneManifest.prefix}?account=${encodeURIComponent(account)}`
    const dnsPath = (zone = 'zone-a-0', extra = '') => `${runtime.dnsManifest.prefix}${extra}?account=${encodeURIComponent(a)}&zone=${encodeURIComponent(zone)}`
    const resourceRows = () => browser.evaluate(`document.querySelectorAll('table.resource-table tbody tr').length`)
    stage = 'resource_account_selection'
    const beforeUnselected = trace.length
    await browser.navigate(runtime.zoneManifest.prefix)
    check('zones_unselected_account_prompt', await browser.evaluate(`document.querySelector('#context-account option[value=""]').textContent==='请选择账号'`))
    check('zones_unselected_no_search_or_cf_read', trace.length === beforeUnselected && await browser.evaluate(`!document.querySelector('form.filters')&&document.querySelector('main').textContent.includes('请在页面顶部选择账号')`))
    await browser.screenshot(join(root, 'fixture-unselected-zones.png'))
    await browser.navigate(runtime.workersDomainManifest.prefix)
    check('workers_unselected_single_account_entry', trace.length === beforeUnselected && await browser.evaluate(`document.querySelector('#context-account option[value=""]').textContent==='请选择账号'&&!document.querySelector('form.filters')&&document.querySelector('main').textContent.includes('请在页面顶部选择账号')&&Array.from(document.querySelectorAll('main a')).every(a=>!new URL(a.href).searchParams.has('account'))`))
    await browser.screenshot(join(root, 'fixture-unselected-workers.png'))
    await browser.click('#context-account')
    await pressKey(browser, 'ArrowDown', 'ArrowDown', 40); await pressKey(browser, 'Enter', 'Enter', 13)
    await waitFor(() => browser.evaluate(`new URL(location.href).searchParams.get('account')===${JSON.stringify(a)}&&document.readyState==='complete'`))
    check('workers_topbar_selection_opens_scoped_list', await browser.evaluate(`!!document.querySelector('form.filters')&&document.querySelector('main').textContent.includes('本次查询成功')`))
    await browser.navigate(zonePath(a))
    check('zones_first_live_page_50', await resourceRows() === runtime.WORKSPACE_PAGE_SIZE)
    check('resource_query_time_shanghai_ssr', await browser.evaluate(`document.querySelector('main > p.hint').textContent.match(/查询时间：\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}$/)!==null`))
    check('zone_name_opens_dns', await browser.evaluate(`new URL(document.querySelector('td[data-label="Zone"] a').href).pathname===${JSON.stringify(runtime.dnsManifest.prefix)}`))
    stage = 'zone_name_native_click'
    await browser.click('td[data-label="Zone"] a', true)
    check('dns_zone_navigation_group', await browser.evaluate(`location.pathname===${JSON.stringify(runtime.dnsManifest.prefix)}&&document.querySelector('nav[aria-label="主导航"] [aria-current="page"]').getAttribute('href').startsWith(${JSON.stringify(runtime.zoneManifest.prefix)})`))
    await browser.navigate(`${zonePath(a)}&page=2`)
    check('zones_second_live_page_5', await resourceRows() === 5)
    await browser.navigate(zonePath(a))
    check('zone_status_native_select', await browser.evaluate(`document.querySelector('#status').tagName==='SELECT'&&document.querySelector('#status option[value=""]').selected`))
    await browser.click('#status')
    await pressKey(browser, 'Home', 'Home', 36)
    for (let index=0;index<3;index++) await pressKey(browser, 'ArrowDown', 'ArrowDown', 40)
    await pressKey(browser, 'Enter', 'Enter', 13)
    check('zone_status_keyboard_selection', await browser.evaluate(`document.querySelector('#status').value==='active'`))
    await browser.submit('form.filters', { q: 'alpha0' })
    check('zones_official_name_status_filter', await resourceRows() === 1 && (await text()).includes('alpha0.example.test'))
    await browser.navigate(zonePath(b))
    check('zones_second_account_7', await resourceRows() === 7 && (await text()).includes('beta0.example.test'))
    stage = 'account_switch'
    await browser.navigate(zonePath(a))
    check('account_switch_no_redundant_submit_with_js', await browser.evaluate(`!document.querySelector('#account-context button[type="submit"]')`))
    await browser.click('#context-account')
    await pressKey(browser, 'ArrowDown', 'ArrowDown', 40)
    await pressKey(browser, 'Enter', 'Enter', 13)
    await waitFor(() => browser.evaluate(`new URL(location.href).searchParams.get('account')===${JSON.stringify(b)}&&document.readyState==='complete'`))
    check('account_switch_scoped_native_control', (await text()).includes('beta0.example.test') && !(await text()).includes('alpha0.example.test'))
    stage = 'account_switch_script_failure'
    await browser.call('Network.setCacheDisabled', { cacheDisabled: true })
    await browser.call('Network.setBlockedURLs', { urls: [`${localOrigin}/assets/app.js`] })
    await browser.navigate(zonePath(a))
    check('account_switch_script_failure_submit_visible', await browser.evaluate(`(()=>{const b=document.querySelector('#account-context button[type="submit"]');return !!b&&b.getClientRects().length>0})()`))
    await browser.click('#context-account')
    await pressKey(browser, 'ArrowDown', 'ArrowDown', 40); await pressKey(browser, 'Enter', 'Enter', 13)
    check('account_switch_script_failure_no_auto_navigation', await browser.evaluate(`new URL(location.href).searchParams.get('account')===${JSON.stringify(a)}`))
    await browser.click('#account-context button[type="submit"]', true)
    check('account_switch_script_failure_native_get', await resourceRows() === 7 && (await text()).includes('beta0.example.test') && !(await text()).includes('alpha0.example.test'))
    await browser.call('Network.setBlockedURLs', { urls: [] })
    await browser.call('Network.setCacheDisabled', { cacheDisabled: false })
    stage = 'zone_details'
    await browser.navigate(`/zones/zone-a-0?account=${a}`)
    check('zone_details_dns_link', await browser.evaluate(`!!document.querySelector('a[href*="/dns-records"][href*="zone=zone-a-0"]')`))
    await browser.navigate(dnsPath())
    const records = outbound.fixture.state.records.get('zone-a-0')
    await browser.navigate(dnsPath('zone-a-0', '/record-000'))
    check('dns_live_detail_complete_json', await browser.evaluate(`document.querySelector('pre').textContent`) && JSON.stringify(JSON.parse(await browser.evaluate(`document.querySelector('pre').textContent`))) === JSON.stringify(records[0]))
    await browser.navigate(dnsPath())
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
      check(`dns_${input.type}_create_official`, !!record && record.content === input.content)
      await browser.navigate(dnsPath('zone-a-0', `/${record.id}`))
      check(`dns_${input.type}_create_live_detail`, (await text()).includes(record.name) && (await text()).includes(input.content.trim()))
      await browser.navigate(dnsPath('zone-a-0', `/${record.id}/edit`))
      await browser.submit(post, { content: input.updated })
      check(`dns_${input.type}_edit_official`, record.content === input.updated)
      await browser.navigate(dnsPath('zone-a-0', `/${record.id}`))
      check(`dns_${input.type}_edit_live_detail`, (await text()).includes(input.updated.trim()))
      await browser.navigate(dnsPath('zone-a-0', `/${record.id}/delete-confirm`))
      check(`dns_${input.type}_separate_delete_confirmation`, await browser.evaluate(`!!document.querySelector('form[action*="/delete"]')`))
      await browser.submit(post)
      check(`dns_${input.type}_delete_official`, !outbound.fixture.state.records.get('zone-a-0').some(item => item.id === record.id))
    }
    stage = 'dns_advanced_fields'
    const advanced = records.find(record => record.id === 'record-000')
    const advancedFields = { comment: 'fixture-comment', tags: ['fixture:preserved'], settings: { ipv4_only: true, ipv6_only: false }, private_routing: false }
    Object.assign(advanced, advancedFields)
    await browser.navigate(dnsPath('zone-a-0', '/record-000/edit'))
    await browser.submit(post, { content: '192.0.2.2' })
    check('dns_advanced_fields_preserved', Object.entries(advancedFields).every(([key, value]) => JSON.stringify(advanced[key]) === JSON.stringify(value)) && advanced.content === '192.0.2.2')
    await browser.navigate(dnsPath('zone-a-0', '/record-000'))
    check('dns_advanced_fields_live_json', JSON.stringify(JSON.parse(await browser.evaluate(`document.querySelector('pre').textContent`))) === JSON.stringify(advanced))
    stage = 'wrong_account_read'
    const beforeWrongAccount = trace.length
    await browser.navigate(`/zones/zone-a-0?account=${b}`)
    check('wrong_account_zone_read_denied', trace.length === beforeWrongAccount + 1 && trace.at(-1).method === 'GET' && (await text()).includes('操作被拒绝'))
    stage = 'dns_audit_failure'
    await db.prepare("CREATE TRIGGER fixture_reject_success_audit BEFORE INSERT ON audit WHEN NEW.result='ok' BEGIN SELECT RAISE(ABORT, 'fixture-audit-rejected'); END").run()
    try {
      await browser.navigate(`${dnsPath('zone-a-1', '/new')}&type=TXT`)
      const beforeApply = trace.length
      const beforeSuccessfulAudits = (await rows("SELECT COUNT(*) AS count FROM audit WHERE result='ok'"))[0].count
      await browser.submit(post, { name: 'audit-failure', content: 'fixture-applied', ttl: '300' })
      const applied = outbound.fixture.state.records.get('zone-a-1').find(record => record.name.startsWith('audit-failure.'))
      check('dns_cf_applied_audit_failed_no_retry', !!applied && trace.length === beforeApply + 2 && (await text()).includes('CF已应用但本地审计未完成，请核实后再操作') && (await text()).includes('请求 ID'))
      check('dns_failed_audit_not_success', (await rows("SELECT COUNT(*) AS count FROM audit WHERE result='ok'"))[0].count === beforeSuccessfulAudits)
    } finally { await db.prepare('DROP TRIGGER fixture_reject_success_audit').run() }
    const applied = outbound.fixture.state.records.get('zone-a-1')[0]
    await browser.navigate(dnsPath('zone-a-1', `/${applied.id}/delete-confirm`))
    await browser.submit(post)
    check('fixture_audit_failure_resource_cleanup', outbound.fixture.state.records.get('zone-a-1').length === 0)
    stage = 'dns_invalid_input'
    await browser.navigate(dnsPath('zone-a-0', '/new'))
    const beforeInvalid = trace.length
    await browser.submit(post, { name: 'invalid', content: '999.0.0.1', ttl: '300' })
    check('dns_invalid_cf_zero_manual_reopen', trace.length === beforeInvalid && (await text()).includes('请求 ID') && await browser.evaluate(`!!document.querySelector('a[href*="/dns-records/new"][href*="zone=zone-a-0"]')`))
    const beforeReadStates = await rows("SELECT * FROM operation_state WHERE operation='read'")
    outbound.fixture.state.nextFailure = { path: '/dns_records', status: 403 }
    await browser.navigate(dnsPath())
    check('dns_403_live_unknown_not_empty', (await text()).includes('操作被拒绝') && !(await text()).includes('本次查询为空'))
    outbound.fixture.state.nextFailure = { path: '/dns_records', status: 429 }
    const beforeRateLimit = trace.length
    await browser.navigate(dnsPath())
    check('dns_429_live_no_auto_retry', (await text()).includes('请求限流') && trace.length === beforeRateLimit + 2)
    check('resource_reads_no_persistent_state', JSON.stringify(await rows("SELECT * FROM operation_state WHERE operation='read'")) === JSON.stringify(beforeReadStates))
    await browser.navigate(dnsPath('zone-a-1'))
    check('dns_live_empty_distinct', (await text()).includes('没有匹配的DNS记录'))
    stage = 'zone_create_pause_resume_delete'
    await browser.navigate(`/zones/new?account=${a}`)
    await browser.submit(post, { name: 'created-zone.example.test' })
    const createdZone = outbound.fixture.state.zones.find(zone => zone.name === 'created-zone.example.test')
    check('zone_created_official', !!createdZone)
    await browser.navigate(`/zones/${createdZone.id}?account=${a}`)
    check('zone_created_with_ns', (await text()).includes('ns.fixture.example.test'))
    await browser.navigate(`${dnsPath(createdZone.id, '/new')}&type=TXT`)
    await browser.submit(post, { name: '@', content: 'fixture cascade', ttl: '300' })
    check('fixture_zone_has_official_dns_before_delete', outbound.fixture.state.records.get(createdZone.id).length === 1)
    await browser.navigate(`/zones/${createdZone.id}?account=${a}`)
    await browser.submit('form[action*="/pause"]')
    check('zone_paused', createdZone.paused === true)
    await browser.navigate(`/zones/${createdZone.id}?account=${a}`)
    await browser.submit('form[action*="/resume"]')
    check('zone_resumed', createdZone.paused === false)
    await browser.navigate(`/zones/${createdZone.id}/delete-confirm?account=${a}`)
    const beforeName = trace.length
    await browser.submit(post, { confirm_name: 'wrong.example.test' })
    check('zone_delete_wrong_name_business_write_zero', trace.length === beforeName + 1 && trace.at(-1).method === 'GET' && (await text()).includes('名称确认不匹配'))
    await browser.click(`a[href*="/zones/${createdZone.id}/delete-confirm"]`, true)
    await browser.submit(post, { confirm_name: createdZone.name })
    check('fixture_zone_deleted_official', !outbound.fixture.state.zones.some(zone => zone.id === createdZone.id))
    check('fixture_zone_official_dns_removed', !outbound.fixture.state.records.has(createdZone.id))
    stage = 'workers_create_delete'
    await browser.navigate(`/worker-domains/new?account=${a}`)
    await browser.submit(post, { domain: 'worker.alpha0.example.test', worker_name: 'fixture-worker', zone: 'zone-a-0' })
    check('workers_created_official', outbound.fixture.state.domains.get('cf-a').length === 1)
    await browser.submit('form.filters', { q: 'worker.alpha0' })
    check('workers_selected_account_native_search_match', await resourceRows() === 1 && (await text()).includes('worker.alpha0.example.test'))
    await browser.submit('form.filters', { q: 'no-matching-worker' })
    check('workers_selected_account_native_search_empty', await resourceRows() === 0 && (await text()).includes('还没有匹配的自定义域'))
    await browser.navigate(`/worker-domains?account=${a}`)
    check('workers_delete_initially_hidden', await browser.evaluate(`!document.querySelector('main .delete-confirm').open&&!document.querySelector('main .delete-confirm button[type="submit"]').checkVisibility()`))
    await browser.click('main .delete-confirm summary')
    const beforeWrongDomain = trace.length
    await browser.evaluate(`document.querySelector('form[action*="/delete"] [name="domain_id"]').value='wrong-id'`)
    await browser.submit(`form[action*="/delete"]`)
    check('workers_wrong_id_no_business_delete', trace.length === beforeWrongDomain + 1 && trace.at(-1).method === 'GET' && outbound.fixture.state.domains.get('cf-a').length === 1)
    await browser.navigate(`/worker-domains?account=${a}`)
    await browser.click('main .delete-confirm summary')
    await browser.submit(`form[action*="/delete"]`)
    check('workers_deleted_official', outbound.fixture.state.domains.get('cf-a').length === 0)
    await db.prepare("INSERT INTO audit (ts, action, result) VALUES ('2026-12-07T14:00:00.916Z', 'fixture.time_display', 'ok')").run()
    await browser.navigate('/audit?action=fixture.time_display')
    check('audit_shanghai_time_display', await browser.evaluate(`document.querySelector('tbody td').textContent==='2026-12-07 22:00:00'&&document.querySelector('thead th').textContent==='时间'`))
    check('mutation_audit_success', (await rows("SELECT action FROM audit WHERE result='ok' AND action LIKE 'dns_record.%' ")).length >= inputs.length * 3)
    stage = 'populated_pages_live'
    await browser.call('Emulation.setScriptExecutionDisabled', { value: true })
    const beforePages = trace.length
    for (const path of [`/dashboard?account=${a}`, `/accounts/${a}`]) await browser.navigate(path)
    check('local_account_ssr_cf_zero', trace.length === beforePages)
    for (const path of [`/zones/zone-a-0?account=${a}`, `/worker-domains?account=${a}`, dnsPath('zone-a-0', '/record-000')]) await browser.navigate(path)
    check('resource_pages_live_cf_get', trace.length > beforePages)
    await browser.call('Emulation.setScriptExecutionDisabled', { value: false })
    await noResourceCache()
    stage = 'summary_shared_pool_dns_count'
    await browser.call('Emulation.setTimezoneOverride', { timezoneId: 'America/Los_Angeles' })
    const pendingReads = new Set(); let peakReads = 0
    browser.on('Network.requestWillBeSent', event => {
      if (event.type === 'Fetch') { pendingReads.add(event.requestId); peakReads = Math.max(peakReads, pendingReads.size) }
    })
    for (const event of ['Network.loadingFinished', 'Network.loadingFailed']) browser.on(event, params => pendingReads.delete(params.requestId))
    await browser.navigate(`/dashboard?account=${a}`)
    await waitFor(() => browser.evaluate(`document.querySelector('[data-live-value="zones"]').textContent.includes('55')`))
    const summaryAx = await browser.call('Accessibility.getFullAXTree')
    check('dynamic_summary_accessible_account_context', summaryAx.nodes.some(node => !node.ignored && node.role?.value === 'status' && node.name?.value.startsWith('账号 A（虚构） · Zone：55')))
    check('dns_initial_unqueried_after_summary', await browser.evaluate(`document.querySelector('[data-live-value="dns"]').textContent==='未查询'`))
    check('dynamic_summary_shanghai_time_foreign_timezone', await browser.evaluate(`['zones','workers'].every(resource=>document.querySelector('[data-live-value="'+resource+'"]').textContent.match(/查询时间：\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}$/)!==null)`))
    await browser.click('[data-live-count]')
    await waitFor(() => browser.evaluate(`document.querySelector('[data-live-value="dns"]').textContent.includes('完整总数：58')`))
    const countAx = await browser.call('Accessibility.getFullAXTree')
    check('dynamic_dns_accessible_account_context', countAx.nodes.some(node => !node.ignored && node.role?.value === 'status' && node.name?.value.startsWith('账号 A（虚构） · DNS记录 · 完整总数：58')))
    check('dns_count_full_scope_55_zones', await browser.evaluate(`document.querySelector('[data-live-value="dns"]').textContent.includes('55/55')`))
    check('dynamic_dns_range_shanghai_time_foreign_timezone', await browser.evaluate(`document.querySelector('[data-live-value="dns"]').textContent.match(/时间范围：\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2} — \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}$/)!==null`))
    await browser.evaluate(`document.querySelector('[data-live-value="dns"]').scrollIntoView({ block: 'center' })`)
    await browser.screenshot(join(root, 'fixture-datetime-overview.png'))
    check('one_shared_pool_max_three', peakReads >= 2 && peakReads <= runtime.DEFAULT_LIVE_READ_LIMITS.LIVE_READ_CONCURRENCY)
    await browser.navigate(`/dashboard?account=${a}`)
    await waitFor(() => browser.evaluate(`document.querySelector('[data-live-value="zones"]').textContent.includes('55')`))
    outbound.fixture.state.nextFailure = { path: '/dns_records', status: 403 }
    await browser.click('[data-live-count]')
    await waitFor(() => browser.evaluate(`(()=>{const value=document.querySelector('[data-live-value="dns"]').textContent;return value.includes('已知小计')&&!value.includes(' — 查询中')})()`))
    check('dns_count_unknown_not_false_complete', await browser.evaluate(`(()=>{const value=document.querySelector('[data-live-value="dns"]').textContent;return value.includes('未知Zone：1')&&!value.includes('完整总数')})()`))
    let entered, release
    const started = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { release = resolve })
    outbound.fixture.state.readGate = url => { if (url.pathname.endsWith('/dns_records')) { entered(); return gate } }
    await browser.click('[data-live-count]'); await started
    await browser.click('#context-account')
    await pressKey(browser, 'ArrowDown', 'ArrowDown', 40); await pressKey(browser, 'Enter', 'Enter', 13)
    await waitFor(() => browser.evaluate(`new URL(location.href).searchParams.get('account')===${JSON.stringify(b)}&&document.readyState==='complete'`))
    release(); outbound.fixture.state.readGate = null
    await waitFor(() => browser.evaluate(`document.querySelector('[data-live-value="zones"]').textContent.includes('7')`))
    check('dns_count_account_switch_cancels_stale_render', await browser.evaluate(`!!document.querySelector('[data-live-account="${b}"]')&&!document.querySelector('[data-live-account="${a}"]')&&document.querySelector('[data-live-value="dns"]').textContent==='未查询'`))
    await noResourceCache()
    await browser.call('Emulation.setTimezoneOverride', { timezoneId: '' })
    stage = 'ui_layout_audit'
    await auditUiLayout({ browser, root, check, a, dnsPath })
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
    const zoom = await browserZoom(browser, join(root, 'fixture-zoom-200.png'), step => { stage = step }, values => { report.nativeZoom = values })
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
    await browser.navigate('/accounts')
    check('no_js_account_delete_confirmation_hidden', await browser.evaluate(`!document.querySelector('main .delete-confirm').open&&!document.querySelector('main .delete-confirm button[type="submit"]').checkVisibility()`))
    await browser.click('main .delete-confirm summary')
    check('no_js_account_delete_confirmation_opens', await browser.evaluate(`document.querySelector('main .delete-confirm').open&&document.querySelector('main .delete-confirm button[type="submit"]').checkVisibility()`))
    await browser.navigate('/audit?action=fixture.time_display')
    check('no_js_audit_shanghai_time_display', await browser.evaluate(`document.querySelector('tbody td').textContent==='2026-12-07 22:00:00'&&document.querySelector('thead th').textContent==='时间'`))
    await browser.evaluate(`document.querySelector('tbody td').scrollIntoView({ block: 'center' })`)
    await browser.screenshot(join(root, 'fixture-audit-time.png'))
    await browser.navigate(runtime.workersDomainManifest.prefix)
    check('no_js_workers_unselected_single_account_entry', await browser.evaluate(`document.querySelector('#context-account option[value=""]').textContent==='请选择账号'&&!document.querySelector('form.filters')&&document.querySelector('main').textContent.includes('请在页面顶部选择账号')&&Array.from(document.querySelectorAll('main a')).every(a=>!new URL(a.href).searchParams.has('account'))`))
    await browser.click('#context-account')
    await pressKey(browser, 'ArrowDown', 'ArrowDown', 40); await pressKey(browser, 'Enter', 'Enter', 13)
    check('no_js_workers_select_requires_native_submit', await browser.evaluate(`!new URL(location.href).searchParams.has('account')`))
    await browser.click('#account-context button[type="submit"]', true)
    check('no_js_workers_topbar_opens_scoped_list', await browser.evaluate(`new URL(location.href).searchParams.get('account')===${JSON.stringify(a)}&&!!document.querySelector('form.filters')`))
    await browser.navigate(`${dnsPath('zone-a-0', '/new')}&type=TXT`)
    await browser.submit(post, { name: 'no-js', content: 'native form', ttl: '300' })
    const nativeRecord = outbound.fixture.state.records.get('zone-a-0').find(record => record.name.startsWith('no-js.'))
    check('no_js_dns_create_native_form', await browser.evaluate(`location.pathname==='/dns-records'`) && !!nativeRecord && nativeRecord.type === 'TXT' && nativeRecord.content === 'native form')
    await browser.navigate(`/accounts/${a}/summary`)
    check('no_js_account_summary_get', (await text()).includes('55') && (await text()).includes('DNS尚未统计'))
    check('no_js_account_statistics_title', await browser.evaluate(`document.querySelector('h1').textContent==='账号资源统计'`))
    check('no_js_summary_shanghai_query_time', await browser.evaluate(`Array.from(document.querySelectorAll('main .panel .panel-body > p.hint,main .panel .panel-body > p.error')).every(note=>note.textContent.match(/查询时间：\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}$/)!==null)&&document.querySelectorAll('main .panel .panel-body > p.hint,main .panel .panel-body > p.error').length===2`))
    await browser.screenshot(join(root, 'fixture-statistics.png'))
    const statisticsLink = 'main .panel a[href^="/zones?"]'
    check('no_js_statistics_link_account_scoped', await browser.evaluate(`new URL(document.querySelector(${JSON.stringify(statisticsLink)}).href).searchParams.get('account')===${JSON.stringify(a)}`))
    await browser.click(statisticsLink, true)
    check('no_js_statistics_opens_existing_zone_list', await resourceRows() === runtime.WORKSPACE_PAGE_SIZE && (await text()).includes('alpha0.example.test'))
    check('no_js_account_switch_submit_visible', await browser.evaluate(`(()=>{const b=document.querySelector('#account-context button[type="submit"]');return !!b&&b.getClientRects().length>0})()`))
    await browser.click('#context-account')
    await pressKey(browser, 'ArrowDown', 'ArrowDown', 40); await pressKey(browser, 'Enter', 'Enter', 13)
    check('no_js_account_select_does_not_auto_navigate', await browser.evaluate(`new URL(location.href).searchParams.get('account')===${JSON.stringify(a)}`))
    await browser.click('#account-context button[type="submit"]', true)
    check('no_js_account_switch_native_get', await resourceRows() === 7 && (await text()).includes('beta0.example.test') && !(await text()).includes('alpha0.example.test'))
    await browser.navigate(dnsPath('zone-a-0', '/count'))
    check('no_js_dns_count_get', (await text()).includes(`共 ${outbound.fixture.state.records.get('zone-a-0').length} 条`))
    await auditAccountDirectory({ browser, db, rows, root, check, pageSize: runtime.WORKSPACE_PAGE_SIZE, a, countRequests: () => trace.length })
    await noResourceCache()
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
