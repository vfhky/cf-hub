/**
 * Zone 模块路由（spec §2、§7.5、§8、§9、§10.1；plan Task 12）。
 *
 * 路由由 `index.ts` 收集后挂载（`app.route('/zones', ...)`），故 `RouteDef.path` 是
 * 相对挂载点 `/zones` 的路径：
 *
 * - `GET /`：跨账号列表，**只读 D1**（页面永不实时打 CF API，spec §10）。
 * - `POST /`：建 Zone，走 `runMutation`（二次确认 → CF → D1 事务 → 审计）。
 * - `POST /:id/pause`：暂停 Zone，不修改生命周期 `status`。
 * - `POST /:id/delete`：删。
 * - `POST /sync`：`ctx.waitUntil()` 起后台同步，立即返回"已排队"（spec §10.1）。
 *
 * 确认 token 由入口认证后按会话 jti/iat 派生，全页及多标签页共用稳定值。
 * 表单、根路径 HttpOnly Cookie 与当前会话期望值必须三者相等；用途与会话
 * 签名隔离，不是一次性口令或独立二次授权。Cookie 属性由公共服务统一设置。
 *
 * 不变量：
 * - 写操作**只经 `runMutation`**，模块不自行写 D1（A3）：`apply` 只做 CF 调用并
 *   返回"要在同一事务里写的语句"（含能力记账的 UPDATE），事务与审计由管线负责。
 * - 二次确认不过 → 拒绝，**先于任何 CF 调用**（管线保证）。
 * - CF 调用成功（含建/暂停/删）→ 清除该账号的 `missing:` 标记（spec §8 首次成功
 *   即清除），且这条记账与变更同事务。
 * - 响应体不含 Token 明文/密文/nonce/配置值（A1）：CF 错误只出固定提示 + 权限名。
 * - 审计行的 `jti` 是**真实会话**的 `jti`（spec §7.6 的审计字段之一）：由
 *   `authMiddleware` 放进上下文的 `session` 提供，本模块不重新解 Cookie。
 * - 未登录由 `index.ts` 的 `authMiddleware` 拦在 `/zones` 前缀上（本模块不重复鉴权）。
 */

import { Hono, type Context } from 'hono'
import type { ModuleRouteDeps, ModuleMutationRequest as MutationRequest, ModuleMutationOutcome as MutationOutcome } from '../types'
import type { ReadPrepareDb } from '../../db/client'
import type { AccountRow, ZoneRow } from '../../services/cache-types'
import { ZONE_ROUTES } from './manifest'
import type { Env, Variables } from '../../app-types'
import { query } from '../../db/client'
import { readCfResult } from '../../integrations/cf/response'
import { CfError, cfErrorFromResponse, isCfFailure } from '../../integrations/cf/errors'
import { readConfirmCookie, setConfirmationCookies } from '../../services/confirmation'
import { escapeHtml } from '../../views/html'
import { renderZonePage } from '../../views/dashboard-view'
import { capabilityNote, joinNs, parseZoneResult, assertZoneAccount, scopeUpdateStatement, REQUIRED_SCOPES } from './shared'

export type ZoneRouteOptions = ModuleRouteDeps
export type { AccountRow, ZoneRow } from '../../services/cache-types'

/**
 * 一次变更要用的账号定位信息。
 *
 * **两种 id 各司其职**（Task 15 修复的缺陷）：
 * - `rowId` = `accounts.id`（D1 行 id）：取密文、解密 AAD、能力记账的 WHERE，
 *   以及写 `zones.account_id`（外键指向 `accounts.id`）都用它；
 * - `accountId` = `accounts.cf_account_id`：CF API 路径里的账号段、审计 `account`
 *   列用它。
 *
 * 用行 id 拼 CF 路径会让每个调用都打到不存在的账号——本地测试用替身 fetch 看不出来，
 * 一上真凭据全线失败。
 */
