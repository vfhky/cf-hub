/** Zone路由：读取官方当前资源，写入确认后定位；失败渲染绝不追加CF读取。 */
import { Hono, type Context } from 'hono'
import type { CfAccount, ModuleRouteDeps, ModuleMutationRequest } from '../types'
import { ZONE_ROUTES, zoneManifest } from './manifest'
import { syncRetiredPage } from '../../views/history'
import type { Env, Variables } from '../../app-types'
import { readConfirmCookie, setConfirmationCookies } from '../../services/confirmation'
import { escapeHtml } from '../../views/html'
import { loadWorkspaceAccounts, readWorkspaceOperations, parsePage, submittedAccountId, WorkspaceContextError } from '../../services/workspace'
import { captureLive, loadLiveAccount, acceptsLiveJson } from '../../services/live-read'
import { resourceUrl, basicWorkspaceContext, workspacePage } from '../../views/layout'
import { liveReadNote } from '../../views/components'
import { zoneDetailPage, zoneDeleteConfirmPage, zoneCreatePage, zoneListPage } from './views'
import { getLiveZone, listLiveZones } from './queries'
import { applyZoneChange, ZONE_CF_CALLS, type ZoneAction } from './mutations'

export type ZoneRouteOptions = ModuleRouteDeps
export type { AccountRow, ZoneRow } from '../../services/cache-types'
type ZoneContext = Context<{ Bindings: Env; Variables: Variables }>

export function zoneRoutes(options: ZoneRouteOptions): Hono<{ Bindings: Env; Variables: Variables }> {
  const { db, readCf, mutate } = options
  const app = new Hono<{ Bindings: Env; Variables: Variables }>()
  function respond(c: ZoneContext, html: string): Response {
    const response = c.html(html)
    setConfirmationCookies(response.headers, c.get('confirmationToken'))
    return response
  }
  async function renderNew(c: ZoneContext, noticeHtml?: string, values: { name?: string } = {}, accountId?: string): Promise<Response> {
    const accounts = await loadWorkspaceAccounts(db, accountId)
    return respond(c, zoneCreatePage(basicWorkspaceContext(accounts, c.get('confirmationToken'), accountId), values, noticeHtml))
  }
  async function renderNotice(c: ZoneContext, html: string, accountId?: string, reopen = zoneManifest.prefix): Promise<Response> {
    const accounts = await loadWorkspaceAccounts(db, accountId)
    const context = basicWorkspaceContext(accounts, c.get('confirmationToken'), accountId)
    return respond(c, workspacePage({ context, title: '域名管理', activePath: zoneManifest.prefix, breadcrumbs: [{ label: '域名管理' }],
      noticeHtml: html, content: `<a class="btn" href="${escapeHtml(resourceUrl(reopen, context))}">重新打开资源页</a>` }))
  }
  app.on(ZONE_ROUTES.new.method, ZONE_ROUTES.new.path, c => renderNew(c, undefined, {}, c.req.query('account') || undefined))
  app.on(ZONE_ROUTES.list.method, ZONE_ROUTES.list.path, async c => {
    c.header('Vary', 'Accept'); c.header('Cache-Control', 'no-store')
    const accountId = c.req.query('account') || undefined
    const json = acceptsLiveJson(c.req.header('Accept'))
    if (json && accountId === undefined) throw new WorkspaceContextError()
    const accounts = await loadWorkspaceAccounts(db, accountId)
    const filters = { accountId, q: c.req.query('q'), status: c.req.query('status'), page: parsePage(c.req.query('page')) }
    const result = accountId === undefined ? undefined : await captureLive(async () => listLiveZones(readCf, await loadLiveAccount(db, accountId), { ...filters, page: filters.page }))
    if (json) return c.json({ accountId, result })
    const states = accountId === undefined ? [] : await readWorkspaceOperations(db, [accountId], [zoneManifest.id])
    return respond(c, zoneListPage(basicWorkspaceContext(accounts, c.get('confirmationToken'), accountId), accounts, result, states, filters))
  })
  for (const [route, deleting] of [[ZONE_ROUTES.detail, false], [ZONE_ROUTES.deleteConfirm, true]] as const) {
    app.on(route.method, route.path, async c => {
      const account = await loadLiveAccount(db, c.req.query('account'))
      const accounts = await loadWorkspaceAccounts(db, account.rowId)
      const context = basicWorkspaceContext(accounts, c.get('confirmationToken'), account.rowId)
      const result = await captureLive(() => getLiveZone(readCf, account, c.req.param('id')!))
      if (result.status === 'error') return renderNotice(c, liveReadNote(result), account.rowId,
        `${zoneManifest.prefix}/${encodeURIComponent(c.req.param('id')!)}${deleting ? '/delete-confirm' : ''}`)
      const row = accounts.find(row => row.id === account.rowId)!
      if (deleting) return respond(c, zoneDeleteConfirmPage(context, row, result.data, liveReadNote(result)))
      const states = await readWorkspaceOperations(db, [account.rowId], [zoneManifest.id])
      return respond(c, zoneDetailPage(context, row, result.data, states, result.queriedAt))
    })
  }
  for (const [route, action] of [[ZONE_ROUTES.create, 'create'], [ZONE_ROUTES.pause, 'pause'], [ZONE_ROUTES.resume, 'resume'], [ZONE_ROUTES.delete, 'delete']] as const) {
    app.on(route.method, route.path, async c => {
      const form = await c.req.formData().catch(() => new FormData())
      const accountId = submittedAccountId(form.get('account'), c.req.query('account'))
      let account: CfAccount | undefined
      try { account = await loadLiveAccount(db, accountId ?? undefined) }
      catch (error) { if (!(error instanceof WorkspaceContextError)) throw error }
      const req: ModuleMutationRequest = { confirmToken: typeof form.get('confirm_token') === 'string' ? String(form.get('confirm_token')) : undefined,
        expectedConfirmToken: readConfirmCookie(c, c.get('confirmationToken')), sessionConfirmToken: c.get('confirmationToken'),
        jti: c.get('session')?.jti ?? null, account: account?.rowId ?? null, minimumCfCalls: ZONE_CF_CALLS[action] }
      const result = await mutate(req, async () => account === undefined
        ? { statements: [], audit: { action: `zone.${action}`, target: null, result: 'failed' }, html: '<div class="error">账号无效</div>' }
        : applyZoneChange(options, account, action as ZoneAction, form, c.req.param('id')))
      if (result.status === 'ok' && result.cfApplied === true) return c.redirect(resourceUrl(zoneManifest.prefix, { accountId: account!.rowId }))
      if (action === 'create') return renderNew(c, result.html, { name: typeof form.get('name') === 'string' ? String(form.get('name')) : '' }, account?.rowId)
      return renderNotice(c, result.html, account?.rowId,
        account === undefined ? zoneManifest.prefix : `${zoneManifest.prefix}/${encodeURIComponent(c.req.param('id')!)}${action === 'delete' ? '/delete-confirm' : ''}`)
    })
  }
  app.on(ZONE_ROUTES.sync.method, ZONE_ROUTES.sync.path, async c => {
    const form = await c.req.formData().catch(() => null)
    const urlAccount = c.req.query('account') || undefined
    const submitted = form?.get('account') || urlAccount
    const accountId = submittedAccountId(submitted, urlAccount) ?? undefined
    return c.html(syncRetiredPage(resourceUrl(zoneManifest.prefix, { accountId })), 410)
  })
  return app
}
