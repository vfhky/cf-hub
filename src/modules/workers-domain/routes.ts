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
 * 二次确认 token（spec §9）：GET 渲染时生成**一个** token，同时写进每个表单（建
 * 自定义域表单 + 每行的删除表单）与 HttpOnly Cookie（`cfhub-confirm`）。POST 时管线
 * 比对"表单回传值"与"Cookie 里的期望值"——攻击者跨站伪造表单拿不到 Cookie，故双提交
 * 成立。**全页共用一个 token**是刻意的：每行一个 token 会与 Cookie 里的那一个不一致，
 * 导致行操作永远被拒。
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
import { renderWorkerDomainPage } from '../../views/dashboard-view'
import { CONFIRM_COOKIE_MAX_AGE_SECONDS } from '../zone/routes'
import { capabilityNote, parseWorkerDomains, scopeUpdateStatement, zoneBelongsToAccount } from './shared'
import { syncWorkerDomains, WORKER_DOMAIN_SYNC_TASK_ID } from './sync'

/**
 * 建自定义域表单的二次确认 token 存放的 Cookie 名（HttpOnly，双提交的"期望值"侧）。
 *
 * 定义在 `middleware/csrf.ts`（各模块共用一份实现）。
 */

/** 路由要用的、超出 `ModuleDeps` 的窄依赖（由 `index.ts` 从已校验配置传入）。 */
export interface WorkerDomainRouteOptions extends ModuleDeps {
  /** 账号 Token 的 AES 密钥（`getEncKey` 派生；密钥句柄不进本模块）。 */
  tokenEncKey: CryptoKey
  /** 每请求 CF subrequest 上限（来自 `Config.SUBREQUEST_BUDGET`）。 */
  subrequestBudget: number
}