interface AccountRef {
  /** `accounts.id`（解密 AAD、记账 WHERE、`zones.account_id`）。 */
  rowId: string
  /** `accounts.cf_account_id`（CF 路径段、审计 `account` 列）。 */
  accountId: string
}

async function loadAccounts(db: ReadPrepareDb): Promise<AccountRow[]> {
  return query<AccountRow>(
    db,
    'SELECT id, name, cf_account_id, scopes, scopes_probed_at FROM accounts',
  )
}

/** 跨账号读全部 zone：页面唯一数据源（只读 D1）。 */
async function loadZones(db: ReadPrepareDb): Promise<ZoneRow[]> {
  return query<ZoneRow>(db, 'SELECT account_id, zone_id, name, status, paused, assigned_ns FROM zones')
}

/** 失败提示：只出固定串 + 权限名（不含响应体、不含 Token）。 */
function failureHtml(kind: string): string {
  if (kind === 'missing_scope') return `<div class="error">该账号 Token 缺 ${escapeHtml(REQUIRED_SCOPES.join('、'))}，已跳过</div>`
  if (kind === 'rate_limited') return '<div class="error">CF 限流，请稍后重试</div>'
  return '<div class="error">变更失败</div>'
}

/**
 * 构造 Zone 路由。
 *
 * 依赖由服务层注入只读/语句构造能力与 CF、写管线、调度闭包；
 * 模块不接收裸 D1、真实 prepared statement 或账号加密密钥。
 */
