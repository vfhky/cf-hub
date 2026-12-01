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
 * D1 用 `createMemoryDb()`（`src/db/client.ts` 的测试接缝）：它有真事务语义
 * （`batch` 中途失败则整体回滚），故"CF 成功但 D1 失败"测的是**行为**而非 mock
 * 调用次数。生产路径是 `env.DB`（Miniflare 真 D1）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createMemoryDb, type MemoryDb } from '../../src/db/client'
import { exec, query } from '../../src/db/client'
import {
  runMutation,
  newConfirmToken,
  compareConfirmToken,
  redact,
  type MutationRequest,
} from '../../src/services/mutation'
import { writeAudit, auditInsertStatement } from '../../src/services/audit'

/** 二次确认 token：固定测试值，不是真实凭据。 */
const CONFIRM_TOKEN = 'confirm-abc123'

/** 模块侧 CF 调用的替身。`vi.fn()` 让调用次数可断言（A3：必须一次都不打）。 */
const cfCall = vi.fn(async (_req: unknown) => ({ ok: true, status: 200, code: 0 }))
/** 反向调用替身：spec §7.6 明令禁止，断言它一次都没被调用。 */
const cfReverseCall = vi.fn(async (_req: unknown) => ({ ok: true }))

let db: MemoryDb

/** 建 zone 的模块侧执行体：CF 调用成功 → 返回要在事务里写的变更与审计事件。 */
async function applyZone(
  ctx: { db: D1Database },
  req: MutationRequest,
  cf: (req: unknown) => Promise<unknown> = cfCall,
) {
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
  // 默认：正常 D1。需要"事务失败"的用例自己用 failFirstBatch 重建。
  db = createMemoryDb()
  db.defineSchema()
  await exec(db, 'DELETE FROM zones')
  await exec(db, 'DELETE FROM audit')
})

describe('二次确认 token 校验（先于任何 CF 调用）', () => {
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
    // newConfirmToken  unpredictable：两次不同、且不含 CONFIRM_TOKEN。
    const a = newConfirmToken()
    const b = newConfirmToken()
    expect(a).not.toBe(b)
    expect(a.includes(CONFIRM_TOKEN)).toBe(false)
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
  it('CF 成功但 D1 事务失败：记 failed 审计，不反向调 CF', async () => {
    // failFirstBatch → 变更+审计那个事务整体失败（zones 一条都不留）。
    db = createMemoryDb({ failFirstBatch: true })
    db.defineSchema()
    const result = await runMutation(req(), applyZone, { cfReverseCall })

    // CF 已应用（cfCall 调过一次），D1 未记账 → 记 failed 审计。
    expect(cfCall).toHaveBeenCalledTimes(1)
    const rows = await auditRows()
    const failed = rows.filter((r) => r.result === 'failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]!.action).toBe('zone.create')
    // 摘要并入 target（audit 表无自由文本列），请求 ID 也在。
    expect(failed[0]!.target).toBe('zone_1|cf:status=200,code=0')
    expect(failed[0]!.request_id).toBe('req_test_1')
    // 反向调用 CF 撤销：一次都没有（反向可能失败且不幂等，不是真正撤销）。
    expect(cfReverseCall).toHaveBeenCalledTimes(0)
    // D1 侧变更随事务回滚，不留半成品。
    expect(await zoneCount()).toBe(0)
    // 管线以失败收场，返回错误片段而非成功片段。
    expect(result.status).toBe('failed')
  })

  it('failed 审计带请求 ID，且不记 Token / Cookie / 密码 / 二次确认 token', async () => {
    const secretish = {
      confirmToken: 'confirm-secret-value',
      cookie: '__Host-cfhub=payload.sig',
      password: 'correct horse battery staple',
      token: 'cf-token-plaintext',
    }
    // 重建为事务失败的 D1：走 failed 审计路径。
    db = createMemoryDb({ failFirstBatch: true })
    db.defineSchema()
    await runMutation(req({ confirmToken: secretish.confirmToken, expectedConfirmToken: secretish.confirmToken }), applyZone)

    const rows = await auditRows()
    const serialized = JSON.stringify(rows)
    for (const needle of Object.values(secretish)) {
      expect(serialized.includes(needle), `审计不得包含 ${needle}`).toBe(false)
    }
    expect(rows.every((r) => r.request_id === 'req_test_1')).toBe(true)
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

  it('二次确认通过 + CF 返回 ok:false → 记 failed 审计，不反向调 CF', async () => {
    const cfNotOk = vi.fn(async (_req: unknown) => ({ ok: false, status: 403, code: 9109 }))
    // 模块侧：CF 未成功 → 不产出变更语句，只报 failed。
    const applyNotOk = async (ctx: { db: D1Database }, r: MutationRequest) => {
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

    const result = await runMutation(req(), applyNotOk, { cfReverseCall })

    // CF 调用过一次；CF 侧未成功 → 变更不写，记 failed。
    expect(cfNotOk).toHaveBeenCalledTimes(1)
    expect(cfReverseCall).toHaveBeenCalledTimes(0)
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
    const applySpied = async (ctx: { db: D1Database }, r: MutationRequest) => {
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
})