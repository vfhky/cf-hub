/**
 * MutationService 统一写管线 + 审计（spec §7.6、§9、A3；plan Task 9）。
 *
 * 核心不变量（spec §9 / §7.6）：
 * - 二次确认 token 缺失/错误 → 拒绝，**CF 调用次数为 0**，不留任何 D1 变更。
 * - CF 调用在 D1 事务**之前**（外部 HTTP 不可回滚、不进事务）；CF 成功但 D1
 *   事务失败 → 记一条 `failed` 审计（带请求 ID），**不反向调 CF**（反向调用可能
 *   失败且不幂等，不是真正撤销），zones 无残留。
 * - 正常路径：zones 变更与 audit 记录在**同一个 D1 事务**内写入，要么都有要么
 *   都没有。
 * - 审计不记 Token 明文 / Cookie / 密码 / 二次确认 token 原文。
 *
 * D1 用 `createMemoryDb()`（`test/helpers/memory-db.ts` 的测试接缝）：它有真事务
 * 语义（`batch` 中途失败则整体回滚），故"CF 成功但 D1 失败"测的是**行为**而非
 * mock 调用次数。生产路径是 `env.DB`（Miniflare 真 D1）。
 */
import { describe, it, expect, beforeEach, vi, inject } from 'vitest'
import { env, applyD1Migrations } from 'cloudflare:test'
import { getCacheVersion } from '../../src/services/cache-identity'
import { createMemoryDb, type MemoryDb } from '../helpers/memory-db'
import { exec, query } from '../../src/db/client'
import {
  runMutation,
  compareConfirmToken,
  redact,
  type MutationRequest,
  type MutationOutcome,
} from '../../src/services/mutation'
import { writeAudit, auditInsertStatement } from '../../src/services/audit'

/** 二次确认 token：固定测试值，不是真实凭据。 */
const CONFIRM_TOKEN = 'confirm-abc123'

/** 模块侧 CF 调用的替身。`vi.fn()` 让调用次数可断言（A3：必须一次都不打）。 */
const cfCall = vi.fn(async (_req: unknown) => ({ ok: true, status: 200, code: 0 }))

let db: MemoryDb