/** `worker_domains` 表的一行（页面装配用；导出供 `views/dashboard-view` 复用）。 */
export interface WorkerDomainRow {
  account_id: string
  domain: string
  worker_name: string
  zone: string | null
  status: string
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

async function loadAccounts(db: D1Database): Promise<AccountRow[]> {
  return query<AccountRow>(
    db,
    'SELECT id, name, cf_account_id, scopes, scopes_probed_at FROM accounts',
  )
}

/** 跨账号读全部自定义域：页面唯一数据源（只读 D1）。 */
async function loadWorkerDomains(db: D1Database): Promise<WorkerDomainRow[]> {
  return query<WorkerDomainRow>(
    db,
    'SELECT account_id, domain, worker_name, zone, status FROM worker_domains',
  )
}

/** 失败提示：只出固定串 + 权限名（不含响应体、不含 Token）。 */
function failureHtml(kind: string): string {
  if (kind === 'missing_scope') {
    return '<div class="error">该账号 Token 缺 Workers Scripts:Write，已跳过</div>'
  }
  if (kind === 'rate_limited') return '<div class="error">CF 限流，请稍后重试</div>'
  return '<div class="error">变更失败</div>'
}

/**
 * 构造 Workers 自定义域路由。
 *
 * 依赖经参数注入（不读 env）：账号 Token 的 AES 密钥（由 `TOKEN_PASSPHRASE` 派生）
 * 与预算由 `index.ts` 从已校验的 `Config` 传入，本模块拿不到别的配置。
 */
export function workerDomainRoutes(
  options: WorkerDomainRouteOptions,
): Hono<{ Bindings: Env; Variables: Variables }> {
  const { db, tokenEncKey, subrequestBudget } = options
  const app = new Hono<{ Bindings: Env; Variables: Variables }>()

  // 密钥由 index.ts 派生后传入（CryptoKey 句柄，不是明文）；本模块不再导入。
  const keyPromise = Promise.resolve(tokenEncKey)

  /**
   * 组装 `MutationRequest`：`jti` 是**当前会话**的 `jti`（spec §7.6 的审计字段）。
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

  /** 增自定义域的模块侧执行体：C2 已校验 → 调 CF → 变更语句 + 审计事件（事务由管线开）。 */
  async function applyCreate(
    ctx: { db: D1Database },
    _req: MutationRequest,
    account: AccountRef,
    domain: string,
    workerName: string,
    zone: string,
  ): Promise<MutationOutcome> {
    const key = await keyPromise
    const res = await cfRequest(ctx.db, key, account, `/accounts/${account.accountId}/workers/domains`, {
      method: 'PUT',
      body: JSON.stringify({ name: domain, zone_name: zone, environment: 'production' }),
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
    const created = parseWorkerDomains(await res.text())[0]
    return {
      statements: [
        ctx.db
          .prepare(
            `INSERT INTO worker_domains (account_id, domain, worker_name, zone, status, synced_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(account_id, domain) DO UPDATE SET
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
            created?.status ?? 'active',
            new Date().toISOString(),
          ),
        scopeStmt,
      ],
      audit: { action: 'worker_domain.create', target: domain, result: 'ok' },
      cfSummary,
      html: `<div class="notice">已创建 ${escapeHtml(domain)}（Worker: ${escapeHtml(workerName)}）</div>`,
    }
  }

  /** 删除的执行体。 */
  function applyDelete(
    domain: string,
    account: AccountRef,
  ): (ctx: { db: D1Database }, req: MutationRequest) => Promise<MutationOutcome> {
    return async (ctx, _req) => {
      const key = await keyPromise
      const res = await cfRequest(
        ctx.db,
        key,
        account,
        `/accounts/${account.accountId}/workers/domains/${encodeURIComponent(domain)}`,
        { method: 'DELETE' },
      )
      const cfSummary = `cf:status=${res.status}`

      if (isCfFailure(res)) {
        const err = await cfErrorFromResponse(res)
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
        audit: { action: 'worker_domain.delete', target: domain, result: 'ok' },
        cfSummary,
        html: `<div class="notice">已删除 ${escapeHtml(domain)}</div>`,
      }
    }
  }

  /**
   * 渲染自定义域页并下发新的二次确认 Cookie。
   *
   * GET 与写操作的 POST 共用：写完后**原地重渲染列表**（顶部显示管线产出的结果片段），
   * 而不是跳到一个只有一行字的结果页。
   */
  async function renderPage(
    c: Context<{ Bindings: Env; Variables: Variables }>,
    noticeHtml?: string,
  ): Promise<Response> {
    const [accounts, domains] = await Promise.all([loadAccounts(db), loadWorkerDomains(db)])
    // 全页共用一个二次确认 token：表单回传值与 Cookie 里的期望值一致（双提交）。
    const confirmToken = newConfirmToken()
    // 期望值侧写进 HttpOnly Cookie：跨站伪造的表单带不出这个值。
    setCookie(c, CONFIRM_COOKIE_NAME, confirmToken, {
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      path: '/worker-domains',
      maxAge: CONFIRM_COOKIE_MAX_AGE_SECONDS,
    })
    // 行映射与 `/dashboard` 共用一份（`renderWorkerDomainPage`），避免两处走偏。
    return c.html(renderWorkerDomainPage(accounts, domains, confirmToken, noticeHtml))
  }

  app.get('/', (c) => renderPage(c))

  app.post('/', async (c) => {
    const form = await c.req.formData().catch(() => null)
    const domain = form?.get('domain')
    const workerName = form?.get('worker_name')
    const zone = form?.get('zone')
    const account = form?.get('account')
    const confirmToken = form?.get('confirm_token')
    const accountId = typeof account === 'string' && account !== '' ? account : null
    // 表单里的 account 是 D1 行 id；CF 路径要的是该行的 cf_account_id（本地查，不打 CF）。
    const accountCfId = await cfAccountIdOfRow(accountId)
    const expected = readConfirmCookie(c)
    const domainName = typeof domain === 'string' ? domain : ''
    const worker = typeof workerName === 'string' ? workerName : ''
    const zoneName = typeof zone === 'string' ? zone : ''

    const result = await runMutation(
      mutationReq(
        c,
        typeof confirmToken === 'string' ? confirmToken : undefined,
        expected,
        accountId,
      ),
      async (ctx, req) => {
        if (accountId === null) {
          return {
            statements: [],
            audit: { action: 'worker_domain.create', target: null, result: 'failed' as const },
            html: '<div class="error">账号无效</div>',
          }
        }
        // C2 同账号绑定：zone 必须属于该账号，跨账号绑定平台不允许。
        // 校验先于任何 CF 调用（不产生外部副作用）。
        if (!(await zoneBelongsToAccount(ctx.db, accountId, zoneName))) {
          return {
            statements: [],
            audit: { action: 'worker_domain.create', target: domainName, result: 'failed' as const },
            html: '<div class="error">Zone 与 Worker 必须同账号</div>',
          }
        }
        return applyCreate(ctx, req, { rowId: accountId, accountId: accountCfId }, domainName, worker, zoneName)
      },
    )
    return renderPage(c, result.html)
  })

  app.post('/:id/delete', async (c) => {
    const domain = c.req.param('id')!
    const form = await c.req.formData().catch(() => null)
    const confirmToken = form?.get('confirm_token')
    const account = await accountOfDomain(domain)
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
              audit: { action: 'worker_domain.delete' as const, target: domain, result: 'failed' as const },
              html: '<div class="error">自定义域不存在</div>',
            })
          : applyDelete(domain, account)(ctx, req),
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
    const work = await syncWorkerDomains.work()
    const taskId = WORKER_DOMAIN_SYNC_TASK_ID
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
   * 读自定义域所属账号（本地 D1，不打 CF）。
   *
   * `worker_domains.account_id` 存的是 D1 行 id，故 `rowId` 直接用它；`accountId`
   * 要的是该账号的 `cf_account_id`（CF 路径段），这里连一次 `accounts` 取出来。
   */
  async function accountOfDomain(domain: string): Promise<AccountRef | null> {
    const rows = await query<{ account_id: string }>(
      db,
      'SELECT account_id FROM worker_domains WHERE domain = ?',
      domain,
    )
    const row = rows[0]
    if (row === undefined) return null
    return { rowId: row.account_id, accountId: await cfAccountIdOfRow(row.account_id) }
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
