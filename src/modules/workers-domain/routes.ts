/**
 * Workers 自定义域模块路由（spec §2、§4 C2、§7.5、§8、§9、§10.1；plan Task 13）。
 *
 * 路由由 `index.ts` 收集后挂载（`app.route('/worker-domains', ...)`），故
 * `RouteDef.path` 是相对挂载点 `/worker-domains` 的路径：
 *
 * - `GET /`：跨账号列表，**只读 D1**（页面永不实时打 CF API，spec §10）。
 * - `POST /`：增自定义域，走 `runMutation`（二次确认 → C2 校验 → CF → D1 事务 → 审计）。
 * - `POST /:id/delete`：删。
 * - `POST /sync`：`ctx.waitUntil()` 起后台同步，立即返回"已排队"（spec §10.1）。
 *
 * C2 同账号绑定（spec §4）：增自定义域时校验 `zone` 属于 `worker` 所在账号，跨账号
 * 绑定平台不允许，直接拒绝——且**先于任何 CF 调用**（不产生外部副作用）。
 *
 * 确认 token 由入口认证后按会话 jti/iat 派生，全页及多标签页共用稳定值。
 * 表单、根路径 HttpOnly Cookie 与当前会话期望值必须三者相等；用途与会话
 * 签名隔离，不是一次性口令或独立二次授权。Cookie 属性由公共服务统一设置。
 *
 * 不变量：
 * - 写操作**只经 `runMutation`**，模块不自行写 D1（A3）：`apply` 只做 CF 调用并
 *   返回"要在同一事务里写的语句"（含能力记账的 UPDATE），事务与审计由管线负责。
 * - 二次确认不过 → 拒绝，**先于任何 CF 调用**（管线保证）。
 * - C2 校验不过 → 拒绝，**先于任何 CF 调用**（本模块保证）。
 * - CF 调用成功（含增/删）→ 清除该账号的 `missing:` 标记（spec §8 首次成功即清除），
 *   且这条记账与变更同事务。
 * - 响应体不含 Token 明文/密文/nonce/配置值（A1）：CF 错误只出固定提示 + 权限名。
 * - 审计行的 `jti` 是**真实会话**的 `jti`（spec §7.6 的审计字段之一）：由
 *   `authMiddleware` 放进上下文的 `session`，本模块不重新解 Cookie。
 * - 未登录由 `index.ts` 的 `authMiddleware` 拦在 `/worker-domains` 前缀上（本模块不重复鉴权）。
 */

import { Hono, type Context } from 'hono'
import type { ModuleRouteDeps, ModuleMutationRequest as MutationRequest, ModuleMutationOutcome as MutationOutcome } from '../types'
import type { ReadPrepareDb } from '../../db/client'
import type { AccountRow, WorkerDomainRow } from '../../services/cache-types'
import { WORKER_DOMAIN_ROUTES, WORKER_DOMAIN_SYNC_TASK_ID } from './manifest'
import { readActiveSyncRun } from '../../sync/run-state'
import type { Env, Variables } from '../../app-types'
import { query } from '../../db/client'
import { readCfResult } from '../../integrations/cf/response'
import { CfError, cfErrorFromResponse, isCfFailure } from '../../integrations/cf/errors'
import { readConfirmCookie, setConfirmationCookies } from '../../services/confirmation'
import { escapeHtml } from '../../views/html'
import { workerDomainListPage, workerDomainCreatePage, type WorkerDomainFormValues } from './views'
import { listWorkspaceWorkerDomains, loadWorkspaceAccounts, readWorkspaceOperations, parsePage, submittedAccountId, WorkspaceContextError } from '../../services/workspace'
import { resourceUrl, basicWorkspaceContext, publicPage } from '../../views/layout'
import { workersDomainManifest } from './manifest'
import { capabilityNote, parseWorkerDomainResult, scopeUpdateStatement, zoneIdForAccount, REQUIRED_SCOPES } from './shared'

