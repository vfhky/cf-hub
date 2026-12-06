/** 原生CDP只控制本次独立Chrome窗口；不连接用户默认profile。 */
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function waitFor(check, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { const result = await check(); if (result) return result; await delay(100) }
  throw new Error('浏览器验收条件超时')
}
export async function openAcceptanceBrowser(root, origin, assertAction) {
  const profile = join(root, 'chrome-profile')
  await mkdir(profile, { mode: 0o700 })
  const child = spawn('google-chrome', [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking', '--disable-component-update',
    '--disable-extensions', '--disable-save-password-bubble', '--disable-features=AutofillServerCommunication,OptimizationHints',
    '--incognito', '--new-window', 'about:blank'], { stdio: 'ignore' })
  let socket, targetId, sessionId
  const pending = new Map(), events = new Map()
  let id = 0
  try {
    const active = await waitFor(async () => { try { return await readFile(join(profile, 'DevToolsActivePort'), 'utf8') } catch { return null } })
    const port = Number(active.split('\n')[0])
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('浏览器调试端口无效')
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()
    const wsUrl = new URL(version.webSocketDebuggerUrl)
    if (wsUrl.hostname !== '127.0.0.1' && wsUrl.hostname !== 'localhost') throw new Error('浏览器调试端点非本机')
    socket = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }) })
    const call = (method, params = {}, scoped = true) => new Promise((resolve, reject) => {
      const requestId = ++id
      const timer = setTimeout(() => { pending.delete(requestId); reject(new Error('CDP操作超时')) }, 30000)
      pending.set(requestId, { resolve, reject, timer })
      socket.send(JSON.stringify({ id: requestId, method, params, ...(scoped && sessionId ? { sessionId } : {}) }))
    })
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      if (message.id) {
        const task = pending.get(message.id)
        if (!task) return
        clearTimeout(task.timer); pending.delete(message.id)
        if (message.error) task.reject(new Error('CDP操作失败')); else task.resolve(message.result)
      } else for (const listener of events.get(message.method) ?? []) listener(message.params)
    })
    const on = (method, listener) => { const listeners = events.get(method) ?? []; listeners.push(listener); events.set(method, listeners) }
    const initialTargets = (await call('Target.getTargets', {}, false)).targetInfos.filter(target => target.type === 'page' && target.url === 'about:blank')
    const { browserContextId } = await call('Target.createBrowserContext', {}, false)
    targetId = (await call('Target.createTarget', { url: 'about:blank', browserContextId, newWindow: true }, false)).targetId
    for (const target of initialTargets) await call('Target.closeTarget', { targetId: target.targetId }, false)
    sessionId = (await call('Target.attachToTarget', { targetId, flatten: true }, false)).sessionId
    const loaded = new Set()
    on('Page.lifecycleEvent', event => { if (event.name === 'load') loaded.add(event.loaderId) })
    await call('Runtime.enable'); await call('Page.enable'); await call('Network.enable')
    await call('Page.setLifecycleEventsEnabled', { enabled: true })
    await call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
    on('Fetch.requestPaused', params => {
      let allowed = false
      try {
        const url = new URL(params.request.url)
        allowed = url.origin === origin
        if (allowed) assertAction(params.request.method, url.pathname)
      } catch { allowed = false }
      void call(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', allowed ? { requestId: params.requestId } : { requestId: params.requestId, errorReason: 'BlockedByClient' }).catch(() => {})
    })
    const evaluate = async expression => {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (result.exceptionDetails) throw new Error('浏览器页面验证失败')
      return result.result.value
    }
    const documentReady = async loaderId => {
      await waitFor(async () => {
        const frame = (await call('Page.getFrameTree')).frameTree.frame
        if ((loaderId && frame.loaderId === loaderId) || !loaded.has(frame.loaderId)) return false
        try { return await evaluate(`document.readyState === 'complete'`) } catch { return false }
      })
    }
    const navigate = async path => {
      const url = new URL(path, origin)
      if (url.origin !== origin) throw new Error('浏览器导航非本机')
      const previous = (await call('Page.getFrameTree')).frameTree.frame.loaderId
      await call('Page.navigate', { url: url.href })
      await documentReady(previous)
      await waitFor(() => evaluate(`location.pathname === ${JSON.stringify(url.pathname)} && document.readyState === 'complete'`))
    }
    const click = async (selector, navigation = false) => {
      const previous = navigation ? (await call('Page.getFrameTree')).frameTree.frame.loaderId : null
      const point = await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)}); if(!el)return null;el.scrollIntoView({block:'center'});const r=Array.from(el.getClientRects()).find(r=>r.width>0&&r.height>0);return r?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`)
      if (!point) throw new Error('浏览器目标元素不存在')
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
      if (navigation) await documentReady(previous)
    }
    const fill = async (selector, value) => {
      await click(selector)
      await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 })
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 })
      await call('Input.insertText', { text: String(value) })
      if (!await evaluate(`document.querySelector(${JSON.stringify(selector)}).value===${JSON.stringify(String(value))}`)) throw new Error('浏览器输入未生效')
    }
    const submit = async (selector, fields = {}) => {
      const info = await evaluate(`(()=>{const forms=document.querySelectorAll(${JSON.stringify(selector)});const f=forms[0];return forms.length===1&&f instanceof HTMLFormElement?{method:f.method.toUpperCase(),path:new URL(f.action).pathname}:null})()`)
      if (!info) throw new Error('浏览器目标表单不存在或不唯一')
      assertAction(info.method, info.path)
      for (const [name, value] of Object.entries(fields)) await fill(`${selector} [name="${name}"]`, value)
      const previous = (await call('Page.getFrameTree')).frameTree.frame.loaderId
      await click(`${selector} button[type="submit"]`)
      await documentReady(previous)
    }
    const screenshot = async path => { const png = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); await writeFile(path, Buffer.from(png.data, 'base64'), { mode: 0o600 }) }
    return { call, on, evaluate, navigate, click, fill, submit, screenshot, pid: child.pid, targetId,
      close: async () => { try { await call('Browser.close', {}, false) } catch { child.kill('SIGTERM') } socket.close() },
    }
  } catch (error) { socket?.close(); child.kill('SIGTERM'); throw error }
}
