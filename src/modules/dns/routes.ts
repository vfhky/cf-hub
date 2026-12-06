/** DNS路由：官方实时只读与统一写管线；失败页面仅使用本地账号和手动重开链接。 */
import { Hono, type Context } from 'hono'
import type { AppEnv } from '../../app-types'
import type { ModuleRouteDeps } from '../types'
import { loadWorkspaceAccounts, readWorkspaceOperations, parsePage, submittedAccountId, WorkspaceContextError } from '../../services/workspace'
import { captureLive, loadLiveAccount, acceptsLiveJson } from '../../services/live-read'
import { readConfirmCookie, setConfirmationCookies } from '../../services/confirmation'
import { syncRetiredPage } from '../../views/history'
import { basicWorkspaceContext, resourceUrl, workspacePage } from '../../views/layout'
import { liveReadNote } from '../../views/components'
import { escapeHtml } from '../../views/html'
import { DNS_ROUTES, dnsManifest } from './manifest'
import { DNS_CF_CALLS } from './client'
import { getLiveZone } from '../zone/queries'
import { listLiveDns, getLiveDns, countLiveDns } from './queries'
import { applyDnsChange, type DnsTarget } from './mutations'
import { dnsUrl, dnsListPage, dnsFormPage, dnsDetailPage, dnsDeletePage, dnsCountPage } from './views'