export type WorkerDomainRouteOptions = ModuleRouteDeps
export type { AccountRow, WorkerDomainRow } from '../../services/cache-types'

/**
 * 一次变更要用的账号定位信息。
 *
 * **两种 id 各司其职**（Task 15 修复的缺陷）：
 * - `rowId` = `accounts.id`（D1 行 id）：取密文、解密 AAD、能力记账的 WHERE，
 *   以及写 `worker_domains.account_id`（外键指向 `accounts.id`）都用它；
 * - `accountId` = `accounts.cf_account_id`：CF API 路径里的账号段、审计 `account`
 *   列用它。
 *
 * 用行 id 拼 CF 路径会让每个调用都打到不存在的账号——本地测试用替身 fetch 看不出来，
 * 一上真凭据全线失败。
 */
interface AccountRef {
  /** `accounts.id`（解密 AAD、记账 WHERE、`worker_domains.account_id`）。 */
  rowId: string
  /** `accounts.cf_account_id`（CF 路径段、审计 `account` 列）。 */
  accountId: string
}

/** 失败提示：只出固定串 + 权限名（不含响应体、不含 Token）。 */
function failureHtml(kind: string): string {
  if (kind === 'missing_scope') {
    return `<div class="error">该账号 Token 缺 ${escapeHtml(REQUIRED_SCOPES.join('、'))}，已跳过</div>`
  }
  if (kind === 'rate_limited') return '<div class="error">CF 限流，请稍后重试</div>'
  return '<div class="error">变更失败</div>'
}

/**
 * 构造 Workers 自定义域路由。
 *
 * 依赖由服务层注入只读/语句构造能力与 CF、写管线、调度闭包；
 * 模块不接收裸 D1、真实 prepared statement 或账号加密密钥。
 */
