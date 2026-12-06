/** 本地验收入口：fixture无出网；readonly只转发官方CF GET，生产没有模拟开关。 */
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { createFixtureUpstream } from '../test/browser/fixtures.mjs'

export function parseAcceptanceArgs(argv) {
  const options = { mode: 'fixture' }
  const seen = new Set()
  for (const arg of argv) {
    const match = /^--(mode|origin|accounts-file)=(.+)$/.exec(arg)
    if (!match) throw new Error('验收参数无效')
    const key = { mode: 'mode', origin: 'origin', 'accounts-file': 'accountsFile' }[match[1]]
    if (seen.has(key)) throw new Error('验收参数无效')
    seen.add(key)
    options[key] = match[2]
  }
  if (!['fixture', 'readonly'].includes(options.mode) || (options.mode === 'readonly' && !options.accountsFile)
    || (options.mode === 'fixture' && options.accountsFile)) throw new Error('验收参数无效')
  if (options.origin) assertLocalAcceptanceOrigin(options.origin)
  return options
}
export function assertLocalAcceptanceOrigin(origin) {
  let url
  try { url = new URL(origin) } catch { throw new Error('验收参数无效') }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('验收参数无效')
  return url.origin
}
export function assertAcceptanceAction(mode, method, path) {
  if (!['fixture', 'readonly'].includes(mode)) throw new Error('验收参数无效')
  if (mode === 'readonly' && method !== 'GET' && !(method === 'POST'
    && ['/setup', '/login', '/logout', '/accounts', '/zones/sync', '/worker-domains/sync', '/dns-records/sync'].includes(path))) throw new Error('只读验收禁止业务写入')
}
export function createAcceptanceOutbound(mode, { trace = () => {}, fixture = createFixtureUpstream() } = {}) {
  if (!['fixture', 'readonly'].includes(mode)) throw new Error('验收参数无效')
  const outbound = async request => {
    const url = new URL(request.url)
    const valid = url.protocol === 'https:' && url.hostname === 'api.cloudflare.com' && (!url.port || url.port === '443')
      && !url.username && !url.password && url.pathname.startsWith('/client/v4/')
    let response
    if (!valid || (mode === 'readonly' && request.method !== 'GET')) response = new Response('验收出站请求被拒绝', { status: 403 })
    else if (mode === 'fixture') response = await fixture(request)
    else { try { response = await fetch(request.url, { method: 'GET', headers: new Headers(request.headers), redirect: 'manual' }) } catch { response = new Response('官方读取失败', { status: 502 }) } }
    trace({ method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) ? request.method : 'OTHER', status: response.status })
    return response
  }
  outbound.fixture = fixture
  return outbound
}
export async function runAcceptance(options) {
  const { launchAcceptance } = await import('../test/browser/driver.mjs')
  return launchAcceptance(options)
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  Promise.resolve().then(() => runAcceptance(parseAcceptanceArgs(process.argv.slice(2))))
    .catch(() => { console.error('本地验收失败，请查看本机私有诊断结果'); process.exitCode = 1 })
}