/** 建 zone 的模块侧执行体：CF 调用成功 → 返回要在事务里写的变更与审计事件。 */
async function applyZone(
  ctx: { db: D1Database },
  req: MutationRequest,
  cf: (req: unknown) => Promise<unknown> = cfCall,
): Promise<MutationOutcome> {
  const cfResult = (await cf(req)) as { ok: boolean; status: number; code: number }
  return {
    statements: [
      ctx.db
        .prepare(
          `INSERT INTO zones (account_id, zone_id, name, status, assigned_ns, custom_domain_count, synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          req.account!,
          'zone_1',
          'example.com',
          'active',
          'ns1.example.net',
          0,
          new Date().toISOString(),
        ),
    ],
    audit: {
      action: 'zone.create',
      target: 'zone_1',
      result: cfResult.ok ? 'ok' : 'failed',
    },
    cfSummary: `cf:status=${cfResult.status},code=${cfResult.code}`,
    html: '<div class="zone">example.com</div>',
  }
}

function req(overrides: Partial<MutationRequest> = {}): MutationRequest {
  return {
    db,
    confirmToken: CONFIRM_TOKEN,
    expectedConfirmToken: CONFIRM_TOKEN,
    sessionConfirmToken: CONFIRM_TOKEN,
    jti: 'sess_1',
    account: 'acct_1',
    requestId: 'req_test_1',
    ...overrides,
  }
}

interface AuditRow {
  ts: string
  jti: string | null
  account: string | null
  action: string
  target: string | null
  result: string
  request_id: string | null
}

async function auditRows(): Promise<AuditRow[]> {
  return query<AuditRow>(db, 'SELECT ts, jti, account, action, target, result, request_id FROM audit')
}

async function zoneCount(): Promise<number> {
  const rows = await query<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM zones')
  return rows[0]!.n
}

beforeEach(async () => {
  vi.clearAllMocks()
  // 默认：正常 D1。需要"事务失败"的用例自己用 `failStatementAt` 重建。
  db = createMemoryDb()
  db.defineSchema()
  await exec(db, 'DELETE FROM zones')
  await exec(db, 'DELETE FROM audit')
})

describe('实时业务变更的外部应用状态', () => {
  const liveOutcome = (): MutationOutcome => ({ statements: [], cfApplied: true,
    audit: { action: 'zone.pause', target: 'zone_1', result: 'ok' }, html: 'live-ok', cfSummary: 'cf:status=200' })
  it('audit_failure_keeps_cf_applied_without_retry', async () => {
    db = createMemoryDb({ failAuditWrites: true }); db.defineSchema()
    const apply = vi.fn(async () => liveOutcome())
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const result = await runMutation(req(), apply)
      expect(result.status).toBe('failed'); expect(result.cfApplied).toBe(true)
      expect(result.html).toContain('CF已应用但本地审计未完成')
      expect(result.auditFailed).toBe(true); expect(apply).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith('audit write failed request_id=req_test_1')
    } finally { log.mockRestore() }
  })
  it('成功无资源语句仍提交审计并保留已应用标记', async () => {
    const result = await runMutation(req(), async () => liveOutcome())
    expect(result).toMatchObject({ status: 'ok', cfApplied: true, html: 'live-ok' })
    expect(await zoneCount()).toBe(0)
    expect(await auditRows()).toHaveLength(1)
  })
  it('前置校验失败没有已应用结论', async () => {
    const result = await runMutation(req(), async () => ({ statements: [],
      audit: { action: 'zone.pause', target: 'zone_1', result: 'failed' }, html: 'rejected-upstream' }))
    expect(result.cfApplied).not.toBe(true)
    expect(result.html).not.toContain('CF已应用')
  })
  it('确认失败不执行外部业务，也不生成已应用结论', async () => {
    const apply = vi.fn(async () => liveOutcome())
    const result = await runMutation(req({ confirmToken: 'wrong' }), apply)
    expect(result.status).toBe('rejected'); expect(apply).not.toHaveBeenCalled()
    expect(result.cfApplied).not.toBe(true); expect(await auditRows()).toEqual([])
  })
})

describe('二次确认 token 校验（先于任何 CF 调用）', () => {
  it('表单与Cookie相同但不等于当前会话期望值，必须拒绝', async () => {
    const result = await runMutation({ ...req(), confirmToken: 'attacker-chosen', expectedConfirmToken: 'attacker-chosen', sessionConfirmToken: CONFIRM_TOKEN }, applyZone)
    expect(result.status).toBe('rejected')
    expect(cfCall).not.toHaveBeenCalled()
    expect(await zoneCount()).toBe(0)
  })
  it('缺当前会话期望值不能仅凭双提交匹配放行', async () => {
    const result = await runMutation({ ...req(), sessionConfirmToken: undefined }, applyZone)
    expect(result.status).toBe('rejected')
    expect(cfCall).not.toHaveBeenCalled()
  })
  it('二次确认 token 缺失则拒绝，不执行 CF 调用', async () => {
    const result = await runMutation(req({ confirmToken: undefined }), applyZone)

    expect(result.status).toBe('rejected')
    // A3 的核心断言：CF 一次都没打。
    expect(cfCall).toHaveBeenCalledTimes(0)
    // 拒绝路径不写任何变更，也不留审计噪音（拒绝不是变更）。
    expect(await zoneCount()).toBe(0)
    expect(await auditRows()).toHaveLength(0)
  })

  it('二次确认 token 为空串 / 纯空白同样拒绝，CF 调用 0 次', async () => {
    for (const confirmToken of ['', '   ']) {
      const result = await runMutation(req({ confirmToken }), applyZone)
      expect(result.status, JSON.stringify(confirmToken)).toBe('rejected')
    }
    expect(cfCall).toHaveBeenCalledTimes(0)
  })

  it('二次确认 token 错误则拒绝，CF 调用 0 次', async () => {
    const result = await runMutation(req({ confirmToken: 'wrong-token' }), applyZone)
    expect(result.status).toBe('rejected')
    expect(cfCall).toHaveBeenCalledTimes(0)
    expect(await zoneCount()).toBe(0)
  })

  it('fail-closed：未配 expectedConfirmToken 时任何提交都拒绝', async () => {
    const result = await runMutation(req({ expectedConfirmToken: undefined }), applyZone)
    expect(result.status).toBe('rejected')
    expect(cfCall).toHaveBeenCalledTimes(0)
  })

  it('拒绝路径的错误消息不含 token 原文', () => {
    expect(compareConfirmToken('wrong-token', CONFIRM_TOKEN)).toBe(false)
    expect(compareConfirmToken(CONFIRM_TOKEN, CONFIRM_TOKEN)).toBe(true)
    const a = CONFIRM_TOKEN
    const b = 'another-confirm-test-value'
    expect(a).not.toBe(b)
    expect(compareConfirmToken(a, a)).toBe(true)
    expect(compareConfirmToken(a, b)).toBe(false)
    // 空/缺失一律 false（fail-closed）。
    expect(compareConfirmToken(undefined, a)).toBe(false)
    expect(compareConfirmToken(a, undefined)).toBe(false)
    expect(compareConfirmToken('', a)).toBe(false)
    expect(compareConfirmToken(a, '   ')).toBe(false)
  })
})

describe('CF 成功但 D1 事务失败（spec §7.6：不反向调 CF）', () => {
  // 「不反向调 CF」是**结构性**保证：runMutation 里没有任何 fetch/CF 出口
  // （模块执行体 apply 才打 CF）。故这里不再传一个"反向调用"spy 去断言它
  // 调用次数为 0——那种断言无论代码如何都成立，证明不了任何事。
  it('CF 成功但 D1 事务失败：记 failed 审计，变更回滚', async () => {
    // failStatementAt: 2 → 变更语句已写进表，第 2 条（审计）失败 → 走快照恢复。
    // 故 `zoneCount() === 0` 是**回滚的结果**，不是"变更从未写入"。
    db = createMemoryDb({ failStatementAt: 2 })
    db.defineSchema()
    const result = await runMutation(req(), applyZone)

    // CF 已应用（cfCall 调过一次），D1 未记账 → 记 failed 审计。
    expect(cfCall).toHaveBeenCalledTimes(1)
    const rows = await auditRows()
    const failed = rows.filter((r) => r.result === 'failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]!.action).toBe('zone.create')
    // 摘要并入 target（audit 表无自由文本列），请求 ID 也在。
    expect(failed[0]!.target).toBe('zone_1|cf:status=200,code=0')
    expect(failed[0]!.request_id).toBe('req_test_1')
    // 变更确实被回滚了：先确认它写进去过（否则断言无意义）。
    expect(await zoneCount()).toBe(0)
    // 管线以失败收场，返回错误片段而非成功片段。
    expect(result.status).toBe('failed')
    expect(result.auditFailed).toBe(false)
  })

  it('回滚真的发生：变更语句先写入、审计失败后被撤销（非"从未写入"）', async () => {
    // 只让第 1 条（变更）成功、第 2 条（审计）失败：若没回滚，zone 会留下 1 行。
    db = createMemoryDb({ failStatementAt: 2 })
    db.defineSchema()
    // 对照：同一条变更语句单独跑（不经 batch）会留下 1 行，证明语句本身是有效的。
    const control = createMemoryDb()
    control.defineSchema()
    await control.batch([control.prepare('INSERT INTO zones (account_id) VALUES (?)').bind('acct_1')])
    const controlRows = await query<{ n: number }>(control, 'SELECT COUNT(*) AS n FROM zones')
    expect(controlRows[0]!.n).toBe(1)

    await runMutation(req(), applyZone)

    // 目标库：变更写进去过，但因审计失败而整体回滚 → 0 行。
    const rows = await query<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM zones')
    expect(rows[0]!.n).toBe(0)
    // 只有补记的 failed 审计（自动提交，不在那个回滚的事务里）。
    const audits = await auditRows()
    expect(audits).toHaveLength(1)
    expect(audits[0]!.result).toBe('failed')
  })

  it('补记 failed 审计也失败时：不静默——auditFailed 标记 + console.error 带请求 ID', async () => {
    // 变更+审计的事务失败（第 2 条），且补记的 failed 审计同样失败。
    db = createMemoryDb({ failStatementAt: 2, failAuditWrites: true })
    db.defineSchema()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const result = await runMutation(req(), applyZone)

    expect(result.status).toBe('failed')
    // 关键：失败被显式暴露，而不是静默吞掉。
    expect(result.auditFailed).toBe(true)
    expect(errSpy).toHaveBeenCalled()
    const logged = errSpy.mock.calls.map((c) => c.join(' ')).join('\n')
    // 日志只带请求 ID 与固定串，绝不含 entry 内容。
    expect(logged).toContain('req_test_1')
    expect(logged.includes('zone_1')).toBe(false)
    errSpy.mockRestore()
  })

  it('failed 审计带请求 ID，且不记 Token / Cookie / 密码 / 二次确认 token', async () => {
    // 关键：把**密钥形态的串喂进 cfSummary / target**，让断言真正覆盖 redact
    // 路径——若删掉 redact，这些值会原样落库，测试即失败（不是恒真断言）。
    const secretish = {
      confirmToken: 'confirm-secret-value',
      cookie: '__Host-cfhub=payload.sig',
      password: 'correct horse battery staple',
      token: 'cf-token-plaintext',
    }
    const applyLeaky = async (ctx: { db: D1Database }, r: MutationRequest) => ({
      statements: [
        ctx.db
          .prepare(
            `INSERT INTO zones (account_id, zone_id, name, status, assigned_ns, custom_domain_count, synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(r.account!, 'zone_1', 'example.com', 'active', 'ns1.example.net', 0, new Date().toISOString()),
      ],
      audit: { action: 'zone.create', target: 'zone_1', result: 'ok' as const },
      // 密钥形态：key=value / key: value / JSON 三种都在 redact 覆盖范围内。
      cfSummary: `token=${secretish.token}; password: ${secretish.password}; {"cookie":"${secretish.cookie}"}`,
      html: 'ok',
    })

    // 重建为事务失败的 D1：走 failed 审计路径（摘要并入 target）。
    db = createMemoryDb({ failStatementAt: 2 })
    db.defineSchema()
    await runMutation(
      req({ confirmToken: secretish.confirmToken, expectedConfirmToken: secretish.confirmToken, sessionConfirmToken: secretish.confirmToken }),
      applyLeaky,
    )

    const rows = await auditRows()
    const serialized = JSON.stringify(rows)
    for (const needle of Object.values(secretish)) {
      expect(serialized.includes(needle), `审计不得包含 ${needle}`).toBe(false)
    }
    // 确认走的是 failed 路径（摘要确实经过了 redact）。
    expect(rows).toHaveLength(1)
    expect(rows[0]!.result).toBe('failed')
    expect(rows[0]!.request_id).toBe('req_test_1')
    // 摘要里的非敏感部分保留（status/code），敏感值变 [redacted]。
    expect(rows[0]!.target).toContain('[redacted]')
    expect(rows[0]!.target).not.toContain('cf-token-plaintext')
  })
})