export function workerDomainRoutes(
  options: WorkerDomainRouteOptions,
): Hono<{ Bindings: Env; Variables: Variables }> {
  const { db, cfRequest, mutate: runMutation, scheduleSync } = options
  const app = new Hono<{ Bindings: Env; Variables: Variables }>()

  /**
   * 组装 `MutationRequest`：`jti` 是**当前会话**的 `jti`（spec §7.6 的审计字段）。
   */
  function mutationReq(
    c: { get(key: 'session'): { jti: string } | undefined; get(key: 'confirmationToken'): string | undefined },
    confirmToken: string | undefined,
    expectedConfirmToken: string | undefined,
    account: string | null,
  ): MutationRequest {
    return {
      confirmToken,
      expectedConfirmToken,
      sessionConfirmToken: c.get('confirmationToken'),
      jti: c.get('session')?.jti ?? null,
      account,
    }
  }

  /** 增自定义域的模块侧执行体：C2 已校验 → 调 CF → 变更语句 + 审计事件（事务由管线开）。 */
  async function applyCreate(
    ctx: { db: ReadPrepareDb },
    _req: MutationRequest,
    account: AccountRef,
    domain: string,
    workerName: string,
    zone: string,
    zoneId: string,
  ): Promise<MutationOutcome> {
    const res = await cfRequest(account, `/accounts/${account.accountId}/workers/domains`, {
      method: 'PUT',
      body: JSON.stringify({ hostname: domain, service: workerName, zone_id: zoneId }),
    })
    const cfSummary = `cf:status=${res.status}`

    if (res instanceof CfError || isCfFailure(res)) {
      const err = res instanceof CfError ? res : await cfErrorFromResponse(res)
      // 缺权限：记账语句进**同一事务**（A3），审计由管线记 failed。
      const scopeStmt = await scopeUpdateStatement(
        ctx.db,
        account.rowId,
        err.kind,
        new Date().toISOString(),
      )
      return {
        statements: [scopeStmt],
        audit: { action: 'worker_domain.create', target: domain, result: 'failed' },
        cfSummary,
        html: failureHtml(err.kind),
      }
    }

    // 成功即清除该账号的 missing 标记（spec §8），与变更同事务。
    const scopeStmt = await scopeUpdateStatement(
      ctx.db,
      account.rowId,
      'ok',
      new Date().toISOString(),
    )
    const domains = await readCfResult(res, parseWorkerDomainResult)
    if (domains.length !== 1 || domains[0].name !== domain || domains[0].workerName !== workerName
      || (domains[0].zoneId !== null && domains[0].zoneId !== zoneId)) throw new CfError('other', res.status)
    const created = domains[0]
    return {
      statements: [
        ctx.db
          .prepare(
            `INSERT INTO worker_domains (account_id, domain, worker_name, zone, status, synced_at, domain_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(account_id, domain) DO UPDATE SET
               domain_id = excluded.domain_id,
               worker_name = excluded.worker_name,
               zone = excluded.zone,
               status = excluded.status,
               synced_at = excluded.synced_at`,
          )
          .bind(
            account.rowId,
            domain,
            workerName,
            zone,
            created.status,
            new Date().toISOString(),
            created.id,
          ),
        scopeStmt,
      ],
      cacheScopes: [{ target: 'workers-domain', accountId: account.rowId }],
      audit: { action: 'worker_domain.create', target: domain, result: 'ok' },
      cfSummary,
      html: `<div class="notice">已创建 ${escapeHtml(domain)}（Worker: ${escapeHtml(workerName)}）</div>`,
    }
  }

  /** 删除的执行体。 */
  function applyDelete(
    domain: string,
    account: AccountRef,
    domainId: string,
  ): (ctx: { db: ReadPrepareDb }, req: MutationRequest) => Promise<MutationOutcome> {
    return async (ctx, _req) => {
      const res = await cfRequest(
        account,
        `/accounts/${account.accountId}/workers/domains/${encodeURIComponent(domainId)}`,
        { method: 'DELETE' },
      )
      const cfSummary = `cf:status=${res.status}`

      if (res instanceof CfError || isCfFailure(res)) {
        const err = res instanceof CfError ? res : await cfErrorFromResponse(res)
        const scopeStmt = await scopeUpdateStatement(
          ctx.db,
          account.rowId,
          err.kind,
          new Date().toISOString(),
        )
        return {
          statements: [scopeStmt],
          audit: { action: 'worker_domain.delete', target: domain, result: 'failed' },
          cfSummary,
          html: failureHtml(err.kind),
        }
      }

      await readCfResult(res, value => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)
          || (value as { id?: unknown }).id !== domainId) throw new CfError('other', res.status)
      })
      const scopeStmt = await scopeUpdateStatement(
        ctx.db,
        account.rowId,
        'ok',
        new Date().toISOString(),
      )
      return {
        statements: [
          ctx.db
            .prepare('DELETE FROM worker_domains WHERE account_id = ? AND domain = ?')
            .bind(account.rowId, domain),
          scopeStmt,
        ],
        cacheScopes: [{ target: 'workers-domain', accountId: account.rowId }],
        audit: { action: 'worker_domain.delete', target: domain, result: 'ok' },
        cfSummary,
        html: `<div class="notice">已删除 ${escapeHtml(domain)}</div>`,
      }
    }
  }

  /**
   * 渲染自定义域页并刷新当前会话的根路径确认 Cookie。
   *
   * GET与删除使用有界列表；创建成功转入确定账号的列表，失败返回独立表单。
   * 响应只展示管线产出的脱敏结果，不接受客户端指定的返回URL。
   */
  async function renderPage(
    c: Context<{ Bindings: Env; Variables: Variables }>,
    noticeHtml?: string,
    accountIdOverride?: string,
  ): Promise<Response> {
    const accountId = accountIdOverride ?? (c.req.query('account') || undefined)
    const q = c.req.query('q'), status = c.req.query('status')
    const page = await listWorkspaceWorkerDomains(db, { accountId, q, status, page: parsePage(c.req.query('page')) })
    const accounts = await loadWorkspaceAccounts(db, accountId, page.rows.map(row => row.account_id))
    const operationStates = await readWorkspaceOperations(db, accounts.map(row => row.id), [workersDomainManifest.id])
    const confirmToken = c.get('confirmationToken')
    const response = c.html(workerDomainListPage(basicWorkspaceContext(accounts, confirmToken, accountId), accounts, page, operationStates, { accountId, q, status }, noticeHtml))
    setConfirmationCookies(response.headers, confirmToken)
    return response
  }

  async function renderNewPage(c: Context<{ Bindings: Env; Variables: Variables }>, noticeHtml?: string, values: WorkerDomainFormValues = {}, accountId?: string): Promise<Response> {
    const selected = accountId ?? (c.req.query('account') || undefined)
    const accounts = await loadWorkspaceAccounts(db, selected)
    const confirmToken = c.get('confirmationToken')
    const response = c.html(workerDomainCreatePage(basicWorkspaceContext(accounts, confirmToken, selected), values, noticeHtml))
    setConfirmationCookies(response.headers, confirmToken)
    return response
  }
  app.on(WORKER_DOMAIN_ROUTES.new.method, WORKER_DOMAIN_ROUTES.new.path, c => renderNewPage(c))
  app.on(WORKER_DOMAIN_ROUTES.list.method, WORKER_DOMAIN_ROUTES.list.path, (c) => renderPage(c))

  app.on(WORKER_DOMAIN_ROUTES.create.method, WORKER_DOMAIN_ROUTES.create.path, async (c) => {
    const form = await c.req.formData().catch(() => null)
    const domain = form?.get('domain')
    const workerName = form?.get('worker_name')
    const zone = form?.get('zone')
    const account = form?.get('account')
    const confirmToken = form?.get('confirm_token')
    const accountId = submittedAccountId(account, c.req.query('account'))
    // 表单里的 account 是 D1 行 id；CF 路径要的是该行的 cf_account_id（本地查，不打 CF）。
    const accountCfId = await cfAccountIdOfRow(accountId)
    const expected = readConfirmCookie(c, c.get('confirmationToken'))
    const domainName = typeof domain === 'string' ? domain : ''
    const worker = typeof workerName === 'string' ? workerName : ''
    const zoneName = typeof zone === 'string' ? zone : ''
    let created = false

    const result = await runMutation(
      mutationReq(
        c,
        typeof confirmToken === 'string' ? confirmToken : undefined,
        expected,
        accountId,
      ),
      async (ctx, req) => {
        if (accountId === null || accountCfId === '') {
          return {
            statements: [],
            audit: { action: 'worker_domain.create', target: null, result: 'failed' as const },
            html: '<div class="error">账号无效</div>',
          }
        }
        // C2 同账号绑定：zone 必须属于该账号，跨账号绑定平台不允许。
        // 校验先于任何 CF 调用（不产生外部副作用）。
        const zoneId = await zoneIdForAccount(ctx.db, accountId, zoneName)
        if (zoneId === null) {
          return {
            statements: [],
            audit: { action: 'worker_domain.create', target: domainName, result: 'failed' as const },
            html: '<div class="error">Zone 与 Worker 必须同账号</div>',
          }
        }
        const outcome = await applyCreate(ctx, req, { rowId: accountId, accountId: accountCfId }, domainName, worker, zoneName, zoneId)
        created = outcome.audit.result === 'ok'
        return outcome
      },
    )
    if (result.status === 'ok' && created) return c.redirect(resourceUrl(workersDomainManifest.prefix, { accountId: accountId! }))
    return renderNewPage(c, result.html, { domain: domainName, worker_name: worker, zone: zoneName }, accountCfId === '' ? undefined : accountId ?? undefined)
  })

  app.on(WORKER_DOMAIN_ROUTES.delete.method, WORKER_DOMAIN_ROUTES.delete.path, async (c) => {
    const domain = c.req.param('id')!
    const form = await c.req.formData().catch(() => null)
    const confirmToken = form?.get('confirm_token')
    const account = await accountOfDomain(domain, submittedAccountId(form?.get('account'), c.req.query('account')))
    const result = await runMutation(
      mutationReq(
        c,
        typeof confirmToken === 'string' ? confirmToken : undefined,
        readConfirmCookie(c, c.get('confirmationToken')),
        account?.accountId ?? null,
      ),
      (ctx, req) =>
        account === null
          ? Promise.resolve({
              statements: [],
              audit: { action: 'worker_domain.delete' as const, target: domain, result: 'failed' as const },
              html: '<div class="error">自定义域不存在</div>',
            })
          : !account.domainId
            ? Promise.resolve({
                statements: [], audit: { action: 'worker_domain.delete', target: domain, result: 'failed' as const },
                html: '<div class="error">缺少 CF Domain ID，请先同步后再删除</div>',
              })
            : applyDelete(domain, account, account.domainId)(ctx, req),
    )
    return renderPage(c, result.html, account?.rowId)
  })

  app.on(WORKER_DOMAIN_ROUTES.sync.method, WORKER_DOMAIN_ROUTES.sync.path, async (c) => {
    const form = await c.req.formData().catch(() => null)
    const urlAccount = c.req.query('account') || undefined
    const submitted = form?.get('account') || urlAccount
    const accountId = submittedAccountId(submitted, urlAccount) ?? undefined
    if (submitted && accountId === undefined) throw new WorkspaceContextError()
    const scope = { accountId }
    const state = await scheduleSync(c.executionCtx, scope)
    if (state === 'budget_insufficient') return c.html(publicPage('同步暂不可用', `<p class="notice">同步预算不足，请稍后重试</p><a class="btn" href="${escapeHtml(resourceUrl(workersDomainManifest.prefix, scope))}">返回资源页</a>`))
    if (state === 'busy') return renderPage(c, '<div class="notice">同步进行中</div>', accountId)
    if (state === 'deferred') {
      const active = await readActiveSyncRun(db, WORKER_DOMAIN_SYNC_TASK_ID, scope)
      return renderPage(c, `<div class="notice">同步等待重试，下次可执行：${escapeHtml(active?.next_attempt_at ?? '请稍后重试')}</div>`, accountId)
    }
    return renderPage(c, '<div class="notice">已排队</div>', accountId)
  })

  /**
   * 读自定义域所属账号（本地 D1，不打 CF）。
   *
   * `worker_domains.account_id` 存的是 D1 行 id，故 `rowId` 直接用它；`accountId`
   * 要的是该账号的 `cf_account_id`（CF 路径段），这里连一次 `accounts` 取出来。
   */
  async function accountOfDomain(domain: string, submittedAccount: unknown): Promise<(AccountRef & { domainId: string | null }) | null> {
    if (typeof submittedAccount !== 'string' || submittedAccount === '') return null
    const rows = await query<{ account_id: string; domain_id: string | null }>(
      db,
      'SELECT account_id, domain_id FROM worker_domains WHERE account_id = ? AND domain = ?',
      submittedAccount,
      domain,
    )
    const row = rows[0]
    if (row === undefined) return null
    return { rowId: row.account_id, accountId: await cfAccountIdOfRow(row.account_id), domainId: row.domain_id }
  }

  /**
   * D1 行 id → `accounts.cf_account_id`（本地只读，不打 CF）。
   *
   * 行不存在时返回空串：CF 侧会以 404/403 失败并记账——绝不"没查到就拿行 id 顶上"
   * （那正是本次修复的缺陷）。
   */
  async function cfAccountIdOfRow(rowId: string | null): Promise<string> {
    if (rowId === null) return ''
    const rows = await query<{ cf_account_id: string }>(
      db,
      'SELECT cf_account_id FROM accounts WHERE id = ?',
      rowId,
    )
    return rows[0]?.cf_account_id ?? ''
  }

  return app
}