export function zoneRoutes(options: ZoneRouteOptions): Hono<{ Bindings: Env; Variables: Variables }> {
  const { db, cfRequest, mutate: runMutation, scheduleSync } = options
  const app = new Hono<{ Bindings: Env; Variables: Variables }>()

  /**
   * 组装 `MutationRequest`：`expectedConfirmToken` 是 Cookie 里的期望值，
   * `jti` 是**当前会话**的 `jti`（spec §7.6 的审计字段，由鉴权中间件提供）。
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

  /** 建 Zone 的模块侧执行体：调 CF → 变更语句 + 审计事件（事务由管线开）。 */
  async function applyCreate(
    ctx: { db: ReadPrepareDb },
    req: MutationRequest,
    account: AccountRef,
    name: string,
  ): Promise<MutationOutcome> {
    const res = await cfRequest(account, '/zones', {
      method: 'POST',
      body: JSON.stringify({ name, account: { id: account.accountId }, jump_start: false }),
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
        audit: { action: 'zone.create', target: null, result: 'failed' },
        cfSummary,
        html: failureHtml(err.kind),
      }
    }

    // 建 Zone 不做激活状态机（spec §2）：CF 返回的 NS 直接存、直接显示。
    const zones = await readCfResult(res, parseZoneResult)
    assertZoneAccount(zones, account.accountId)
    if (zones.length !== 1 || zones[0].name !== name) throw new CfError('other', res.status)
    const created = zones[0]
    const zoneId = created.id
    const assignedNs = joinNs(created.name_servers)
    // 成功即清除该账号的 missing 标记（spec §8），与变更同事务。
    const scopeStmt = await scopeUpdateStatement(
      ctx.db,
      account.rowId,
      'ok',
      new Date().toISOString(),
    )
    return {
      statements: [
        ctx.db
          .prepare(
            `INSERT INTO zones (account_id, zone_id, name, status, ns_delegation, assigned_ns,
                                expires_at, custom_domain_count, synced_at, paused)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            account.rowId,
            zoneId,
            name,
            created?.status ?? 'pending',
            created?.ns_delegation ?? null,
            assignedNs,
            created?.expires_at ?? null,
            // CF 建 Zone 的响应里没有"自定义域计数"这个字段（列表接口也没有），
            // 故该列保持默认 0——不是"忘了填"，是平台不提供（spec §11 保留该列）。
            0,
            new Date().toISOString(),
            created.paused === null ? null : Number(created.paused),
          ),
        scopeStmt,
      ],
      audit: { action: 'zone.create', target: zoneId, result: 'ok' },
      cfSummary,
      html: `<div class="notice">已创建 ${escapeHtml(name)}（分配的 NS: ${escapeHtml(assignedNs ?? '—')}）</div>`,
    }
  }

  /** 暂停/删除的执行体。 */
  function applyChange(
    action: 'zone.pause' | 'zone.delete',
    zoneId: string,
    account: AccountRef,
  ): (ctx: { db: ReadPrepareDb }, req: MutationRequest) => Promise<MutationOutcome> {
    return async (ctx, _req) => {
      const path = `/zones/${encodeURIComponent(zoneId)}`
      const res =
        action === 'zone.pause'
          ? await cfRequest(account, path, {
              method: 'PATCH',
              body: JSON.stringify({ paused: true }),
            })
          : await cfRequest(account, path, { method: 'DELETE' })
      const cfSummary = `cf:status=${res.status}`

      if (res instanceof CfError || isCfFailure(res)) {
        const err = res instanceof CfError ? res : await cfErrorFromResponse(res)
        // 记账语句进同一事务（A3）。
        const scopeStmt = await scopeUpdateStatement(
          ctx.db,
          account.rowId,
          err.kind,
          new Date().toISOString(),
        )
        return {
          statements: [scopeStmt],
          audit: { action, target: zoneId, result: 'failed' },
          cfSummary,
          html: failureHtml(err.kind),
        }
      }

      await readCfResult(res, value => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)
          || (value as { id?: unknown }).id !== zoneId) throw new CfError('other', res.status)
        if (action === 'zone.pause') {
          const zones = parseZoneResult(value)
          assertZoneAccount(zones, account.accountId)
          if (zones[0].paused !== true) throw new CfError('other', res.status)
        }
      })
      // 成功只清除本次写能力的失败标记，与变更同事务。
      const scopeStmt = await scopeUpdateStatement(
        ctx.db,
        account.rowId,
        'ok',
        new Date().toISOString(),
      )
      const statements =
        action === 'zone.pause'
          ? [
              ctx.db
                .prepare('UPDATE zones SET paused = ? WHERE account_id = ? AND zone_id = ?')
                .bind(1, account.rowId, zoneId),
            ]
          : [
              ctx.db
                .prepare('DELETE FROM zones WHERE account_id = ? AND zone_id = ?')
                .bind(account.rowId, zoneId),
            ]
      return {
        statements: [...statements, scopeStmt],
        audit: { action, target: zoneId, result: 'ok' },
        cfSummary,
        html: `<div class="notice">${action === 'zone.pause' ? '已暂停' : '已删除'} ${escapeHtml(zoneId)}</div>`,
      }
    }
  }

  /**
   * 渲染 Zone 页并刷新当前会话的根路径确认 Cookie。
   *
   * GET 与写操作的 POST 共用：写完后**原地重渲染列表**（顶部显示管线产出的结果片段），
   * 而不是跳到一个只有一行字的结果页——用户建完还能继续建，列表也立刻反映变更。
   */
  async function renderPage(
    c: Context<{ Bindings: Env; Variables: Variables }>,
    noticeHtml?: string,
  ): Promise<Response> {
    const [accounts, zones] = await Promise.all([loadAccounts(db), loadZones(db)])
    // 所有表单复用当前会话的稳定确认值。
    const confirmToken = c.get('confirmationToken')
    const response = c.html(renderZonePage(accounts, zones, confirmToken, noticeHtml))
    setConfirmationCookies(response.headers, confirmToken)
    return response
  }

  app.on(ZONE_ROUTES.list.method, ZONE_ROUTES.list.path, (c) => renderPage(c))

  app.on(ZONE_ROUTES.create.method, ZONE_ROUTES.create.path, async (c) => {
    const form = await c.req.formData().catch(() => null)
    const name = form?.get('name')
    const account = form?.get('account')
    const confirmToken = form?.get('confirm_token')
    const accountId = typeof account === 'string' && account !== '' ? account : null
    // 表单里的 account 是 D1 行 id；CF 路径要的是该行的 cf_account_id（本地查，不打 CF）。
    const accountCfId = await cfAccountIdOfRow(accountId)
    // 只从重复 Cookie 中接受与当前会话期望值匹配的候选。
    const expected = readConfirmCookie(c, c.get('confirmationToken'))
    const zoneName = typeof name === 'string' ? name : ''

    const result = await runMutation(
      mutationReq(
        c,
        typeof confirmToken === 'string' ? confirmToken : undefined,
        expected,
        accountId,
      ),
      (ctx, req) =>
        accountId === null || accountCfId === ''
          ? Promise.resolve({
              statements: [],
              audit: { action: 'zone.create', target: null, result: 'failed' as const },
              html: '<div class="error">账号无效</div>',
            })
          : applyCreate(ctx, req, { rowId: accountId, accountId: accountCfId }, zoneName),
    )
    return renderPage(c, result.html)
  })

  app.on(ZONE_ROUTES.pause.method, ZONE_ROUTES.pause.path, async (c) => {
    const zoneId = c.req.param('id')!
    const form = await c.req.formData().catch(() => null)
    const confirmToken = form?.get('confirm_token')
    const account = await accountOfZone(zoneId, form?.get('account'))
    const result = await runMutation(
      // 期望值同样取自 HttpOnly Cookie（双提交）：跨站伪造的表单带不出它。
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
              audit: { action: 'zone.pause' as const, target: zoneId, result: 'failed' as const },
              html: '<div class="error">zone 不存在</div>',
            })
          : applyChange('zone.pause', zoneId, account)(ctx, req),
    )
    return renderPage(c, result.html)
  })

  app.on(ZONE_ROUTES.delete.method, ZONE_ROUTES.delete.path, async (c) => {
    const zoneId = c.req.param('id')!
    const form = await c.req.formData().catch(() => null)
    const confirmToken = form?.get('confirm_token')
    const account = await accountOfZone(zoneId, form?.get('account'))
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
              audit: { action: 'zone.delete' as const, target: zoneId, result: 'failed' as const },
              html: '<div class="error">zone 不存在</div>',
            })
          : applyChange('zone.delete', zoneId, account)(ctx, req),
    )
    return renderPage(c, result.html)
  })

  app.on(ZONE_ROUTES.sync.method, ZONE_ROUTES.sync.path, async (c) => {
    const state = await scheduleSync(c.executionCtx)
    if (state === 'budget_insufficient') return c.html('<div class="notice">同步预算不足，请稍后重试</div>')
    if (state === 'busy') return c.html('<div class="notice">同步进行中</div>')
    return renderPage(c, '<div class="notice">已排队</div>')
  })


  /**
   * 读 zone 所属账号（本地 D1，不打 CF）。
   *
   * `zones.account_id` 存的是 D1 行 id，故 `rowId` 直接用它；`accountId` 要的是
   * 该账号的 `cf_account_id`（CF 路径段），这里连一次 `accounts` 取出来。
   */
  async function accountOfZone(zoneId: string, submittedAccount: unknown): Promise<AccountRef | null> {
    if (typeof submittedAccount !== 'string' || submittedAccount === '') return null
    const rows = await query<{ account_id: string }>(
      db,
      'SELECT account_id FROM zones WHERE account_id = ? AND zone_id = ?',
      submittedAccount,
      zoneId,
    )
    const row = rows[0]
    if (row === undefined) return null
    return { rowId: row.account_id, accountId: await cfAccountIdOfRow(row.account_id) }
  }

  /**
   * D1 行 id → `accounts.cf_account_id`（本地只读，不打 CF）。
   *
   * 行不存在时返回空串：调用方要么已判空（建 Zone 的 `accountId === null` 分支），
   * 要么 CF 侧会以 404/403 失败并记账——绝不"没查到就拿行 id 顶上"（那正是本次
   * 修复的缺陷）。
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