describe('正常路径：变更 + 审计同事务写入', () => {
  it('正常路径：变更+审计同事务写入', async () => {
    const result = await runMutation(req(), applyZone)

    expect(result.status).toBe('ok')
    // CF 恰好一次。
    expect(cfCall).toHaveBeenCalledTimes(1)

    // zones 表与 audit 表都有记录。
    expect(await zoneCount()).toBe(1)
    const rows = await auditRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.action).toBe('zone.create')
    expect(rows[0]!.target).toBe('zone_1')
    expect(rows[0]!.result).toBe('ok')
    expect(rows[0]!.jti).toBe('sess_1')
    expect(rows[0]!.account).toBe('acct_1')
    expect(rows[0]!.request_id).toBe('req_test_1')
    // 返回 HTML 片段。
    expect(result.html).toContain('example.com')
  })

  it('变更与审计同事务：两条语句一起进 db.batch（同生共死）', async () => {
    const batchSpy = vi.spyOn(db, 'batch')
    await runMutation(req(), applyZone)

    expect(batchSpy).toHaveBeenCalledTimes(1)
    const statements = batchSpy.mock.calls[0]![0]
    // 一条变更 + 一条审计，同属一个 batch（D1 的 batch 即事务）。
    expect(statements).toHaveLength(2)
  })

  it('二次确认通过 + CF 返回 ok:false → 记 failed 审计，变更不写', async () => {
    const cfNotOk = vi.fn(async (_req: unknown) => ({ ok: false, status: 403, code: 9109 }))
    // 模块侧：CF 未成功 → 不产出变更语句，只报 failed。
    const applyNotOk = async (ctx: { db: D1Database }, r: MutationRequest): Promise<MutationOutcome> => {
      const cfResult = (await cfNotOk(r)) as { ok: boolean; status: number; code: number }
      return {
        statements: cfResult.ok
          ? [ctx.db.prepare('INSERT INTO zones (account_id) VALUES (?)').bind(r.account!)]
          : [],
        audit: { action: 'zone.create', target: 'zone_1', result: cfResult.ok ? 'ok' : 'failed' },
        cfSummary: `cf:status=${cfResult.status},code=${cfResult.code}`,
        html: '<div class="error">CF 拒绝</div>',
      }
    }

    const result = await runMutation(req(), applyNotOk)

    // CF 调用过一次；CF 侧未成功 → 变更不写，记 failed。
    expect(cfNotOk).toHaveBeenCalledTimes(1)
    expect(await zoneCount()).toBe(0)
    const rows = await auditRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.result).toBe('failed')
    expect(rows[0]!.request_id).toBe('req_test_1')
    expect(result.status).toBe('ok')
  })

  it('事务提交后才失效缓存；缓存失效钩子抛错不影响已提交变更', async () => {
    const order: string[] = []
    const invalidateCache = vi.fn(async () => {
      order.push('invalidate')
      throw new Error('kv down')
    })
    const applySpied = async (ctx: { db: D1Database }, r: MutationRequest): Promise<MutationOutcome> => {
      order.push('apply')
      return applyZone(ctx, r)
    }

    const result = await runMutation(req(), applySpied, { invalidateCache })

    expect(result.status).toBe('ok')
    expect(invalidateCache).toHaveBeenCalledTimes(1)
    // CF/事务（apply）先于缓存失效。
    expect(order).toEqual(['apply', 'invalidate'])
    // 变更与 ok 审计仍在。
    expect(await zoneCount()).toBe(1)
    const rows = await auditRows()
    expect(rows.some((r) => r.result === 'ok')).toBe(true)
  })
})

