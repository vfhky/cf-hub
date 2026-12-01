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
import type { Env, Variables } from '../index'
import { readConfirmCookie, CONFIRM_COOKIE_NAME } from '../middleware/csrf'
import { setCookie } from 'hono/cookie'
import { newConfirmToken } from '../services/mutation'
import { CONFIRM_COOKIE_MAX_AGE_SECONDS } from '../modules/zone/routes'
import { verifyToken } from '../integrations/cf/verify'
import {
  deleteAccountStatement,
  insertAccountStatement,
  sealToken,
} from '../services/accounts'
import { runMutation, type MutationOutcome } from '../services/mutation'
import { accountsPage, type AccountRowView } from '../views/accounts'
import { listAccounts } from '../services/accounts'
import { escapeHtml } from '../views/html'

/** 路由依赖（由 `index.ts` 从已校验配置传入；本模块不读 env）。 */
export interface AccountsRouteOptions {
  db: D1Database
  /** 账号 Token 的 AES 密钥（`getEncKey` 派生；密钥句柄不进本模块）。 */
  tokenEncKey: CryptoKey
}

/** 建账号失败的固定文案（不含用户输入、不含 Token）。 */
const ERR_REQUIRED = '请填写账号名、CF Account ID 与 Token'
const ERR_VERIFY = 'Token 校验未通过，请确认 Token 有效且具备 Zone:Read 权限'
const ERR_SEAL = 'Token 加密失败，未写入任何数据'
/** 二次确认没过：多半是 Secure Cookie 没存下（例如先前用 http 访问过）。 */
const ERR_CONFIRM = '需要二次确认，请刷新页面后重试'
/** 事务内写入失败。 */
const ERR_WRITE = '写入失败，请重试'

export function accountsRoutes(options: AccountsRouteOptions): Hono<{ Bindings: Env; Variables: Variables }> {
  const { db, tokenEncKey } = options
  const app = new Hono<{ Bindings: Env; Variables: Variables }>()

  // 列表在 dashboard 的账号面板里，这里只做重定向，避免两处重复渲染。
  app.get('/', (c) => c.redirect('/dashboard'))

  /**
   * 建账号失败：渲染**完整页面**（账号列表 + 表单 + 错误）。
   *
   * 刻意不直接返回 `accountsFormHtml()` 片段——那样浏览器会渲染成没有
   * `<html>`/没有样式表的原始内容（用户看到的「没有任何 UI」就是这个）。
   */
  async function renderError(
    c: Context<{ Bindings: Env; Variables: Variables }>,
    error: string,
  ): Promise<Response> {
    const rows = await listAccounts(db)
    const accounts: AccountRowView[] = rows.map((r) => ({
      id: r.id,
      name: r.name,
      cfAccountId: r.cfAccountId,
      scopes: r.scopes,
    }))
    // 错误页也要能继续提交：生成新的二次确认 token 并下发配套 Cookie，
    // 否则用户在错误页上再点一次「添加账号」又会撞上「需要二次确认」。
    const confirmToken = newConfirmToken()
    setCookie(c, CONFIRM_COOKIE_NAME, confirmToken, {
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      path: '/',
      maxAge: CONFIRM_COOKIE_MAX_AGE_SECONDS,
    })
    return c.html(accountsPage(accounts, error, confirmToken), 200)
  }

  app.post('/', async (c) => {
    const form = await c.req.formData().catch(() => null)
    const name = String(form?.get('name') ?? '').trim()
    const cfAccountId = String(form?.get('cf_account_id') ?? '').trim()
    const token = String(form?.get('token') ?? '')
    const confirmToken = form?.get('confirm_token')
    const expected = readConfirmCookie(c)

    if (name === '' || cfAccountId === '' || token === '') {
      return renderError(c, ERR_REQUIRED)
    }

    // 先校验再落库：校验不过绝不写入（fail-closed）。明文只在本调用期间存在。
    const verified = await verifyToken(token)
    if (!verified.ok) {
      return renderError(c, ERR_VERIFY)
    }

    // 行 id 同时是解密 AAD；先有 id 才能加密。
    const rowId = crypto.randomUUID()
    let sealed: { cipher: string; nonce: string }
    try {
      sealed = await sealToken(tokenEncKey, rowId, token)
    } catch {
      // 加密失败：不写库、不回显任何细节。
      return renderError(c, ERR_SEAL)
    }

    // **必须区分管线结果**：原先无论成功与否都 302 回 /dashboard，
    // 于是「二次确认没过」「写入失败」全变成静默——用户看到页面跳回去、
    // 账号却没出现，且没有任何提示（本次线上现象就是这个）。
    const result = await runMutation(
      {
        db,
        confirmToken: typeof confirmToken === 'string' ? confirmToken : undefined,
        expectedConfirmToken: expected,
        jti: c.get('session')?.jti ?? null,
        account: cfAccountId,
      },
      (ctx, _req) => createOutcome(ctx.db, rowId, name, cfAccountId, sealed),
    )
    if (result.status === 'rejected') {
      return renderError(c, ERR_CONFIRM)
    }
    if (result.status === 'failed') {
      return renderError(c, ERR_WRITE)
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
        expectedConfirmToken: readConfirmCookie(c),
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

