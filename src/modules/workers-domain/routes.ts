/** Workers实时单账号读取和统一写管线；失败页面不隐式补发CF读取。 */
import { Hono, type Context } from 'hono'
import type { AppEnv } from '../../app-types'
import type { ModuleRouteDeps } from '../types'
import { loadWorkspaceAccounts, readWorkspaceOperations, parsePage, submittedAccountId, WorkspaceContextError } from '../../services/workspace'
import { captureLive, loadLiveAccount } from '../../services/live-read'
import { readConfirmCookie, setConfirmationCookies } from '../../services/confirmation'
import { syncRetiredPage } from '../../views/history'
import { resourceUrl, basicWorkspaceContext, workspacePage } from '../../views/layout'
import { escapeHtml } from '../../views/html'
import { workerDomainListPage, workerDomainCreatePage } from './views'
import { WORKER_DOMAIN_ROUTES, workersDomainManifest } from './manifest'
import { listLiveZones } from '../zone/queries'
import { listLiveWorkerDomains, pageLiveWorkerDomains } from './queries'
import { applyWorkerCreate, applyWorkerDelete, WORKER_DOMAIN_CF_CALLS } from './mutations'

export type WorkerDomainRouteOptions = ModuleRouteDeps
export type { AccountRow, WorkerDomainRow } from '../../services/cache-types'
export function workerDomainRoutes(options: WorkerDomainRouteOptions): Hono<AppEnv> {
  const { db, readCf, mutate } = options
  const app = new Hono<AppEnv>()
  function respond(c: Context<AppEnv>, html: string): Response {
    const response = c.html(html)
    setConfirmationCookies(response.headers, c.get('confirmationToken'))
    return response
  }
  async function failure(c: Context<AppEnv>, accountId: string | null | undefined, noticeHtml: string, path = ''): Promise<Response> {
    const selected = accountId ? await loadLiveAccount(db, accountId).catch(error => { if (error instanceof WorkspaceContextError) return undefined; throw error }) : undefined
    const accounts = await loadWorkspaceAccounts(db, selected?.rowId), context = basicWorkspaceContext(accounts, c.get('confirmationToken'), selected?.rowId)
    return respond(c, workspacePage({ context, title: '自定义域变更结果', activePath: workersDomainManifest.prefix,
      breadcrumbs: [{ label: 'Workers 自定义域', href: resourceUrl(workersDomainManifest.prefix, context) }], noticeHtml,
      content: `<a class="btn" href="${escapeHtml(resourceUrl(`${workersDomainManifest.prefix}${path}`, context))}">重新打开资源页</a>` }))
  }
  for (const route of ['list', 'new'] as const) app.on(WORKER_DOMAIN_ROUTES[route].method, WORKER_DOMAIN_ROUTES[route].path, async c => {
    const accountId = c.req.query('account') || undefined
    const account = accountId === undefined ? undefined : await loadLiveAccount(db, accountId)
    const accounts = await loadWorkspaceAccounts(db, accountId), context = basicWorkspaceContext(accounts, c.get('confirmationToken'), accountId)
    const filters = { accountId, q: c.req.query('q'), status: c.req.query('status'), page: parsePage(c.req.query('page')) }
    if (route === 'new') {
      const result = account === undefined ? undefined : await captureLive(() => listLiveZones(readCf, account, filters))
      return respond(c, workerDomainCreatePage(context, result, filters))
    }
    const result = account === undefined ? undefined : await captureLive(async () => pageLiveWorkerDomains(await listLiveWorkerDomains(readCf, account), filters))
    const states = account === undefined ? [] : await readWorkspaceOperations(db, [account.rowId], [workersDomainManifest.id])
    return respond(c, workerDomainListPage(context, accounts, result, states, filters))
  })
  for (const action of ['create', 'delete'] as const) app.on(WORKER_DOMAIN_ROUTES[action].method, WORKER_DOMAIN_ROUTES[action].path, async c => {
    const form = await c.req.formData().catch(() => new FormData()), accountId = submittedAccountId(form.get('account'), c.req.query('account')), token = form.get('confirm_token')
    const text = (key: string) => typeof form.get(key) === 'string' ? String(form.get(key)) : ''
    const result = await mutate({ confirmToken: typeof token === 'string' ? token : undefined, expectedConfirmToken: readConfirmCookie(c, c.get('confirmationToken')),
      sessionConfirmToken: c.get('confirmationToken'), jti: c.get('session')?.jti ?? null, account: accountId, minimumCfCalls: WORKER_DOMAIN_CF_CALLS[action] }, async () => {
      if (accountId === null) throw new WorkspaceContextError()
      const account = await loadLiveAccount(db, accountId)
      return action === 'create' ? applyWorkerCreate(options, account, { hostname: text('domain'), service: text('worker_name'), zoneId: text('zone') })
        : applyWorkerDelete(options, account, { hostname: c.req.param('id')!, domainId: text('domain_id') })
    })
    if (result.status === 'ok' && result.cfApplied === true && accountId) return c.redirect(resourceUrl(workersDomainManifest.prefix, { accountId }))
    return failure(c, accountId, `${result.html}<p class="meta">请求 ID：${escapeHtml(result.requestId)}</p>`, action === 'create' ? '/new' : '')
  })
  app.on(WORKER_DOMAIN_ROUTES.sync.method, WORKER_DOMAIN_ROUTES.sync.path, async c => {
    const form = await c.req.formData().catch(() => new FormData()), urlAccount = c.req.query('account') || undefined, submitted = form.get('account') || urlAccount
    const accountId = submittedAccountId(submitted, urlAccount) ?? undefined
    return c.html(syncRetiredPage(resourceUrl(workersDomainManifest.prefix, { accountId })), 410)
  })
  return app
}