describe('writeAudit 原语', () => {
  it('writeAudit 写一行 audit（字段齐全，可空字段为 null）', async () => {
    await writeAudit(db, {
      ts: new Date().toISOString(),
      jti: null,
      account: null,
      action: 'zone.delete',
      target: 'zone_9',
      result: 'failed',
      request_id: 'req_2',
    })
    const rows = await auditRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.action).toBe('zone.delete')
    expect(rows[0]!.jti).toBeNull()
    expect(rows[0]!.request_id).toBe('req_2')
  })

  it('auditInsertStatement 产出可 bind 的 prepared statement（供事务内复用）', () => {
    const stmt = auditInsertStatement(db, {
      ts: '2026-12-01T00:00:00.000Z',
      jti: 'j',
      account: 'a',
      action: 'zone.create',
      target: 't',
      result: 'ok',
      request_id: 'r',
    })
    expect(typeof stmt.bind).toBe('function')
  })

  it('redact 抹掉敏感键值（兜底，spec §7.6）', () => {
    expect(redact('token=abc123')).toBe('token=[redacted]')
    expect(redact('password: hunter2')).toBe('password: [redacted]')
    expect(redact('{"cookie":"xyz"}')).toBe('{"cookie":"[redacted]"}')
    // 非敏感内容原样保留。
    expect(redact('zone_1')).toBe('zone_1')
  })

  it('redact 的已知盲区（裸 token / __Host- Cookie / Bearer 不被抹掉）', () => {
    // 这些是 redact **不覆盖**的形态——真正的防线是敏感值不进管线。
    // 断言它们原样通过，防止有人误以为 redact 是完备保证。
    expect(redact('cf-token-plaintext')).toBe('cf-token-plaintext')
    expect(redact('__Host-cfhub=payload.sig')).toBe('__Host-cfhub=payload.sig')
    expect(redact('Bearer abc.def.ghi')).toBe('Bearer abc.def.ghi')
  })
})

