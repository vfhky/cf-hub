import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { URL } from 'node:url'

async function acceptance() {
  const api = await import(new URL('../../scripts/acceptance.mjs', import.meta.url).href).catch(() => null)
  expect(api?.parseAcceptanceArgs, '本地浏览器验收入口尚未实现').toBeTypeOf('function')
  if (!api) throw new Error('本地验收入口尚未实现')
  return api
}
afterEach(() => vi.unstubAllGlobals())

describe('本地验收入口安全契约', () => {
  it.each(['--mode=production', '--origin=https://console.example.test', '--origin=http://192.0.2.1:8787', '--mode=readonly --action=delete', '--unknown', '--origin=http://user:pass@localhost:8787', '--origin=http://localhost:8787/path'])('非法参数%s在启动前拒绝', async value => {
    const api = await acceptance()
    expect(() => api.parseAcceptanceArgs(value.split(' '))).toThrow('验收参数无效')
  })
  it('默认fixture，只接受loopback且readonly须显式提供本机账号文件', async () => {
    const api = await acceptance()
    expect(api.parseAcceptanceArgs([]).mode).toBe('fixture')
    expect(() => api.parseAcceptanceArgs(['--mode=readonly'])).toThrow('验收参数无效')
    expect(api.parseAcceptanceArgs(['--mode=readonly', '--accounts-file=fixture-private-config', '--origin=http://127.0.0.1:8799']).mode).toBe('readonly')
  })
  it('重复mode参数拒绝，CLI参数错误不输出堆栈或argv', async () => {
    const api = await acceptance()
    expect(() => api.parseAcceptanceArgs(['--mode=fixture', '--mode=fixture'])).toThrow('验收参数无效')
    const modulePath = new URL('../../scripts/acceptance.mjs', import.meta.url).pathname
    const result = await promisify(execFile)(process.execPath, [modulePath, '--private-sentinel']).catch(error => error)
    expect(result.code).toBe(1)
    expect(result.stderr.trim()).toBe('本地验收失败，请查看本机私有诊断结果')
  })
  it('import不能启动浏览器/Worker或读取私有账号文件', async () => {
    const moduleUrl = new URL('../../scripts/acceptance.mjs', import.meta.url).href
    const fixtureUrl = new URL('../browser/fixtures.mjs', import.meta.url).href
    const script = `import cp from 'node:child_process'; import fs from 'node:fs/promises'; import syncFs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import { fileURLToPath } from 'node:url';
      const sources = new Set([${JSON.stringify(moduleUrl)}, ${JSON.stringify(fixtureUrl)}].map(fileURLToPath));
      const reject = () => { throw new Error('import side effect rejected') }; const original = syncFs.readFileSync;
      cp.spawn = reject; fs.readFile = reject; syncFs.readFileSync = (path, ...args) => sources.has(path instanceof URL ? fileURLToPath(path) : String(path)) ? original(path, ...args) : reject(); syncBuiltinESMExports();
      await import(${JSON.stringify(moduleUrl)}); process.stdout.write('import-safe');`
    const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000 })
    expect(result.stdout).toBe('import-safe')
  })
  it('fixture CF请求只能走本机替身，绝不出网', async () => {
    const api = await acceptance()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('fixture不得访问网络') }))
    const upstream = api.createAcceptanceOutbound('fixture')
    const response = await upstream(new Request('https://api.cloudflare.com/client/v4/user/tokens/verify', { headers: { authorization: 'Bearer fixture-token-a' } }))
    expect(response.status).toBe(200)
    expect((await response.json()).result.status).toBe('active')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    expect((await upstream(new Request('https://outside.example.test/'))).status).toBe(403)
  })
  it('虚构429响应必须被真实分类器识别为限流而非权限不足', async () => {
    const api = await acceptance()
    const upstream = api.createAcceptanceOutbound('fixture')
    upstream.fixture.state.nextFailure = { path: '/dns_records', status: 429 }
    const response = await upstream(new Request('https://api.cloudflare.com/client/v4/zones/zone-a-0/dns_records', { headers: { authorization: 'Bearer fixture-token-a' } }))
    const { cfErrorFromResponse } = await import('../../src/integrations/cf/errors')
    expect(response.status).toBe(429)
    expect((await cfErrorFromResponse(response)).kind).toBe('rate_limited')
  })
  it('虚构Zone覆盖两页并执行官方contains和状态筛选', async () => {
    const upstream = (await acceptance()).createAcceptanceOutbound('fixture')
    const read = (query: string) => upstream(new Request(`https://api.cloudflare.com/client/v4/zones?account.id=cf-a&per_page=50&${query}`, { headers: { authorization: 'Bearer fixture-token-a' } }))
    const first = await (await read('page=1')).json()
    expect(first.result).toHaveLength(50)
    expect(first.result_info.total_count).toBe(55)
    expect((await (await read('page=2')).json()).result).toHaveLength(5)
    expect((await (await read('page=1&name=contains:alpha0&status=active')).json()).result).toHaveLength(1)
  })
  it('虚构DNS执行名称与类型筛选，不能把未筛选清单冒充结果', async () => {
    const upstream = (await acceptance()).createAcceptanceOutbound('fixture')
    const response = await upstream(new Request('https://api.cloudflare.com/client/v4/zones/zone-a-0/dns_records?name.contains=n00&type=A&per_page=50', { headers: { authorization: 'Bearer fixture-token-a' } }))
    expect((await response.json()).result).toHaveLength(10)
  })
  it('虚构上游拒绝另一账号凭据读取Zone或Workers', async () => {
    const upstream = (await acceptance()).createAcceptanceOutbound('fixture')
    for (const path of ['/zones/zone-b-0', '/accounts/cf-b/workers/domains']) {
      expect((await upstream(new Request(`https://api.cloudflare.com/client/v4${path}`, { headers: { authorization: 'Bearer fixture-token-a' } }))).status).toBe(403)
    }
  })
  it('虚构读取闸门仅作用本机GET，可验证请求池与取消', async () => {
    const upstream = (await acceptance()).createAcceptanceOutbound('fixture')
    let release!: () => void, completed = false
    const gate = new Promise<void>(resolve => { release = resolve })
    upstream.fixture.state.readGate = () => gate
    const pending = upstream(new Request('https://api.cloudflare.com/client/v4/zones?account.id=cf-a', { headers: { authorization: 'Bearer fixture-token-a' } })).then(() => { completed = true })
    await Promise.resolve(); await Promise.resolve()
    expect(completed).toBe(false)
    release(); await pending
    expect(completed).toBe(true)
  })
  it('readonly拒绝CF业务写入，不保存Headers/body或查询密钥', async () => {
    const api = await acceptance()
    const calls: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true, result: [] })))
    const upstream = api.createAcceptanceOutbound('readonly', { trace: (entry: unknown) => calls.push(entry) })
    const write = await upstream(new Request('https://api.cloudflare.com/client/v4/zones/fixture-zone/dns_records', { method: 'POST', headers: { authorization: 'Bearer fixture-private-token' }, body: 'fixture-private-dns-content' }))
    expect(write.status).toBe(403)
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
    const read = await upstream(new Request('https://api.cloudflare.com/client/v4/zones?account.id=fixture-private-account&token=fixture-private-query', { headers: { authorization: 'Bearer fixture-private-token' } }))
    expect(read.status).toBe(200)
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(calls)).not.toMatch(/fixture-private|authorization|headers|body|token/i)
    expect(calls).toEqual([{ method: 'POST', status: 403 }, { method: 'GET', status: 200 }])
  })
  it('readonly将Miniflare Request转换为原生fetch参数并保留认证头和禁止重定向', async () => {
    const api = await acceptance()
    const { Request: MiniflareRequest } = await import('miniflare')
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as RequestInfo, init)
      return Response.json({ method: request.method, redirect: request.redirect, authenticated: request.headers.get('authorization') === 'Bearer fixture-private-token' })
    })
    const upstream = api.createAcceptanceOutbound('readonly')
    const response = await upstream(new MiniflareRequest('https://api.cloudflare.com/client/v4/zones', { headers: { authorization: 'Bearer fixture-private-token' } }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ method: 'GET', redirect: 'manual', authenticated: true })
  })
  it('readonly浏览器禁止资源业务与同步POST，只允许本地认证和账号初始化', async () => {
    const api = await acceptance()
    expect(() => api.assertAcceptanceAction('readonly', 'POST', '/zones/fixture-zone/delete')).toThrow('只读验收禁止业务写入')
    expect(() => api.assertAcceptanceAction('readonly', 'POST', '/dns-records')).toThrow('只读验收禁止业务写入')
    expect(() => api.assertAcceptanceAction('readonly', 'POST', '/accounts/fixture/delete')).toThrow('只读验收禁止业务写入')
    for (const path of ['/zones', '/zones/sync', '/worker-domains/sync', '/dns-records/sync']) expect(() => api.assertAcceptanceAction('readonly', 'POST', path)).toThrow('只读验收禁止业务写入')
    for (const path of ['/setup', '/login', '/logout', '/accounts']) expect(() => api.assertAcceptanceAction('readonly', 'POST', path)).not.toThrow()
  })
})

describe('npm纯构建真实命令契约', () => {
  it('build只调用Wrangler dry-run，不进入setup包装或远程资源创建', async () => {
    const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
    expect(typeof pkg.scripts.build, '尚无纯构建入口').toBe('string')
    const root = await mkdtemp(join(tmpdir(), 'cf-hub-build-contract-'))
    const bin = join(root, 'bin')
    await mkdir(bin)
    await writeFile(join(bin, 'wrangler'), '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)))\n', { mode: 0o700 })
    const result = await promisify(execFile)('/bin/sh', ['-c', pkg.scripts.build], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })
    expect(JSON.parse(result.stdout)).toEqual(['deploy', '--dry-run', '--outdir=dist'])
  })
})
