/**
 * Zone 模块路由（spec §2、§7.5、§8、§9、§10.1；plan Task 12）。
 *
 * 路由由 `index.ts` 收集后挂载（`app.route('/zones', ...)`），故 `RouteDef.path` 是
 * 相对挂载点 `/zones` 的路径：
 *
 * - `GET /`：跨账号列表，**只读 D1**（页面永不实时打 CF API，spec §10）。
 * - `POST /`：建 Zone，走 `runMutation`（二次确认 → CF → D1 事务 → 审计）。
 * - `POST /:id/pause`：Zone 的"改"= 暂停/计划切换（spec §2）。
 * - `POST /:id/delete`：删。
 * - `POST /sync`：`ctx.waitUntil()` 起后台同步，立即返回"已排队"（spec §10.1）。
 *
 * 二次确认 token（spec §9）：GET 渲染时生成**一个** token，同时写进每个表单
 * （建 Zone 表单 + 每行的暂停/删除表单）与 HttpOnly Cookie（`cfhub-confirm`）。
 * POST 时管线比对"表单回传值"与"Cookie 里的期望值"——攻击者跨站伪造表单拿不到
 * Cookie，故双提交成立。**全页共用一个 token**是刻意的：每行一个 token 会与 Cookie
 * 里的那一个不一致，导致行操作永远被拒（Task 12 评审 Critical 1）。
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
import { setCookie } from 'hono/cookie'
import type { ModuleDeps } from '../types'
import type { Env, Variables } from '../../index'
import { query } from '../../db/client'
import { cfRequest } from '../../integrations/cf/client'
import { cfErrorFromResponse, isCfFailure } from '../../integrations/cf/errors'
import { runMutation, newConfirmToken, type MutationRequest, type MutationOutcome } from '../../services/mutation'
import { Budget } from '../../services/budget'
import { runSync } from '../../sync/runner'
import { acquireLock } from '../../sync/lock'
import { readConfirmCookie, CONFIRM_COOKIE_NAME } from '../../middleware/csrf'
import { escapeHtml } from '../../views/html'
import { renderZonePage } from '../../views/dashboard-view'
import { capabilityNote, joinNs, parseZones, scopeUpdateStatement } from './shared'
import { syncZones, ZONE_SYNC_TASK_ID } from './sync'

/**
 * 建 Zone 表单的二次确认 token 存放的 Cookie 名（HttpOnly，双提交的"期望值"侧）。
 *
 * 定义在 `middleware/csrf.ts`（各模块共用一份实现）。
 */

/**
 * 二次确认 Cookie 的有效期（秒）：10 分钟。
 *
 * 这里是**唯一**的定义处（原先 `services/mutation.ts` 导出的
 * `CONFIRM_TOKEN_TTL_SECONDS` 从未被引用，已删除）：token 是一次性、短窗口凭据，
 * Cookie 的 `maxAge` 就是它的生命周期。
 */
export const CONFIRM_COOKIE_MAX_AGE_SECONDS = 10 * 60

/** 路由要用的、超出 `ModuleDeps` 的窄依赖（由 `index.ts` 从已校验配置传入）。 */
export interface ZoneRouteOptions extends ModuleDeps {
  /** 账号 Token 的 AES 密钥（`getEncKey` 派生；密钥句柄不进本模块）。 */
  tokenEncKey: CryptoKey
  /** 每请求 CF subrequest 上限（来自 `Config.SUBREQUEST_BUDGET`）。 */
  subrequestBudget: number
}

/** `zones` 表的一行（页面装配用；导出供 `views/dashboard-view` 复用同一份映射）。 */
export interface ZoneRow {
  account_id: string
  zone_id: string
  name: string
  status: string
  assigned_ns: string | null
}

/** `accounts` 表的一行（页面装配用）。 */
export interface AccountRow {
  /** D1 行 id：表单 value、解密 AAD、能力记账都用它。 */
  id: string
  name: string
  /** `accounts.cf_account_id`：CF API 路径段用它（不是行 id）。 */
  cf_account_id: string
  scopes: string | null
  scopes_probed_at: string | null
}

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

async function loadAccounts(db: D1Database): Promise<AccountRow[]> {
  return query<AccountRow>(
    db,
    'SELECT id, name, cf_account_id, scopes, scopes_probed_at FROM accounts',
  )
}

/** 跨账号读全部 zone：页面唯一数据源（只读 D1）。 */
async function loadZones(db: D1Database): Promise<ZoneRow[]> {
  return query<ZoneRow>(db, 'SELECT account_id, zone_id, name, status, assigned_ns FROM zones')
}

