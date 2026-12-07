/** 界面回归只读取本机fixture页面；实际CSS几何、原生控件与键盘行为一起验收。 */
import { join } from 'node:path'
import { waitFor } from './cdp.mjs'

export async function auditUiLayout({ browser, root, check, a, dnsPath }) {
  const alignment = []
  for (const width of [375, 768, 1024, 1440]) {
    await browser.call('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false })
    await browser.navigate(`/zones/zone-a-0?account=${a}`)
    alignment.push(await browser.evaluate(`(() => {
      const buttons=[...document.querySelectorAll('.panel-body .cell-actions .btn')];
      return buttons.length===4&&buttons.every(el=>Math.abs(el.getBoundingClientRect().height-44)<2);
    })()`))
    await browser.navigate(`${dnsPath('zone-a-0', '/new')}&type=MX`)
    alignment.push(await browser.evaluate(`(() => {
      const input=document.querySelector('[name="name"]'),area=document.querySelector('[name="content"]');
      const rect=input.getBoundingClientRect(),other=area.getBoundingClientRect();
      return rect.height>=44&&rect.height<=50&&(other.left>=rect.right-2?Math.abs(rect.top-other.top)<2:other.top>=rect.bottom);
    })()`))
    if (width===1440) await browser.screenshot(join(root, 'fixture-ui-control-alignment.png'))
  }
  check('ui_nested_actions_and_form_controls_aligned', alignment.every(Boolean))
  await browser.navigate(`/dashboard?account=${a}`)
  await waitFor(() => browser.evaluate(`document.querySelector('[data-live-value="zones"]').textContent.includes('55')`))
  for (const width of [375, 768, 1024, 1440]) {
    await browser.call('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false })
    check(`ui_${width}_stat_value_and_context_separate`, await browser.evaluate(`(() => {
      const totals=[...document.querySelectorAll('[data-live-total]')];
      return totals.length===3&&totals.every(el=>{
        const number=el.querySelector('[data-live-total-number]'),meta=el.querySelector('[data-live-total-meta]');
        return number&&meta&&parseFloat(getComputedStyle(number).fontSize)>parseFloat(getComputedStyle(meta).fontSize)&&!number.textContent.includes('未完成账号');
      })&&document.documentElement.scrollWidth<=innerWidth;
    })()`))
    check(`ui_${width}_live_cells_no_duplicate_account_name`, await browser.evaluate(`(() => {
      const row=document.querySelector('[data-live-account]'),cells=[...row.querySelectorAll('[data-live-value]')];
      return cells.every(el=>!el.textContent.includes(row.dataset.liveLabel))&&cells.filter(el=>el.dataset.liveValue!=='dns').every(el=>el.getAttribute('aria-label').includes(row.dataset.liveLabel));
    })()`))
    await browser.evaluate(`window.scrollTo(0,0)`)
    await browser.screenshot(join(root, `fixture-ui-overview-${width}.png`))
  }
  const paths = [
    ['/accounts', 'accounts'], ['/accounts/new', 'account-new'], [`/accounts/${a}`, 'account-detail'], [`/accounts/${a}/summary`, 'statistics'],
    [`/zones?account=${a}`, 'zones'], [`/zones/zone-a-0?account=${a}`, 'zone-detail'], [`/zones/new?account=${a}`, 'zone-new'],
    [`/zones/zone-a-0/delete-confirm?account=${a}`, 'zone-delete'],
    ['/worker-domains', 'workers-empty'], [`/worker-domains/new?account=${a}`, 'worker-new'],
    [dnsPath(), 'dns'], [`${dnsPath('zone-a-0', '/new')}&type=MX`, 'dns-new'],
    [dnsPath('zone-a-0', '/record-000/edit'), 'dns-edit'], [dnsPath('zone-a-0', '/record-000/delete-confirm'), 'dns-delete'],
    [dnsPath('zone-a-0', '/txt-long'), 'dns-detail'], ['/audit', 'audit'], ['/sync-runs', 'history'],
  ]
  for (const width of [375, 768, 1024, 1440]) {
    await browser.call('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false })
    for (const [path, name] of paths) {
      await browser.navigate(path)
      check(`ui_${width}_${name}_no_page_overflow`, await browser.evaluate(`document.documentElement.scrollWidth<=innerWidth`))
      check(`ui_${width}_${name}_filters_aligned`, await browser.evaluate(`(() => {
        const form=document.querySelector('form.filters');if(!form)return true;
        const fields=[...form.querySelectorAll('.field')],button=form.querySelector('button');
        if(widthPlaceholder<761){
          const controls=[...fields,button],rects=controls.map(el=>el.getBoundingClientRect());
          return fields.every(el=>el.getBoundingClientRect().width<=form.getBoundingClientRect().width)&&rects.every((rect,index)=>index===0||rect.top>=rects[index-1].bottom+7);
        }
        return fields.length===0||fields.every(el=>Math.abs(el.getBoundingClientRect().bottom-button.getBoundingClientRect().bottom)<2);
      })()`.replace('widthPlaceholder', String(width))))
      if (width===1440 || (width===375&&['accounts','statistics','dns-new'].includes(name))) {
        await browser.evaluate(`document.querySelector('main .panel')?.scrollIntoView({block:'start'})`)
        await browser.screenshot(join(root, `fixture-ui-${name}-${width}.png`))
      }
      if (name==='statistics') check(`ui_${width}_statistics_notes_inside_padding`, await browser.evaluate(`(() => {
        const note=document.querySelector('main .panel p.hint');const panel=note.closest('.panel');
        return note.getBoundingClientRect().left-panel.getBoundingClientRect().left>=16;
      })()`))
      if (name==='dns-new') {
        check(`ui_${width}_dns_number_validation`, await browser.evaluate(`(() => {
          const priority=document.querySelector('[name="priority"]'),ttl=document.querySelector('[name="ttl"]');
          priority.value='-1';const low=!priority.checkValidity();priority.value='65536';const high=!priority.checkValidity();priority.value='0';const edge=priority.checkValidity();
          ttl.value='86401';const invalid=!ttl.checkValidity();ttl.value='1';return low&&high&&edge&&invalid&&ttl.checkValidity();
        })()`))
      }
    }
  }
  await browser.call('Emulation.setDeviceMetricsOverride', { width: 375, height: 1000, deviceScaleFactor: 1, mobile: false })
  await browser.navigate(`${dnsPath('zone-a-0', '/new')}&type=A`)
  check('ui_checkbox_not_full_width', await browser.evaluate(`(() => {const el=document.querySelector('[type="checkbox"]');const r=el.getBoundingClientRect();return r.width<=24&&r.height<=24&&el.closest('label').getBoundingClientRect().height>=44})()`))
  await browser.navigate('/accounts')
  const selector='main .delete-confirm summary'
  check('ui_account_delete_initially_hidden', await browser.evaluate(`(() => {const el=document.querySelector('main .delete-confirm');return !!el&&!el.open&&!el.querySelector('button[type="submit"]').checkVisibility()})()`))
  await browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`)
  await browser.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' })
  await browser.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  await waitFor(() => browser.evaluate(`document.querySelector('main .delete-confirm').open`))
  check('ui_account_delete_keyboard_confirmation', await browser.evaluate(`document.querySelector('main .delete-confirm').open&&document.querySelector('main .delete-confirm').textContent.includes('不会删除 Cloudflare 远端账号或资源')`))
  await browser.screenshot(join(root, 'fixture-ui-account-confirm.png'))
  await browser.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  check('ui_reduced_motion_no_animation', await browser.evaluate(`[...document.querySelectorAll('.btn,.panel,.stat')].every(el=>getComputedStyle(el).animationName==='none'&&getComputedStyle(el).transitionDuration==='0s')`))
  await browser.call('Emulation.setEmulatedMedia', { features: [] })
}
