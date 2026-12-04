/**
 * CF 集成客户端（spec §7.2、§8；plan Task 11、Task 15）。
 *
 * 核心不变量（A1 的落点）：
 * - Token 明文只存在于 `cfRequest` 发 `fetch` 的那一瞬间：用后内存即弃、不缓存到
 *   模块层、不写日志、不进错误链、不回显。断言的是**行为**：fetch 收到的
 *   Authorization 是明文；抛出的错误（含 cause 链）不含明文；console 无输出；
 *   同一账号连发两次各解密一次（无跨调用缓存）。
 * - **两种账号 id 不混用**：D1 行 id（`rowId`）只用于取密文与解密 AAD；`accountId`
 *   （`accounts.cf_account_id`）只用于审计。路径由调用方拼，本模块原样透传。
 * - 解密失败**不降级、不跳过**：抛 `DecryptError`、一次网络请求都不发、记一条
 *   `token.decrypt_failed` 审计（可能是密钥轮换或篡改，spec §7.2）。
 * - `classifyError`：403/9109 → `missing_scope`；429 → `rate_limited`；其余 `other`。
 *
 * D1 用 `createMemoryDb()`（`test/helpers/memory-db.ts` 的真 SQL 语义）：审计断言
 * 读的是真表，不是 mock 调用次数。fetch 用 `vi.stubGlobal` 替换：完全离线，不打真 CF。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createMemoryDb, type MemoryDb } from '../helpers/memory-db'
import { exec, query } from '../../src/db/client'
import { deriveKey, generateEncKeySalt, encryptToken, DecryptError } from '../../src/crypto/token'
import { cfRequest, CF_API_BASE, type CfRequestInit } from '../../src/integrations/cf/client'
import { classifyError, CfError, cfErrorFromResponse, isCfFailure } from '../../src/integrations/cf/errors'
import { Budget, BudgetError } from '../../src/services/budget'

/** 账号行 id（AAD 绑定它）。 */
const ROW_ID = 'acct-row-1'
/** 账号展示 id（审计 `account` 列记这个）。 */
const ACCOUNT_ID = 'acct_1'
/** 明文 Token 替身（非真实凭据，只用于断言"它不外泄"）。 */
const PLAINTEXT = 'cf-token-plaintext-canary-0123456789'

let db: MemoryDb
let key: CryptoKey
let cipher: string

/** 最近一次 fetch 收到的 Request（断言 Authorization 用）。 */
let lastRequest: Request | undefined
const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
  lastRequest = input instanceof Request ? input : new Request(input, _init)
  return new Response('{"success":true,"result":[]}', {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
})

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