/** 失败提示：只出固定串 + 权限名（不含响应体、不含 Token）。 */
function failureHtml(kind: string): string {
  if (kind === 'missing_scope') return '<div class="error">该账号 Token 缺 Zone:Write，已跳过</div>'
  if (kind === 'rate_limited') return '<div class="error">CF 限流，请稍后重试</div>'
  return '<div class="error">变更失败</div>'
}

/**
 * 构造 Zone 路由。
 *
 * 依赖经参数注入（不读 env）：账号 Token 的 AES 密钥（由 `TOKEN_PASSPHRASE` 派生）
 * 与预算由 `index.ts` 从已校验的 `Config` 传入，本模块拿不到别的配置。
 */
export function zoneRoutes(options: ZoneRouteOptions): Hono<{ Bindings: Env; Variables: Variables }> {
  const { db, tokenEncKey, subrequestBudget } = options
  const app = new Hono<{ Bindings: Env; Variables: Variables }>()

  // 密钥由 index.ts 派生后传入（CryptoKey 句柄，不是明文）；本模块不再导入。
  const keyPromise = Promise.resolve(tokenEncKey)

  /**
   * 组装 `MutationRequest`：`expectedConfirmToken` 是 Cookie 里的期望值，
   * `jti` 是**当前会话**的 `jti`（spec §7.6 的审计字段，由鉴权中间件提供）。
   */
  function mutationReq(
    c: { get(key: 'session'): { jti: string } | undefined },
    confirmToken: string | undefined,
    expectedConfirmToken: string | undefined,
    account: string | null,
  ): MutationRequest {
    return {
      db,
      confirmToken,
      expectedConfirmToken,
      jti: c.get('session')?.jti ?? null,
      account,
    }
  }

  /** 建 Zone 的模块侧执行体：调 CF → 变更语句 + 审计事件（事务由管线开）。 */
  async function applyCreate(
    ctx: { db: D1Database },
    req: MutationRequest,
    account: AccountRef,
    name: string,
  ): Promise<MutationOutcome> {
    const key = await keyPromise
    const res = await cfRequest(ctx.db, key, account, '/zones', {
      method: 'POST',
      body: JSON.stringify({ name, jump_start: false }),
    })
    const cfSummary = `cf:status=${res.status}`

    if (isCfFailure(res)) {
      const err = await cfErrorFromResponse(res)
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
    const created = parseZones(await res.text())[0]
    const zoneId = created?.id ?? ''
    const assignedNs = joinNs(created?.name_servers)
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
                                expires_at, custom_domain_count, synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
  ): (ctx: { db: D1Database }, req: MutationRequest) => Promise<MutationOutcome> {
    return async (ctx, _req) => {
      const key = await keyPromise
      const path = `/zones/${encodeURIComponent(zoneId)}`
      const res =
        action === 'zone.pause'
          ? await cfRequest(ctx.db, key, account, path, {
              method: 'PATCH',
              body: JSON.stringify({ paused: true }),
            })
          : await cfRequest(ctx.db, key, account, path, { method: 'DELETE' })
      const cfSummary = `cf:status=${res.status}`

      if (isCfFailure(res)) {
        const err = await cfErrorFromResponse(res)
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

      // 成功即清除该账号的 missing 标记（spec §8），与变更同事务。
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
                .prepare('UPDATE zones SET status = ? WHERE account_id = ? AND zone_id = ?')
                .bind('paused', account.rowId, zoneId),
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
   * 渲染 Zone 页并下发新的二次确认 Cookie。
   *
   * GET 与写操作的 POST 共用：写完后**原地重渲染列表**（顶部显示管线产出的结果片段），
   * 而不是跳到一个只有一行字的结果页——用户建完还能继续建，列表也立刻反映变更。
   */
  async function renderPage(
    c: Context<{ Bindings: Env; Variables: Variables }>,
    noticeHtml?: string,
  ): Promise<Response> {
    const [accounts, zones] = await Promise.all([loadAccounts(db), loadZones(db)])
    // 全页共用一个二次确认 token：表单回传值与 Cookie 里的期望值一致（双提交）。
    // 每行一个 token 会与 Cookie 不一致 → 行操作永远被拒（评审 Critical 1）。
    const confirmToken = newConfirmToken()
    // 期望值侧写进 HttpOnly Cookie：跨站伪造的表单带不出这个值。
    setCookie(c, CONFIRM_COOKIE_NAME, confirmToken, {
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      path: '/zones',
      maxAge: CONFIRM_COOKIE_MAX_AGE_SECONDS,
    })
    // 行映射与 `/dashboard` 共用一份（`renderZonePage`），避免两处走偏。
    return c.html(renderZonePage(accounts, zones, confirmToken, noticeHtml))
  }

  app.get('/', (c) => renderPage(c))

  app.post('/', async (c) => {
    const form = await c.req.formData().catch(() => null)
    const name = form?.get('name')
    const account = form?.get('account')
    const confirmToken = form?.get('confirm_token')
    const accountId = typeof account === 'string' && account !== '' ? account : null
    // 表单里的 account 是 D1 行 id；CF 路径要的是该行的 cf_account_id（本地查，不打 CF）。
    const accountCfId = await cfAccountIdOfRow(accountId)
    // 期望值只有 Cookie 里有：表单回传值必须与它一致（双提交）。
    const expected = readConfirmCookie(c)
    const zoneName = typeof name === 'string' ? name : ''

    const result = await runMutation(
      mutationReq(
        c,
        typeof confirmToken === 'string' ? confirmToken : undefined,
        expected,
        accountId,
      ),
      (ctx, req) =>
        accountId === null
          ? Promise.resolve({
              statements: [],
              audit: { action: 'zone.create', target: null, result: 'failed' as const },
              html: '<div class="error">账号无效</div>',
            })
          : applyCreate(ctx, req, { rowId: accountId, accountId: accountCfId }, zoneName),
    )
    return renderPage(c, result.html)
  })

  app.post('/:id/pause', async (c) => {
    const zoneId = c.req.param('id')!
    const form = await c.req.formData().catch(() => null)
    const confirmToken = form?.get('confirm_token')
    const account = await accountOfZone(zoneId)
    const result = await runMutation(
      // 期望值同样取自 HttpOnly Cookie（双提交）：跨站伪造的表单带不出它。
      mutationReq(
        c,
        typeof confirmToken === 'string' ? confirmToken : undefined,
        readConfirmCookie(c),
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

  app.post('/:id/delete', async (c) => {
    const zoneId = c.req.param('id')!
    const form = await c.req.formData().catch(() => null)
    const confirmToken = form?.get('confirm_token')
    const account = await accountOfZone(zoneId)
    const result = await runMutation(
      mutationReq(
        c,
        typeof confirmToken === 'string' ? confirmToken : undefined,
        readConfirmCookie(c),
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

  app.post('/sync', async (c) => {
    // 手动同步（spec §10.1）：**立即**返回"已排队"，同步本身走 `ctx.waitUntil()`。
    //
    // 抢锁与跑任务刻意分成两步：
    // 1. 这里同步调一次 `acquireLock`——单条 D1 语句，无 CF 调用、不花 subrequest
    //    预算，故不会拖慢响应；抢不到（全局锁被占）即回"同步进行中"，绝不排队；
    // 2. 抢到了就把**已持有的锁**交给 `waitUntil(runSync(..., { lockOwned: true }))`
    //    并立即返回。`lockOwned` 让 runner 不再重复抢锁（全局锁是单行主键，第二次
    //    必撞主键 → 会把已到手的工作伪装成 busy），释放仍由 runner 的 finally 负责。
    //
    // 这样同时满足三条：立即返回、busy 可见、无"先探测后干活"的 TOCTOU。
    const work = await syncZones.work()
    const taskId = ZONE_SYNC_TASK_ID
    const runId = crypto.randomUUID()
    const acquired = await acquireLock(db, taskId)
    if (!acquired) {
      return c.html('<div class="notice">同步进行中</div>')
    }
    c.executionCtx.waitUntil(
      runSync(db, c.executionCtx, {
        taskId,
        runId,
        budget: new Budget(subrequestBudget),
        work,
        lockOwned: true,
      }),
    )
    return renderPage(c, '<div class="notice">已排队</div>')
  })


  /**
   * 读 zone 所属账号（本地 D1，不打 CF）。
   *
   * `zones.account_id` 存的是 D1 行 id，故 `rowId` 直接用它；`accountId` 要的是
   * 该账号的 `cf_account_id`（CF 路径段），这里连一次 `accounts` 取出来。
   */
  async function accountOfZone(zoneId: string): Promise<AccountRef | null> {
    const rows = await query<{ account_id: string }>(
      db,
      'SELECT account_id FROM zones WHERE zone_id = ?',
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
