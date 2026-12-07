/**
 * 账号管理路由（spec §7.2、§11）。
 *
 * 写操作一律走 `services/mutation.ts` 的 `runMutation`：二次确认 → 执行体产出变更语句
 * → 变更与审计在**同一 D1 事务**内提交。本模块不直接写 D1（CLAUDE.md）。
 *
 * Token 明文的安全边界（A1）：
 * - 只在 `verifyToken` 与 `sealToken` 两个调用期间存在，出作用域即弃。
 * - 不落库（只存密文 + nonce）、不写日志、不进错误链、不回显。
 * - 校验不过或加密失败一律拒绝，绝不"先存了再说"（fail-closed）。
 */

import { Hono, type Context } from 'hono'
import type { Env, Variables } from '../app-types'
import { readConfirmCookie, setConfirmationCookies } from '../services/confirmation'
import { verifyToken, TokenVerifyError } from '../integrations/cf/verify'
import type { Budget } from '../services/budget'
import { CF_SCOPES } from '../integrations/cf/scopes'
import {
  deleteAccountStatement,
  insertAccountStatement,
  sealToken,
} from '../services/accounts'
import { runMutation, type MutationOutcome } from '../services/mutation'
import { accountsPage, accountDetailPage, accountNewPage } from '../views/accounts'
import { listWorkspaceAccounts, loadWorkspaceAccounts, loadAccountOverview, readWorkspaceOperations, parsePage, WorkspaceContextError } from '../services/workspace'
import { MODULE_REGISTRY } from '../modules/registry'
import { basicWorkspaceContext } from '../views/layout'
import { escapeHtml } from '../views/html'
import type { ModuleRouteDeps } from '../modules/types'
import { acceptsLiveJson, loadLiveAccount } from '../services/live-read'
import { loadLiveSummary } from '../services/live-summary'
import { liveSummaryPage } from '../views/live-summary'

/** 路由依赖（由 `index.ts` 从已校验配置传入；本模块不读 env）。 */
export interface AccountsRouteOptions {
  db: D1Database
  /** 账号 Token 的 AES 密钥（`getEncKey` 派生；密钥句柄不进本模块）。 */
  tokenEncKey: CryptoKey
  budget: Budget
  live: Pick<ModuleRouteDeps, 'readCf' | 'dnsCountPageSize'>
}

/** 建账号失败的固定文案（不含用户输入、不含 Token）。 */
const ERR_REQUIRED = '请填写账号名、CF Account ID 与 Token'
const ERR_VERIFY = `Token 校验未通过，请确认 Token 有效且具备 ${CF_SCOPES.zone.read.join('、')} 权限`
const ERR_SEAL = 'Token 加密失败，未写入任何数据'
/** 确认凭据缺失或与当前会话不匹配时，提示刷新恢复。 */
const ERR_CONFIRM = '需要二次确认，请刷新页面后重试'
/** 事务内写入失败。 */
const ERR_WRITE = '写入失败，请重试'

