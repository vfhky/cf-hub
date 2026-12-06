/** 可复用浏览器可访问性检查；缩放只操作本次Chrome进程所属窗口。 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { waitFor } from './cdp.mjs'

export async function textContrast(browser) {
  return browser.evaluate(`(() => {
    const rgb = value => { const values=(value.match(/[\\d.]+/g)||[]).map(Number);return values.length===4&&values[3]===0?null:values.slice(0,3) };
    const luminance = color => color.map(channel=>{const c=channel/255;return c<=.04045?c/12.92:((c+.055)/1.055)**2.4}).reduce((sum,value,index)=>sum+value*[.2126,.7152,.0722][index],0);
    let minimum=21, checked=0;
    for(const el of document.querySelectorAll('.workspace-sidebar nav a,.hint,.muted,.meta,.eyebrow,#account-context label,th,td,td a,a.btn,button.btn')) {
      if(!el.getClientRects().length||!el.textContent.trim())continue;
      let parent=el,background=null;
      while(parent&&!background){background=rgb(getComputedStyle(parent).backgroundColor);parent=parent.parentElement}
      const foreground=rgb(getComputedStyle(el).color);
      if(!background||!foreground)return {passed:false,checked,minimum};
      const a=luminance(foreground),b=luminance(background),ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05);
      minimum=Math.min(minimum,ratio);checked++;
    }
    return {passed:minimum>=4.5&&checked>0,checked,minimum};
  })()`)
}
export async function browserZoom(browser, screenshotPath, mark = () => {}, observe = () => {}) {
  const exec = promisify(execFile)
  mark('zoom_clear_metrics')
  await browser.call('Emulation.clearDeviceMetricsOverride')
  await browser.call('Page.bringToFront')
  const { windowId } = await browser.call('Browser.getWindowForTarget', { targetId: browser.targetId }, false)
  await browser.call('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }, false)
  await browser.call('Browser.setWindowBounds', { windowId, bounds: { width: 1440, height: 1000 } }, false)
  mark('zoom_window_lookup')
  const windows = await waitFor(async () => {
    let output
    try { output = (await exec('xdotool', ['search', '--all', '--onlyvisible', '--pid', String(browser.pid), '.*'])).stdout }
    catch (error) {
      // X11窗口树在创建/调整大小期间可能包含刚被销毁的窗口。
      if (error.code === 1 && (!String(error.stderr ?? '').trim() || String(error.stderr).includes('BadWindow'))) return null
      throw new Error('验收Chrome窗口查询失败')
    }
    const found = output.trim().split(/\s+/).filter(value => /^\d+$/.test(value))
    return found.length === 1 ? found : null
  })
  mark(`zoom_window_count_${Math.min(windows.length, 10)}`)
  if (windows.length !== 1) throw new Error('验收Chrome窗口不唯一')
  const window = windows[0]
  if ((await exec('xdotool', ['getwindowpid', window])).stdout.trim() !== String(browser.pid)) throw new Error('验收Chrome窗口归属无效')
  mark('zoom_window_activate')
  await exec('xdotool', ['windowactivate', '--sync', window])
  const focusedWindow = (await exec('xdotool', ['getwindowfocus'])).stdout.trim()
  const focusOwned = /^\d+$/.test(focusedWindow) && (await exec('xdotool', ['getwindowpid', focusedWindow])).stdout.trim() === String(browser.pid)
  mark('zoom_reset_initial')
  await exec('xdotool', ['key', '--window', window, '--clearmodifiers', 'ctrl+0'])
  const initial = await browser.evaluate('devicePixelRatio')
  mark('zoom_apply_keys')
  await exec('xdotool', ['key', '--window', window, '--clearmodifiers', ...Array(5).fill('ctrl+plus')])
  mark('zoom_observe_200')
  try { await waitFor(() => browser.evaluate(`Math.abs(devicePixelRatio/${initial}-2)<.01`)) }
  finally { observe({ initial, final: await browser.evaluate('devicePixelRatio'), focusOwned }) }
  const zoom = await browser.evaluate('({ ratio:devicePixelRatio, width:innerWidth, overflow:document.documentElement.scrollWidth>innerWidth })')
  if (screenshotPath) await browser.screenshot(screenshotPath)
  await exec('xdotool', ['key', '--window', window, '--clearmodifiers', 'ctrl+0'])
  await waitFor(() => browser.evaluate(`Math.abs(devicePixelRatio-${initial})<.01`))
  return zoom
}
export async function pressKey(browser, key, code, virtualKey) {
  await browser.call('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: virtualKey })
  await browser.call('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: virtualKey })
}