beforeEach(async () => {
  vi.restoreAllMocks()
  lastRequest = undefined
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)

  db = createMemoryDb()
  db.defineSchema()
  await exec(db, 'DELETE FROM audit')

  key = await deriveKey('correct horse battery staple', generateEncKeySalt())
  const sealed = await encryptToken(key, ROW_ID, PLAINTEXT)
  cipher = sealed.cipher
  // 预置账号行（密文 + nonce，库里无明文）。
  await exec(
    db,
    `INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce, scopes, scopes_probed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ROW_ID,
    'acct-one',
    'cf-acct-1',
    cipher,
    sealed.nonce,
    null,
    null,
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('classifyError：403/9109 等错误分类（spec §8）', () => {
  it('403/9109 分类为 missing_scope', () => {
    expect(classifyError(403, '{"code":9109}')).toBe('missing_scope')
  })

  it('403 带其它 code 也算 missing_scope（权限类错误统一记账）', () => {
    expect(classifyError(403, '{"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}')).toBe(
      'missing_scope',
    )
  })

  it('403 空响应体仍是 missing_scope（不因解析失败降级成 other）', () => {
    expect(classifyError(403, '')).toBe('missing_scope')
    expect(classifyError(403, '<html>forbidden</html>')).toBe('missing_scope')
  })

  it('9109 出现在非 403 状态也识别为 missing_scope（code 优先）', () => {
    expect(classifyError(400, '{"code":9109}')).toBe('missing_scope')
  })

  it('429 分类为 rate_limited', () => {
    expect(classifyError(429, '{"code":10000}')).toBe('rate_limited')
  })

  it('其它状态分类为 other', () => {
    expect(classifyError(500, '{"code":1000}')).toBe('other')
    expect(classifyError(404, '')).toBe('other')
    expect(classifyError(200, '')).toBe('other')
  })

  it('isCfFailure：2xx 不算失败，3xx/4xx/5xx 算失败', () => {
    expect(isCfFailure(new Response('', { status: 200 }))).toBe(false)
    expect(isCfFailure(new Response(null, { status: 204 }))).toBe(false)
    expect(isCfFailure(new Response('', { status: 302 }))).toBe(true)
    expect(isCfFailure(new Response('', { status: 403 }))).toBe(true)
    expect(isCfFailure(new Response('', { status: 500 }))).toBe(true)
  })
})

describe('cfRequest：调用级预算与业务响应', () => {
  it('共用预算耗尽后拒绝，不发第二个 CF 请求', async () => {
    const budget = new Budget(1)
    await cfRequest(db, key, { rowId: ROW_ID, accountId: ACCOUNT_ID }, '/zones', budget)
    await expect(cfRequest(db, key, { rowId: ROW_ID, accountId: ACCOUNT_ID }, '/zones', budget))
      .rejects.toBeInstanceOf(BudgetError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(budget.remaining).toBe(0)
  })

  it.each([
    ['业务失败', '{"success":false,"errors":[{"code":9109,"message":"private-response"}]}'],
    ['非 JSON', '<html>private-response</html>'],
    ['缺 result', '{"success":true}'],
  ])('HTTP 200 仍拒绝%s，错误不携带响应体或凭据', async (_name, body) => {
    fetchMock.mockImplementationOnce(async () => new Response(body, { status: 200 }))
    const result = await cfRequest(db, key, { rowId: ROW_ID, accountId: ACCOUNT_ID }, '/zones', new Budget(1))
      .then(() => null, error => error)
    expect(result).toBeInstanceOf(CfError)
    expect(result.message).not.toContain('private-response')
    expect(result.message).not.toContain(PLAINTEXT)
    expect(result.cause).toBeUndefined()
  })
})

describe('cfRequest：解密 Token → 发请求 → 即弃（spec §7.2、A1）', () => {
  it('Authorization 用解密出来的明文 Bearer Token，路径拼在 CF API 基址后', async () => {
    const res = await cfRequest(db, key, { rowId: ROW_ID, accountId: ACCOUNT_ID }, '/zones', new Budget(5))

    expect(res.status).toBe(200)
    const sent = lastRequest!
    expect(sent.url).toBe(`${CF_API_BASE}/zones`)
    expect(sent.headers.get('authorization')).toBe(`Bearer ${PLAINTEXT}`)
    expect(sent.headers.get('content-type')).toBe('application/json')
    expect(sent.redirect).toBe('manual')
  })

  it('明文不进日志：console 无输出（本模块不打日志）', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await cfRequest(db, key, { rowId: ROW_ID, accountId: ACCOUNT_ID }, '/zones', new Budget(5))

    for (const spy of [logSpy, warnSpy, errSpy]) {
      expect(spy).not.toHaveBeenCalled()
      expect(spy.mock.calls.flat().join('|')).not.toContain(PLAINTEXT)
    }
  })

  it('明文不进错误链：模拟网络错误，断言错误 message 与 cause 链不含 token', async () => {
    fetchMock.mockImplementationOnce(async () => {
      throw new Error(`connect ECONNREFUSED ${PLAINTEXT}`)
    })
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    let thrown: unknown
    try {
      await cfRequest(db, key, { rowId: ROW_ID, accountId: ACCOUNT_ID }, '/zones', new Budget(5))
    } catch (err) {
      thrown = err
    }

    expect(thrown).toBeInstanceOf(CfError)
    // 整条 cause 链（含底层 fetch 错误）都不许出现明文。
    const chain: string[] = []
    for (let e: unknown = thrown; e !== undefined && e !== null; e = (e as { cause?: unknown }).cause) {
      chain.push(String((e as Error).message))
      chain.push(String((e as Error).name))
      if (typeof e === 'string') break
    }
    expect(chain.join('|')).not.toContain(PLAINTEXT)
    expect(chain.join('|')).not.toContain(cipher)
    expect(errSpy).not.toHaveBeenCalled()
  })

  it('明文只在发请求那一瞬间存在：每次调用各解密一次（模块层无缓存）', async () => {
    // 换掉同一行的密文（新 nonce + 新明文）：若模块层缓存了上次解密结果，
    // 第二次调用会发出**旧**明文。断言发出新明文 → 每次都真解密。
    const SECOND = 'cf-token-plaintext-canary-second-9876543210'
    const second = await encryptToken(key, ROW_ID, SECOND)
    await exec(
      db,
      'UPDATE accounts SET token_cipher = ?, nonce = ? WHERE id = ?',
      second.cipher,
      second.nonce,
      ROW_ID,
    )

    await cfRequest(db, key, { rowId: ROW_ID, accountId: ACCOUNT_ID }, '/zones', new Budget(5))
    expect(lastRequest!.headers.get('authorization')).toBe(`Bearer ${SECOND}`)
  })

  it('非 2xx 不抛、原样返回 Response（分类交给调用方）', async () => {
    fetchMock.mockImplementationOnce(
      async () =>
        new Response('{"success":false,"errors":[{"code":9109,"message":"Unauthorized to access requested resource"}]}', {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
    )

    const res = await cfRequest(db, key, { rowId: ROW_ID, accountId: ACCOUNT_ID }, '/zones', new Budget(5))

    expect(res.status).toBe(403)
    // 响应体原样可读（没被本模块吞掉）：调用方拿得到 CF 的错误细节用于记账。
    expect((await res.json() as { errors: { code: number }[] }).errors[0]!.code).toBe(9109)
  })

  it('cfErrorFromResponse：403/9109 响应 → missing_scope 的 CfError，消息不含响应体/明文', async () => {
    const res = new Response(
      '{"success":false,"errors":[{"code":9109,"message":"Unauthorized to access requested resource"}]}',
      { status: 403, headers: { 'content-type': 'application/json' } },
    )
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const err = await cfErrorFromResponse(res)

    expect(err).toBeInstanceOf(CfError)
    expect(err.kind).toBe('missing_scope')
    expect(err.status).toBe(403)
    // 错误消息只含固定串与状态码：不含响应体、不含明文。
    expect(err.message).not.toContain('Unauthorized to access requested resource')
    expect(err.message).not.toContain(PLAINTEXT)
    expect(errSpy).not.toHaveBeenCalled()
  })

  it('解密失败不降级、不跳过：抛 DecryptError、零网络请求、记 token.decrypt_failed 审计', async () => {
    // 换一个加密密钥：AAD 对得上，但密钥不符 → GCM 标签校验失败 → 解密失败。
    const otherKey = await deriveKey('wrong passphrase', generateEncKeySalt())

    await expect(
      cfRequest(db, otherKey, { rowId: ROW_ID, accountId: ACCOUNT_ID }, '/zones', new Budget(5)),
    ).rejects.toBeInstanceOf(DecryptError)

    // 一次 CF 请求都没发（不降级成"匿名请求"）。
    expect(fetchMock).toHaveBeenCalledTimes(0)
    // 高声失败并记审计（可能是密钥轮换或篡改）。
    const rows = await auditRows()
    const decryptFailures = rows.filter((r) => r.action === 'token.decrypt_failed')
    expect(decryptFailures).toHaveLength(1)
    expect(decryptFailures[0]!.result).toBe('failed')
    expect(decryptFailures[0]!.account).toBe(ACCOUNT_ID)
    // 审计里不含密文/明文。
    expect(JSON.stringify(rows)).not.toContain(PLAINTEXT)
    expect(JSON.stringify(rows)).not.toContain(cipher)
  })

  it('账号行不存在：抛 CfError（非 DecryptError）、零网络请求（不静默跳过账号）', async () => {
    let thrown: unknown
    try {
      await cfRequest(db, key, { rowId: 'missing-row', accountId: ACCOUNT_ID }, '/zones', new Budget(5))
    } catch (err) {
      thrown = err
    }

    expect(thrown).toBeInstanceOf(CfError)
    expect(thrown).not.toBeInstanceOf(DecryptError)
    expect(fetchMock).toHaveBeenCalledTimes(0)
  })

  it('init 透传：method / body / 额外 header 都到 fetch', async () => {
    const init: CfRequestInit = {
      method: 'POST',
      body: JSON.stringify({ name: 'example.com' }),
      headers: { 'x-test': '1' },
    }
    await cfRequest(db, key, { rowId: ROW_ID, accountId: ACCOUNT_ID }, '/zones', new Budget(5), init)

    const sent = lastRequest!
    expect(sent.method).toBe('POST')
    expect(await sent.text()).toBe('{"name":"example.com"}')
    expect(sent.headers.get('x-test')).toBe('1')
    expect(sent.headers.get('authorization')).toBe(`Bearer ${PLAINTEXT}`)
  })

  it('429 响应：cfRequest 原样返回，调用方据此分类为 rate_limited（不抛）', async () => {
    fetchMock.mockImplementationOnce(
      async () => new Response('{"success":false,"errors":[{"code":10000}]}', { status: 429 }),
    )

    const res = await cfRequest(db, key, { rowId: ROW_ID, accountId: ACCOUNT_ID }, '/zones', new Budget(5))

    expect(isCfFailure(res)).toBe(true)
    expect((await cfErrorFromResponse(res)).kind).toBe('rate_limited')
  })

  it('路径带查询串原样保留', async () => {
    await cfRequest(db, key, { rowId: ROW_ID, accountId: ACCOUNT_ID }, '/zones?per_page=50', new Budget(5))
    const url = new URL(lastRequest!.url)
    expect(url.pathname).toBe(`${new URL(CF_API_BASE).pathname}/zones`)
    expect(url.searchParams.get('per_page')).toBe('50')
  })
})
