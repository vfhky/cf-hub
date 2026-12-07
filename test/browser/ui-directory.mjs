/** 在禁用页面JS时验证完整本地账号目录；额外账号只用于本机分页，不发CF请求。 */
import { join } from 'node:path'
import { pressKey } from './accessibility.mjs'

export async function auditAccountDirectory({ browser, db, rows, root, check, pageSize, a, countRequests }) {
  await browser.navigate(`/zones?account=${encodeURIComponent(a)}`)
  await browser.click('#status')
  await pressKey(browser, 'Home', 'Home', 36)
  for (let index=0;index<3;index++) await pressKey(browser, 'ArrowDown', 'ArrowDown', 40)
  await pressKey(browser, 'Enter', 'Enter', 13)
  await browser.submit('form.filters', { q: 'alpha0' })
  check('no_js_status_native_get_filter', await browser.evaluate(`new URL(location.href).searchParams.get('status')==='active'&&document.querySelectorAll('table.resource-table tbody tr').length===1`))
  const extra = pageSize + 3
  await db.batch(Array.from({ length: extra }, (_, index) => {
    const suffix = String(index+1).padStart(3, '0')
    return db.prepare('INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)')
      .bind(`directory-${suffix}`, `zz-fixture-${suffix}`, `cf-directory-${suffix}`, 'fixture-sealed-placeholder', 'fixture-nonce-placeholder')
  }))
  const target = `directory-${String(extra).padStart(3, '0')}`
  await browser.navigate(`/zones?account=${encodeURIComponent(a)}`)
  const beforeDirectory = countRequests()
  check('account_directory_later_account_not_in_top_page', await browser.evaluate(`!document.querySelector('#context-account option[value="${target}"]')`))
  await browser.click('#account-context a[href="/accounts"]', true)
  check('account_directory_native_unfiltered_first_page', await browser.evaluate(`location.pathname==='/accounts'&&!new URL(location.href).searchParams.has('account')&&document.querySelectorAll('table.resource-table tbody tr').length===${pageSize}`))
  await browser.click('nav.pagination a[href="/accounts?page=2"]', true)
  check('account_directory_native_second_page', await browser.evaluate(`new URL(location.href).searchParams.get('page')==='2'&&document.querySelectorAll('table.resource-table tbody tr').length===5&&document.documentElement.scrollWidth<=innerWidth`))
  await browser.evaluate(`document.querySelector('table.resource-table').scrollIntoView({block:'start'})`)
  await browser.screenshot(join(root, 'fixture-account-directory-page-2.png'))
  await browser.click(`td[data-label="账号名"] a[href="/accounts/${target}"]`, true)
  check('account_directory_later_detail_selected', await browser.evaluate(`document.querySelector('#context-account').value==='${target}'&&!!document.querySelector('main a[href="/zones?account=${target}"]')&&!!document.querySelector('main a[href="/worker-domains?account=${target}"]')`))
  await browser.click('#account-context a[href="/accounts"]', true)
  await browser.click('nav.pagination a[href="/accounts?page=2"]', true)
  await browser.click(`td a[href="/dashboard?account=${target}"]`, true)
  check('account_directory_later_scoped_dashboard', await browser.evaluate(`document.querySelector('#context-account').value==='${target}'&&document.querySelectorAll('tbody tr').length===1`))
  await browser.click('#account-context a[href="/accounts"]', true)
  await browser.click('main .delete-confirm summary')
  const form = 'main .delete-confirm[open] form'
  // 缺失确认字段模拟失效表单；实际POST必须拒绝删除并保留分页恢复入口。
  await browser.evaluate(`document.querySelector('${form} input[name="confirm_token"]').remove()`)
  await browser.submit(form)
  check('account_delete_rejected_page_keeps_pagination', await browser.evaluate(`document.querySelector('main').textContent.includes('需要二次确认')&&document.querySelectorAll('tbody tr').length===${pageSize}&&!!document.querySelector('nav.pagination a[href="/accounts?page=2"]')&&document.querySelector('nav.pagination').textContent.includes('共 ${extra+2} 条')`))
  check('account_delete_rejected_does_not_remove_row', (await rows('SELECT COUNT(*) AS count FROM accounts'))[0].count===extra+2)
  await browser.evaluate(`document.querySelector('nav.pagination').scrollIntoView({block:'end'})`)
  await browser.screenshot(join(root, 'fixture-account-delete-rejected-pagination.png'))
  await browser.click('nav.pagination a[href="/accounts?page=2"]', true)
  check('account_delete_rejected_native_recovery_next_page', await browser.evaluate(`document.querySelectorAll('tbody tr').length===5&&!!document.querySelector('td[data-label="账号名"] a[href="/accounts/${target}"]')`))
  check('account_directory_no_cf_read_or_write', countRequests()===beforeDirectory)
}