export function accountsRoutes(options: AccountsRouteOptions): Hono<{ Bindings: Env; Variables: Variables }> {
  const { db, tokenEncKey, budget } = options
  const app = new Hono<{ Bindings: Env; Variables: Variables }>()

  app.get('/', async c => {
    const accountId = c.req.query('account') || undefined
    const [page, accounts] = await Promise.all([
      listWorkspaceAccounts(db, parsePage(c.req.query('page')), accountId), loadWorkspaceAccounts(db, accountId),
    ])
    const confirmToken = c.get('confirmationToken')
    const response = c.html(accountsPage(page.rows.map(row => ({ id: row.id, name: row.name,
      cfAccountId: row.cf_account_id, scopes: row.scopes })), undefined, confirmToken, page,
      { ...basicWorkspaceContext(accounts, confirmToken), accountId }))
    setConfirmationCookies(response.headers, confirmToken)
    return response
  })

  app.get('/new', async c => {
    const accounts = await loadWorkspaceAccounts(db)
    const confirmToken = c.get('confirmationToken')
    const response = c.html(accountNewPage(basicWorkspaceContext(accounts, confirmToken)))
    setConfirmationCookies(response.headers, confirmToken)
    return response
  })

  app.get('/:id/summary', async c => {
    c.header('Vary', 'Accept'); c.header('Cache-Control', 'no-store')
    const id = c.req.param('id')
    if (c.req.query('account') !== undefined && c.req.query('account') !== id) throw new WorkspaceContextError()
    const account = await loadLiveAccount(db, id)
    const summary = await loadLiveSummary(options.live.readCf, account)
    if (acceptsLiveJson(c.req.header('Accept'))) return c.json(summary)
    const accounts = await loadWorkspaceAccounts(db, id), confirmToken = c.get('confirmationToken')
    const response = c.html(liveSummaryPage(basicWorkspaceContext(accounts, confirmToken, id), summary))
    setConfirmationCookies(response.headers, confirmToken)
    return response
  })

  app.get('/:id', async c => {
    const account = await loadAccountOverview(db, c.req.param('id'))
    if (account === undefined) throw new WorkspaceContextError()
    const [accounts, states] = await Promise.all([
      loadWorkspaceAccounts(db, account.id), readWorkspaceOperations(db, [account.id], MODULE_REGISTRY.map(module => module.manifest.id)),
    ])
    const confirmToken = c.get('confirmationToken')
    const response = c.html(accountDetailPage(basicWorkspaceContext(accounts, confirmToken, account.id), account, states))
    setConfirmationCookies(response.headers, confirmToken)
    return response
  })

  /**
   * 创建失败返回独立表单，仅保留非秘密字段；删除失败返回账号列表。
   * 两种响应均复用公共壳与会话确认凭据，不回填Token。
   */
  async function renderError(
    c: Context<{ Bindings: Env; Variables: Variables }>,
    error: string,
    values?: { name: string; cfAccountId: string },
  ): Promise<Response> {
    const accounts = await loadWorkspaceAccounts(db)
    // 错误页复用当前会话的稳定凭据并刷新根 Cookie，允许修正字段后继续提交。
    const confirmToken = c.get('confirmationToken')
    const context = basicWorkspaceContext(accounts, confirmToken)
    const page = values === undefined ? await listWorkspaceAccounts(db) : undefined
    const response = c.html(page === undefined
      ? accountNewPage(context, error, values)
      : accountsPage(page.rows.map(row => ({ id: row.id, name: row.name, cfAccountId: row.cf_account_id, scopes: row.scopes })), error, confirmToken, page, context), 200)
    setConfirmationCookies(response.headers, confirmToken)
    return response
  }

  app.post('/', async (c) => {
    const form = await c.req.formData().catch(() => null)
    const name = String(form?.get('name') ?? '').trim()
    const cfAccountId = String(form?.get('cf_account_id') ?? '').trim()
    const token = String(form?.get('token') ?? '')
    const confirmToken = form?.get('confirm_token')
    const expected = readConfirmCookie(c, c.get('confirmationToken'))

    if (name === '' || cfAccountId === '' || token === '') {
      return renderError(c, ERR_REQUIRED, { name, cfAccountId })
    }

    let failureMessage = ERR_WRITE

    // **必须区分管线结果**：原先无论成功与否都 302 回 /dashboard，
    // 于是「二次确认没过」「写入失败」全变成静默——用户看到页面跳回去、
    // 账号却没出现，且没有任何提示（本次线上现象就是这个）。
    const result = await runMutation(
      {
        db,
        confirmToken: typeof confirmToken === 'string' ? confirmToken : undefined,
        expectedConfirmToken: expected,
        sessionConfirmToken: c.get('confirmationToken'),
        jti: c.get('session')?.jti ?? null,
        account: cfAccountId,
      },
      async (ctx) => {
        const verified = await verifyToken(token, cfAccountId, budget)
        if (!verified.ok) {
          failureMessage = ERR_VERIFY
          throw new TokenVerifyError()
        }
        const rowId = crypto.randomUUID()
        let sealed: { cipher: string; nonce: string }
        try {
          sealed = await sealToken(tokenEncKey, rowId, token)
        } catch {
          failureMessage = ERR_SEAL
          throw new Error(ERR_SEAL)
        }
        return createOutcome(ctx.db, rowId, name, cfAccountId, sealed)
      },
    )
    if (result.status === 'rejected') {
      return renderError(c, ERR_CONFIRM, { name, cfAccountId })
    }
    if (result.status === 'failed') {
      return renderError(c, failureMessage, { name, cfAccountId })
    }
    return c.redirect('/dashboard')
  })

  app.post('/:id/delete', async (c) => {
    const id = c.req.param('id')
    const form = await c.req.formData().catch(() => null)
    const confirmToken = form?.get('confirm_token')

    const result = await runMutation(
      {
        db,
        confirmToken: typeof confirmToken === 'string' ? confirmToken : undefined,
        expectedConfirmToken: readConfirmCookie(c, c.get('confirmationToken')),
        sessionConfirmToken: c.get('confirmationToken'),
        jti: c.get('session')?.jti ?? null,
        account: id,
      },
      (ctx) => deleteOutcome(ctx.db, id),
    )
    if (result.status === 'rejected') {
      return renderError(c, ERR_CONFIRM)
    }
    if (result.status === 'failed') {
      return renderError(c, ERR_WRITE)
    }
    return c.redirect('/dashboard')
  })

  return app
}

/** 建账号的执行体：变更语句 + 审计事件（事务由管线开）。 */
function createOutcome(
  db: D1Database,
  rowId: string,
  name: string,
  cfAccountId: string,
  sealed: { cipher: string; nonce: string },
): Promise<MutationOutcome> {
  return Promise.resolve({
    statements: [
      insertAccountStatement(db, {
        id: rowId,
        name,
        cfAccountId,
        tokenCipher: sealed.cipher,
        nonce: sealed.nonce,
      }),
    ],
    audit: { action: 'account.create', target: cfAccountId, result: 'ok' },
    html: `<p class="notice" role="status">已添加账号 ${escapeHtml(name)}</p>`,
  })
}

/** 删账号的执行体：zones / worker_domains 靠外键 CASCADE 一并删除。 */
function deleteOutcome(db: D1Database, id: string): Promise<MutationOutcome> {
  return Promise.resolve({
    statements: [deleteAccountStatement(db, id)],
    audit: { action: 'account.delete', target: id, result: 'ok' },
    html: '<p class="notice" role="status">已删除账号</p>',
  })
}