export function dnsRoutes(options: ModuleRouteDeps): Hono<AppEnv> {
  const { db, readCf, mutate, dnsCountPageSize } = options
  const app = new Hono<AppEnv>()
  function respond(c: Context<AppEnv>, html: string): Response {
    const response = c.html(html)
    setConfirmationCookies(response.headers, c.get('confirmationToken'))
    return response
  }
  function urlTarget(c: Context<AppEnv>): DnsTarget | null {
    const accountId = c.req.query('account'), zoneId = c.req.query('zone')
    if (zoneId && !accountId) throw new WorkspaceContextError()
    return accountId && zoneId ? { accountId, zoneId } : null
  }
  async function context(c: Context<AppEnv>, target: DnsTarget) {
    const ref = await loadLiveAccount(db, target.accountId)
    const accounts = await loadWorkspaceAccounts(db, target.accountId)
    return { ref, account: accounts.find(account => account.id === target.accountId)!, workspace: basicWorkspaceContext(accounts, c.get('confirmationToken'), target.accountId) }
  }
  async function picker(c: Context<AppEnv>): Promise<Response> {
    const accountId = c.req.query('account') || undefined
    if (accountId !== undefined) await loadLiveAccount(db, accountId)
    return c.redirect(resourceUrl('/zones', { accountId }, { page: c.req.query('page') === undefined ? undefined : String(parsePage(c.req.query('page'))) }))
  }
  async function failure(c: Context<AppEnv>, target: DnsTarget | null, notice: string, reopen = ''): Promise<Response> {
    const selected = target ? await loadLiveAccount(db, target.accountId).catch(error => { if (error instanceof WorkspaceContextError) return undefined; throw error }) : undefined
    const accounts = await loadWorkspaceAccounts(db, selected?.rowId)
    const accountId = selected?.rowId
    const workspace = basicWorkspaceContext(accounts, c.get('confirmationToken'), accountId)
    const link = target && accountId ? dnsUrl(workspace, target.zoneId, reopen) : resourceUrl('/zones', workspace)
    return respond(c, workspacePage({ context: workspace, title: 'DNS变更结果', activePath: dnsManifest.prefix, breadcrumbs: [{ label: '域名管理', href: resourceUrl('/zones', workspace) }],
      noticeHtml: notice, content: `<a class="btn" href="${escapeHtml(link)}">重新打开资源页</a>` }))
  }
  app.on(DNS_ROUTES.list.method, DNS_ROUTES.list.path, async c => {
    const target = urlTarget(c)
    if (!target) return picker(c)
    const { ref, account, workspace } = await context(c, target)
    const filters = { ...target, q: c.req.query('q'), type: c.req.query('type'), page: parsePage(c.req.query('page')) }
    const result = await captureLive(() => listLiveDns(readCf, ref, target.zoneId, filters))
    const states = await readWorkspaceOperations(db, [account.id], [dnsManifest.id], target.zoneId)
    return respond(c, dnsListPage(workspace, account, result, states, filters))
  })
  app.on(DNS_ROUTES.count.method, DNS_ROUTES.count.path, async c => {
    c.header('Vary', 'Accept'); c.header('Cache-Control', 'no-store')
    const target = urlTarget(c)
    if (!target) throw new WorkspaceContextError()
    const { ref, workspace } = await context(c, target)
    const result = await captureLive(() => countLiveDns(readCf, ref, target.zoneId, dnsCountPageSize))
    if (acceptsLiveJson(c.req.header('Accept'))) return c.json({ accountId: target.accountId, result })
    return respond(c, dnsCountPage(workspace, target.zoneId, result))
  })
  app.on(DNS_ROUTES.new.method, DNS_ROUTES.new.path, async c => {
    const target = urlTarget(c)
    if (!target) return picker(c)
    const { ref, account, workspace } = await context(c, target)
    const result = await captureLive(() => getLiveZone(readCf, ref, target.zoneId))
    if (result.status === 'error') return failure(c, target, liveReadNote(result), '/new')
    return respond(c, dnsFormPage(workspace, account, result.data, { type: c.req.query('type') }, undefined, liveReadNote(result)))
  })
  for (const route of ['detail', 'edit', 'deleteConfirm'] as const) app.on(DNS_ROUTES[route].method, DNS_ROUTES[route].path, async c => {
    const target = urlTarget(c)
    if (!target) throw new WorkspaceContextError()
    const { ref, account, workspace } = await context(c, target)
    const result = await captureLive(() => getLiveDns(readCf, ref, target.zoneId, c.req.param('id')!))
    if (result.status === 'error') return failure(c, target, liveReadNote(result), `/${encodeURIComponent(c.req.param('id')!)}${route === 'edit' ? '/edit' : route === 'deleteConfirm' ? '/delete-confirm' : ''}`)
    const { zone, record } = result.data
    return respond(c, route === 'edit' ? dnsFormPage(workspace, account, zone, {}, record, liveReadNote(result))
      : route === 'deleteConfirm' ? dnsDeletePage(workspace, account, zone, record, liveReadNote(result)) : dnsDetailPage(workspace, account, zone, record, liveReadNote(result)))
  })
  function submittedTarget(c: Context<AppEnv>, form: FormData): DnsTarget | null {
    const accountId = submittedAccountId(form.get('account'), c.req.query('account'))
    const submittedZone = form.get('zone'), urlZone = c.req.query('zone')
    const zoneId = typeof submittedZone === 'string' && submittedZone !== '' && (urlZone === undefined || submittedZone === urlZone) ? submittedZone : null
    return accountId && zoneId ? { accountId, zoneId } : null
  }
  for (const action of ['create', 'update', 'delete'] as const) app.on(DNS_ROUTES[action].method, DNS_ROUTES[action].path, async c => {
    const form = await c.req.formData().catch(() => new FormData()), target = submittedTarget(c, form), token = form.get('confirm_token')
    const result = await mutate({ confirmToken: typeof token === 'string' ? token : undefined,
      expectedConfirmToken: readConfirmCookie(c, c.get('confirmationToken')), sessionConfirmToken: c.get('confirmationToken'),
      jti: c.get('session')?.jti ?? null, account: target?.accountId ?? null, minimumCfCalls: DNS_CF_CALLS[action] },
      async () => applyDnsChange(options, target, action, form, action === 'create' ? undefined : c.req.param('id')))
    if (result.status === 'ok' && result.cfApplied === true && target) return c.redirect(dnsUrl({ accountId: target.accountId }, target.zoneId))
    return failure(c, target, `${result.html}<p class="meta">请求 ID：${escapeHtml(result.requestId)}</p>`, action === 'create' ? '/new' : `/${encodeURIComponent(c.req.param('id')!)}${action === 'update' ? '/edit' : '/delete-confirm'}`)
  })
  app.on(DNS_ROUTES.sync.method, DNS_ROUTES.sync.path, async c => {
    const form = await c.req.formData().catch(() => new FormData()), target = submittedTarget(c, form)
    const href = target ? dnsUrl({ accountId: target.accountId }, target.zoneId) : resourceUrl('/zones', {})
    return c.html(syncRetiredPage(href), 410)
  })
  return app
}
