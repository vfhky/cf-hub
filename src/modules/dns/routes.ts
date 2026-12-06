/** DNS路由只装配只读SSR和MutationService；无实时CF页面读取。 */
import { Hono, type Context } from 'hono'
import type { AppEnv } from '../../app-types'
import type { ModuleRouteDeps } from '../types'
import { loadWorkspaceAccounts, loadWorkspaceZone, loadWorkspaceDnsRecord, listWorkspaceZones, listWorkspaceDnsRecords,
  readWorkspaceOperations, parsePage, submittedAccountId, WorkspaceContextError } from '../../services/workspace'
import { readConfirmCookie, setConfirmationCookies } from '../../services/confirmation'
import { readActiveSyncRun } from '../../sync/run-state'
import { basicWorkspaceContext, publicPage } from '../../views/layout'
import { escapeHtml } from '../../views/html'
import { DNS_ROUTES, DNS_SYNC_TASK_ID, dnsManifest } from './manifest'
import { DNS_CF_CALLS } from './client'
import { parseDnsRecord } from './schema'
import { applyDnsChange, type DnsTarget, type DnsAction } from './mutations'
import { dnsUrl, dnsPickerPage, dnsListPage, dnsFormPage, dnsDetailPage, dnsDeletePage, type DnsFormValues } from './views'

export function dnsRoutes({ db, cfRequest, mutate, scheduleSync }: ModuleRouteDeps): Hono<AppEnv> {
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
    const zone = await loadWorkspaceZone(db, target.accountId, target.zoneId)
    const accounts = await loadWorkspaceAccounts(db, target.accountId)
    return { zone, account: accounts.find(account => account.id === target.accountId)!,
      workspace: basicWorkspaceContext(accounts, c.get('confirmationToken'), target.accountId) }
  }
  async function picker(c: Context<AppEnv>, noticeHtml?: string) {
    const accountId = c.req.query('account') || undefined
    const zones = await listWorkspaceZones(db, { accountId, page: parsePage(c.req.query('page')) })
    const accounts = await loadWorkspaceAccounts(db, accountId, zones.rows.map(zone => zone.account_id))
    return respond(c, dnsPickerPage(basicWorkspaceContext(accounts, c.get('confirmationToken'), accountId), zones, noticeHtml))
  }
  async function list(c: Context<AppEnv>, target: DnsTarget | null = urlTarget(c), noticeHtml?: string) {
    if (!target) return picker(c, noticeHtml)
    const { zone, account, workspace } = await context(c, target)
    const filters = { ...target, q: c.req.query('q'), type: c.req.query('type'), page: parsePage(c.req.query('page')) }
    const page = await listWorkspaceDnsRecords(db, filters)
    const states = await readWorkspaceOperations(db, [account.id], [dnsManifest.id], zone.zone_id)
    const active = await readActiveSyncRun(db, DNS_SYNC_TASK_ID, target)
    return respond(c, dnsListPage(workspace, account, zone, page, states, active, filters, noticeHtml))
  }
  app.on(DNS_ROUTES.list.method, DNS_ROUTES.list.path, c => list(c))
  app.on(DNS_ROUTES.new.method, DNS_ROUTES.new.path, async c => {
    const target = urlTarget(c)
    if (!target) return picker(c)
    const { zone, account, workspace } = await context(c, target)
    return respond(c, dnsFormPage(workspace, account, zone, { type: c.req.query('type') }))
  })
  for (const route of ['detail', 'edit', 'deleteConfirm'] as const) app.on(DNS_ROUTES[route].method, DNS_ROUTES[route].path, async c => {
    const target = urlTarget(c)
    if (!target) throw new WorkspaceContextError()
    const { zone, account, workspace } = await context(c, target)
    const record = parseDnsRecord(JSON.parse((await loadWorkspaceDnsRecord(db, target.accountId, target.zoneId, c.req.param('id')!)).record_json))
    return respond(c, route === 'edit' ? dnsFormPage(workspace, account, zone, {}, record)
      : route === 'deleteConfirm' ? dnsDeletePage(workspace, account, zone, record) : dnsDetailPage(workspace, account, zone, record))
  })
  function submittedTarget(c: Context<AppEnv>, form: FormData): DnsTarget | null {
    const accountId = submittedAccountId(form.get('account'), c.req.query('account'))
    const submittedZone = form.get('zone'), urlZone = c.req.query('zone')
    const zoneId = typeof submittedZone === 'string' && submittedZone !== '' && (urlZone === undefined || submittedZone === urlZone) ? submittedZone : null
    return accountId && zoneId ? { accountId, zoneId } : null
  }
  async function failure(c: Context<AppEnv>, target: DnsTarget | null, action: DnsAction, form: FormData, notice: string) {
    if (target) {
      try {
        const { zone, account, workspace } = await context(c, target)
        const record = action === 'create' ? undefined : parseDnsRecord(JSON.parse((await loadWorkspaceDnsRecord(db, target.accountId, target.zoneId, c.req.param('id')!)).record_json))
        const values: DnsFormValues = { proxied: '' }
        for (const key of ['type', 'name', 'content', 'ttl', 'priority', 'proxied'] as const) {
          const value = form.get(key)
          if (typeof value === 'string') values[key] = value
        }
        return respond(c, action === 'delete' ? dnsDeletePage(workspace, account, zone, record!, notice) : dnsFormPage(workspace, account, zone, values, record, notice))
      } catch (error) { if (!(error instanceof WorkspaceContextError)) throw error }
    }
    return respond(c, publicPage('DNS变更结果', `${notice}<a class="btn" href="${dnsManifest.prefix}">重新选择账号和域名</a>`))
  }
  for (const action of ['create', 'update', 'delete'] as const) app.on(DNS_ROUTES[action].method, DNS_ROUTES[action].path, async c => {
    const form = await c.req.formData().catch(() => new FormData())
    const target = submittedTarget(c, form)
    const token = form.get('confirm_token')
    let applied = false
    const result = await mutate({ confirmToken: typeof token === 'string' ? token : undefined,
      expectedConfirmToken: readConfirmCookie(c, c.get('confirmationToken')), sessionConfirmToken: c.get('confirmationToken'),
      jti: c.get('session')?.jti ?? null, account: target?.accountId ?? null, minimumCfCalls: DNS_CF_CALLS[action] }, async ({ db: readDb }) => {
      const outcome = await applyDnsChange({ db: readDb, cfRequest }, target, action, form, action === 'create' ? undefined : c.req.param('id'))
      applied = outcome.audit.result === 'ok'
      return outcome
    })
    if (result.status === 'ok' && applied && target) return c.redirect(dnsUrl({ accountId: target.accountId }, target.zoneId))
    return failure(c, target, action, form, `${result.html}<p class="meta">请求 ID：${escapeHtml(result.requestId)}</p>`)
  })
  app.on(DNS_ROUTES.sync.method, DNS_ROUTES.sync.path, async c => {
    const form = await c.req.formData().catch(() => new FormData())
    const target = submittedTarget(c, form)
    if (!target) throw new WorkspaceContextError()
    const state = await scheduleSync(c.executionCtx, target)
    if (state === 'budget_insufficient') return respond(c, publicPage('同步暂不可用', `<p>同步预算不足，请稍后重试</p><a class="btn" href="${escapeHtml(dnsUrl({ accountId: target.accountId }, target.zoneId))}">返回DNS页</a>`))
    if (state === 'busy') return list(c, target, '<div class="notice">同步进行中</div>')
    if (state === 'deferred') return list(c, target, '<div class="notice">同步等待重试</div>')
    return list(c, target, '<div class="notice">已排队</div>')
  })
  return app
}