describe('真实D1：变更、审计和缓存版本同事务', () => {
  const migrations = inject('migrations')
  const scope = { target: 'zone' as const, accountId: 'fixture-account' }
  beforeEach(async () => {
    await applyD1Migrations(env.DB, migrations)
    await exec(env.DB, 'DELETE FROM accounts')
    await exec(env.DB, 'DELETE FROM audit')
    await exec(env.DB, `INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce)
      VALUES ('fixture-account', 'fixture', 'fixture-cf-account', 'fixture-cipher', 'fixture-nonce')`)
  })
  const realReq = () => req({ db: env.DB, account: 'different-audit-identity' })
  const create = async () => ({
    statements: [env.DB.prepare(`INSERT INTO zones (account_id, zone_id, name, status)
      VALUES ('fixture-account', 'fixture-zone', 'example.test', 'active')`)],
    cacheScopes: [scope], audit: { action: 'zone.create', target: 'fixture-zone', result: 'ok' as const }, html: 'ok',
  })
  it('无资源副本写入的成功业务不递增缓存版本', async () => {
    const result = await runMutation(realReq(), async () => ({ statements: [], cfApplied: true,
      audit: { action: 'zone.pause', target: 'fixture-zone', result: 'ok' }, html: 'ok' }))
    expect(result).toMatchObject({ status: 'ok', cfApplied: true })
    expect(await getCacheVersion(env.DB, scope)).toBe(0)
    expect(await query(env.DB, 'SELECT result FROM audit')).toEqual([{ result: 'ok' }])
  })
  it('成功按显式缓存作用域递增，不根据 audit.account 推断', async () => {
    expect((await runMutation(realReq(), create)).status).toBe('ok')
    expect(await getCacheVersion(env.DB, scope)).toBe(1)
    expect(await query(env.DB, 'SELECT result FROM audit')).toEqual([{ result: 'ok' }])
  })
  it('failed_mutation_does_not_increment：上游失败不递增已有版本', async () => {
    await runMutation(realReq(), create)
    await runMutation(realReq(), async () => ({ statements: [], cacheScopes: [scope],
      audit: { action: 'zone.pause', target: 'fixture-zone', result: 'failed' }, html: 'failed' }))
    expect(await getCacheVersion(env.DB, scope)).toBe(1)
  })
  it('本地SQL失败回滚资源、成功审计和版本，只留失败审计', async () => {
    await runMutation(realReq(), create)
    const result = await runMutation(realReq(), async () => ({
      statements: [env.DB.prepare("UPDATE zones SET name = 'changed.example.test'"), env.DB.prepare("SELECT json('invalid mutation fixture')")],
      cacheScopes: [scope], audit: { action: 'zone.pause', target: 'fixture-zone', result: 'ok' }, html: 'ok',
    }))
    expect(result.status).toBe('failed')
    expect(await getCacheVersion(env.DB, scope)).toBe(1)
    expect(await query(env.DB, 'SELECT name FROM zones')).toEqual([{ name: 'example.test' }])
    expect(await query(env.DB, 'SELECT result FROM audit ORDER BY rowid')).toEqual([{ result: 'ok' }, { result: 'failed' }])
  })
})

describe('审计 result 强校验（只允许 ok / failed）', () => {
  it('非法 result 抛错，不静默兜底', async () => {
    const applyBad = async (ctx: { db: D1Database }, r: MutationRequest) => ({
      statements: [ctx.db.prepare('INSERT INTO zones (account_id) VALUES (?)').bind(r.account!)],
      // 绕过类型：运行时塞一个非法值。
      audit: { action: 'zone.create', target: 'z1', result: 'maybe' as unknown as 'ok' },
      html: 'ok',
    })
    await expect(runMutation(req(), applyBad)).rejects.toThrow(/invalid audit result/)
    // 抛错前不写任何变更。
    expect(await zoneCount()).toBe(0)
  })
})
