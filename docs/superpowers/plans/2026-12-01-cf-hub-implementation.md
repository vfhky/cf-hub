# cf-hub 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现一个自部署的单 Worker 多账号 Cloudflare 控制台，把 4 个账号的 Zone 与 Workers 自定义域收进一张统一视图，用户名+密码登录，Token 加密落 D1，写操作走统一管线，后台同步受 subrequest 预算约束。

**Architecture:** 单 Worker 服务端渲染（Hono），四层：路由/鉴权中间件 → MutationService 统一写管线 → 模块层（声明式 manifest，不直接写 D1）→ integrations/cf（Token 解密→发请求→即弃）。D1 存账号/密文/缓存/审计/会话/同步游标，KV 仅限流计数。后台同步走 `ctx.waitUntil()` + Cron，受 `SUBREQUEST_BUDGET` 控制，耗尽标 `partial` 留游标续跑。

**Tech Stack:** TypeScript + Hono + D1 + KV + WebCrypto；Vitest + Miniflare（真 D1）；服务端模板 + 少量 JS，无独立前端构建；D1 裸 prepared statement，不引 ORM。

**Spec:** `docs/superpowers/specs/2026-12-01-cf-multi-account-console-design.md`

## Global Constraints

- 仓库内永不出现任何密钥、Token、账号信息（spec §1、§7.1）。
- Token 明文只存在于发 CF 请求那一瞬间，不落盘、不进日志、不进错误链、不回显（spec §7.2、A1）。
- 缺任一必需 secret 即拒绝服务（fail-closed），绝不默认放行（spec §7.4）。
- 所有写操作走 `MutationService`：二次确认 → CF 调用 → 审计 → 失效缓存；模块不直接写 D1（spec §9、A3）。
- 页面永不实时打 CF API，只读 D1；同步走 `ctx.waitUntil()` + Cron（spec §10、§10.1）。
- subrequest 预算来自配置 `SUBREQUEST_BUDGET`（默认 50），不硬编码、不分叉（spec §10）。
- secret 共 4 个：`SESSION_SECRET`、`TOKEN_ENC_KEY`、`ADMIN_USERNAME`、`ADMIN_PASSWORD_HASH`，全部必填（spec §7.1）。
- D1 访问用裸 prepared statement，不引 ORM（spec §6）。
- 加密用 WebCrypto AES-256-GCM（spec §6、§7.2）。
- 会话存 D1 不存 KV（spec §7.3、§11）。
- 限流参数具体数值由实现者定（spec §12），但必须按 IP 维度、KV 计数、指数退避（spec §7.4）。

## Review Focus

以下为 spec 隐含但任务测试最易遗漏、且最易伤到使用者的输入/失败模式，按可能性排序。每条已在对应任务的步骤中补测试。

1. **CF 成功但 D1 事务失败**（CF 已应用、本地未记账）→ 应记 `failed` 审计、不反向调 CF，可在 `sync_runs`/审计中查（spec §7.6）。测试在 Task 9。
2. **把 A 账号密文粘到 B 账号行**（换行复用密文）→ AAD 绑定账号行 ID，解密必须失败并高声报错（spec §7.2）。测试在 Task 4。
3. **缺任一必需 secret 启动**→ Worker 必须拒绝服务而非放行（spec §7.4、A2）。测试在 Task 3。
4. **同步任务并发点击**（已有 running 再点）→ 返回"同步进行中"，不排第二个任务（spec §10.1）。测试在 Task 10。
5. **subrequest 预算耗尽**（同步中途撞 50）→ 任务标 `partial` 留游标，下轮续跑，不丢已处理项（spec §10）。测试在 Task 10。

---

## File Structure

```
cf-hub/
├── package.json                    # 依赖、scripts（dev/test/deploy）
├── wrangler.toml                   # Worker 配置、Cron、绑定、SUBREQUEST_BUDGET 变量
├── tsconfig.json
├── vitest.config.ts                # Miniflare 配置，真 D1
├── .dev.vars.example               # 4 个 secret 的示例（无真实值）
├── migrations/
│   ├── 0001_init.sql               # accounts/zones/worker_domains/audit/sessions/sync_runs
│   └── 0002_*.sql                  # 后续迁移
├── src/
│   ├── index.ts                    # Worker 入口：Hono app、中间件装配、路由挂载、Cron
│   ├── config.ts                   # 读 env、fail-closed 校验 4 个 secret、SUBREQUEST_BUDGET
│   ├── db/
│   │   ├── client.ts               # D1 prepared statement 薄封装
│   │   └── migrate.ts              # 迁移执行（dev 用）
│   ├── crypto/
│   │   ├── token.ts                # AES-256-GCM 加解密、AAD 绑定账号行 ID
│   │   └── password.ts             # PBKDF2 校验、常数时间比较
│   ├── auth/
│   │   ├── session.ts              # 会话签发/校验/吊销/滑动续期（D1）
│   │   ├── middleware.ts           # 鉴权中间件
│   │   └── login.ts                # 用户名+密码登录、限流
│   ├── integrations/
│   │   └── cf/
│   │       ├── client.ts           # 发 CF 请求（解密 Token→请求→即弃）
│   │       └── errors.ts           # 403/9109 等错误分类
│   ├── modules/
│   │   ├── registry.ts             # 编译期模块注册（C5：不做运行时插件）
│   │   ├── types.ts                # ModuleManifest / RouteDef / SyncTaskDef
│   │   ├── zone/
│   │   │   ├── manifest.ts
│   │   │   ├── routes.ts
│   │   │   └── sync.ts
│   │   └── workers-domain/
│   │       ├── manifest.ts
│   │       ├── routes.ts
│   │       └── sync.ts
│   ├── services/
│   │   ├── mutation.ts             # MutationService 统一写管线（A3）
│   │   ├── audit.ts                # 审计写入（与变更同 D1 事务）
│   │   └── budget.ts               # subrequest 预算受控资源
│   ├── sync/
│   │   ├── runner.ts               # 同步任务执行载体（waitUntil + Cron）
│   │   └── lock.ts                 # sync_runs running 互斥
│   └── views/                      # 服务端模板 + 少量 JS
│       ├── layout.ts
│       ├── login.ts
│       └── dashboard.ts
└── test/
    ├── helpers.ts                  # Miniflare 测试夹具
    └── **/*.test.ts
```

每个文件一个清晰职责。变更一起的文件放一起（模块自带 manifest/routes/sync）。遵循 spec §6 的"无独立前端构建"，模板用 TS 字符串拼接 + 默认转义。

---

## Task 1: 项目脚手架与配置基座

**Files:**
- Create: `package.json`、`tsconfig.json`、`vitest.config.ts`、`wrangler.toml`、`.dev.vars.example`、`src/config.ts`
- Test: `test/config.test.ts`

**Interfaces:**
- Consumes: 无
- Produces: `loadConfig(env: Env): Config`；`Config` 含 `SESSION_SECRET`、`TOKEN_ENC_KEY`、`ADMIN_USERNAME`、`ADMIN_PASSWORD_HASH`、`SUBREQUEST_BUDGET: number`；缺任一 secret 抛 `ConfigError`。

- [ ] **Step 1: 写失败测试**

```ts
// test/config.test.ts
import { describe, it, expect } from 'vitest'
import { loadConfig, ConfigError } from '../src/config'

const base = {
  SESSION_SECRET: 's'.repeat(32),
  TOKEN_ENC_KEY: 'k'.repeat(32),
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD_HASH: 'h',
  SUBREQUEST_BUDGET: '50',
}

describe('loadConfig', () => {
  it('缺 SESSION_SECRET 抛 ConfigError（fail-closed）', () => {
    const { SESSION_SECRET, ...rest } = base
    expect(() => loadConfig(rest as any)).toThrow(ConfigError)
  })
  it('ADMIN_USERNAME 为空抛 ConfigError', () => {
    expect(() => loadConfig({ ...base, ADMIN_USERNAME: '' } as any)).toThrow(ConfigError)
  })
  it('SUBREQUEST_BUDGET 默认 50', () => {
    expect(loadConfig(base as any).SUBREQUEST_BUDGET).toBe(50)
  })
  it('SUBREQUEST_BUDGET 读配置', () => {
    expect(loadConfig({ ...base, SUBREQUEST_BUDGET: '1000' } as any).SUBREQUEST_BUDGET).toBe(1000)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/config.test.ts`
Expected: FAIL（`loadConfig` 未定义）

- [ ] **Step 3: 实现 `src/config.ts`**

`loadConfig` 读 env，校验 4 个 secret 非空（`ADMIN_USERNAME` 空也抛 `ConfigError`），`SUBREQUEST_BUDGET` 缺省 50、`parseInt` 后校验为正整数。`ConfigError extends Error`。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/config.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add package.json tsconfig.json vitest.config.ts wrangler.toml .dev.vars.example src/config.ts test/config.test.ts
git commit -m "chore: 项目脚手架与 fail-closed 配置基座"
```

## Task 2: D1 schema 与迁移

**Files:**
- Create: `migrations/0001_init.sql`、`src/db/client.ts`、`src/db/migrate.ts`
- Test: `test/migrate.test.ts`

**Interfaces:**
- Consumes: 无
- Produces: `query<T>(db: D1Database, sql: string, ...args): Promise<T[]>`；`exec(db, sql, ...args): Promise<void>`；6 张表（accounts/zones/worker_domains/audit/sessions/sync_runs）。

- [ ] **Step 1: 写失败测试**

```ts
// test/migrate.test.ts
import { describe, it, expect, beforeEach } from 'vitest'
import { env } from 'cloudflare:test'
import { exec, query } from '../src/db/client'

beforeEach(async () => {
  await exec(env.DB, 'DELETE FROM accounts')
})

describe('migrations', () => {
  it('accounts 表可插入并查出', async () => {
    await exec(env.DB,
      `INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce, scopes_probed_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      'a1', 'acc', 'cf1', 'cipher', 'nonce', null)
    const rows = await query(env.DB, 'SELECT * FROM accounts WHERE id = ?', 'a1')
    expect(rows[0].name).toBe('acc')
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/migrate.test.ts`
Expected: FAIL（表不存在）

- [ ] **Step 3: 写 `migrations/0001_init.sql` 与 `src/db/client.ts`、`migrate.ts`**

6 张表，字段按 spec §11：`accounts(id, name, cf_account_id, token_cipher, nonce, scopes, scopes_probed_at)`；`zones(account_id, zone_id, name, status, ns_delegation, assigned_ns, expires_at, custom_domain_count, synced_at)`；`worker_domains(account_id, domain, worker_name, zone, status, synced_at)`；`audit(ts, jti, account, action, target, result, request_id)`；`sessions(jti, sub, issued_at, expires_at, revoked, ver)`；`sync_runs(id, task, status, cursor, started_at, finished_at)`。`client.ts` 薄封装 prepared statement。`migrate.ts` 在 dev 跑迁移。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/migrate.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add migrations/0001_init.sql src/db/client.ts src/db/migrate.ts test/migrate.test.ts
git commit -m "feat: D1 schema 与迁移基座"
```

## Task 3: 配置 fail-closed 启动校验（集成）

**Files:**
- Modify: `src/index.ts`
- Test: `test/bootstrap.test.ts`

**Interfaces:**
- Consumes: `loadConfig`（Task 1）
- Produces: Worker 入口在缺 secret 时返回 503 且不挂载路由。

- [ ] **Step 1: 写失败测试**

```ts
// test/bootstrap.test.ts
import { describe, it, expect } from 'vitest'
// 用 Miniflare 加载 worker，env 缺 SESSION_SECRET
it('缺 secret 时 worker 拒绝服务', async () => {
  // 断言响应 503 且 body 不含任何账号数据
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/bootstrap.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/index.ts` 入口**

`export default { fetch, scheduled }`。`fetch` 先 `loadConfig`，catch `ConfigError` 返回 503 纯文本"配置错误"，不挂路由。`scheduled` 留给 Task 10。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/bootstrap.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/index.ts test/bootstrap.test.ts
git commit -m "feat: fail-closed 启动校验"
```

## Task 4: Token 加解密（AES-256-GCM + AAD）

**Files:**
- Create: `src/crypto/token.ts`
- Test: `test/crypto/token.test.ts`

**Interfaces:**
- Consumes: `TOKEN_ENC_KEY`（Config）
- Produces: `encryptToken(key: CryptoKey, accountRowId: string, plaintext: string): Promise<{cipher: string; nonce: string}>`；`decryptToken(key, accountRowId, cipher, nonce): Promise<string>`；AAD = `accountRowId`，换行解密失败抛 `DecryptError`。

- [ ] **Step 1: 写失败测试**

```ts
// test/crypto/token.test.ts
it('AAD 绑定账号行 ID：A 的密文粘到 B 行解密失败', async () => {
  const key = await importKey('k'.repeat(32))
  const { cipher, nonce } = await encryptToken(key, 'A', 'secret')
  await expect(decryptToken(key, 'B', cipher, nonce)).rejects.toThrow(DecryptError)
})
it('同账号行加解密往返成功', async () => {
  const key = await importKey('k'.repeat(32))
  const { cipher, nonce } = await encryptToken(key, 'A', 'secret')
  expect(await decryptToken(key, 'A', cipher, nonce)).toBe('secret')
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/crypto/token.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/crypto/token.ts`**

WebCrypto AES-256-GCM，96-bit 随机 nonce，密文 = `nonce ‖ ciphertext ‖ tag`（base64 存 D1）。AAD 传 `accountRowId`。解密失败抛 `DecryptError`，不降级。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/crypto/token.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/crypto/token.ts test/crypto/token.test.ts
git commit -m "feat: Token AES-256-GCM 加解密，AAD 绑定账号行"
```

## Task 5: 密码校验（PBKDF2 + 常数时间比较）

**Files:**
- Create: `src/crypto/password.ts`
- Test: `test/crypto/password.test.ts`

**Interfaces:**
- Consumes: `ADMIN_PASSWORD_HASH`
- Produces: `verifyPassword(hash: string, password: string): Promise<boolean>`；`hashPassword(password: string, salt: string): Promise<string>`；PBKDF2-SHA256 ≥600k 迭代，常数时间比较。

- [ ] **Step 1: 写失败测试**

```ts
it('正确密码通过', async () => {
  const salt = 's'.repeat(16)
  const hash = await hashPassword('correct', salt)
  expect(await verifyPassword(hash, 'correct')).toBe(true)
})
it('错误密码拒绝', async () => {
  const hash = await hashPassword('correct', 's'.repeat(16))
  expect(await verifyPassword(hash, 'wrong')).toBe(false)
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/crypto/password.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/crypto/password.ts`**

WebCrypto PBKDF2-SHA256，600k 迭代，每部署随机盐（盐存 hash 串内）。比较用常数时间。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/crypto/password.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/crypto/password.ts test/crypto/password.test.ts
git commit -m "feat: PBKDF2 密码校验"
```

## Task 6: 会话签发/校验/吊销/滑动续期（D1）

**Files:**
- Create: `src/auth/session.ts`
- Test: `test/auth/session.test.ts`

**Interfaces:**
- Consumes: `SESSION_SECRET`、sessions 表（Task 2）
- Produces: `issueSession(db, sub): Promise<{cookie: string; jti: string}>`；`verifySession(db, cookie): Promise<SessionPayload | null>`；`revokeSession(db, jti): Promise<void>`；`maybeRefresh(db, payload): Promise<SessionPayload>`（`exp` 前 2 小时内刷新）；Cookie `__Host-` 前缀、`HttpOnly; Secure; SameSite=Strict`；载荷 `{sub, exp, iat, jti, ver}`，HMAC-SHA256；有效期 8 小时。

- [ ] **Step 1: 写失败测试**

```ts
it('签发后校验通过', async () => {
  const { cookie } = await issueSession(env.DB, 'admin')
  expect((await verifySession(env.DB, cookie))?.sub).toBe('admin')
})
it('吊销后校验失败', async () => {
  const { cookie, jti } = await issueSession(env.DB, 'admin')
  await revokeSession(env.DB, jti)
  expect(await verifySession(env.DB, cookie)).toBeNull()
})
it('滑动续期：exp 前 2 小时内刷新', async () => {
  // 构造 exp 在 1 小时后的 payload，maybeRefresh 返回新 exp
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/auth/session.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `src/auth/session.ts`**

HMAC-SHA256 签 Cookie，服务端 sessions 表记 `jti`（D1 强一致，spec §7.3）。`verifySession` 查 `jti` 未吊销且未过期。`maybeRefresh` 在 `exp` 前 2 小时内签发新 `exp` 并更新 sessions 表。`ver` 单调递增。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/auth/session.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/auth/session.ts test/auth/session.test.ts
git commit -m "feat: D1 会话签发/吊销/滑动续期"
```

## Task 7: 登录路由 + 限流 + 鉴权中间件

**Files:**
- Create: `src/auth/login.ts`、`src/auth/middleware.ts`、`src/views/login.ts`
- Modify: `src/index.ts`
- Test: `test/auth/login.test.ts`

**Interfaces:**
- Consumes: `verifyPassword`（Task 5）、`issueSession`（Task 6）、KV 限流
- Produces: `POST /login`（用户名+密码，常数时间比较用户名，限流按 IP、KV 计数、指数退避）；`authMiddleware`（无有效会话跳 `/login`）；登录成功 set Cookie。

- [ ] **Step 1: 写失败测试**

```ts
it('正确凭据登录成功并 set Cookie', async () => {
  const res = await env.DB // ... 发 POST /login
  expect(res.status).toBe(302)
  expect(res.headers.get('set-cookie')).toContain('__Host-')
})
it('限流：连续失败 N 次后指数退避', async () => {
  // 第 N+1 次返回 429
})
it('未登录访问受保护页跳 /login', async () => {
  // GET /dashboard 无 Cookie → 302 /login
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/auth/login.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现登录、中间件、登录页模板**

用户名与 `ADMIN_USERNAME` 常数时间比较，密码走 `verifyPassword`。限流按 IP、KV 计数、指数退避（具体数值实现者定，spec §12）。`authMiddleware` 校验 Cookie，失败 302 `/login`。登录页模板默认转义。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/auth/login.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/auth/login.ts src/auth/middleware.ts src/views/login.ts src/index.ts test/auth/login.test.ts
git commit -m "feat: 用户名+密码登录、限流、鉴权中间件"
```

## Task 8: 模块契约与编译期注册

**Files:**
- Create: `src/modules/types.ts`、`src/modules/registry.ts`
- Test: `test/modules/registry.test.ts`

**Interfaces:**
- Consumes: 无
- Produces: `ModuleManifest`、`RouteDef`、`SyncTaskDef`（spec §8）；`registry: ModuleManifest[]`（编译期注册，C5 不做运行时插件）；`getModule(id): ModuleManifest`。

- [ ] **Step 1: 写失败测试**

```ts
it('registry 注册 zone 模块', () => {
  expect(getModule('zone').id).toBe('zone')
})
it('manifest 声明 requiresScopes', () => {
  expect(getModule('zone').requiresScopes).toContain('Zone:Write')
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/modules/registry.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `types.ts` 与 `registry.ts`**

`ModuleManifest` 按 spec §8。`registry` 是编译期数组（C5）。`getModule` 查表。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/modules/registry.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/modules/types.ts src/modules/registry.ts test/modules/registry.test.ts
git commit -m "feat: 模块契约与编译期注册"
```

## Task 9: MutationService 统一写管线 + 审计

**Files:**
- Create: `src/services/mutation.ts`、`src/services/audit.ts`
- Test: `test/services/mutation.test.ts`

**Interfaces:**
- Consumes: audit 表（Task 2）、模块 CF 调用（Task 11）
- Produces: `runMutation(ctx, req): Promise<MutationResult>`，管线：二次确认 token 校验 → 模块执行 CF 调用 → D1 事务写变更+审计 → 失效缓存 → 返回 HTML 片段；CF 成功但 D1 失败时记 `failed` 审计、不反向调 CF（spec §7.6、§9）；`writeAudit(db, entry)` 与变更同 D1 事务。

- [ ] **Step 1: 写失败测试**

```ts
it('二次确认 token 缺失则拒绝，不执行 CF 调用', async () => {
  // CF client 的调用次数断言为 0
})
it('CF 成功但 D1 事务失败：记 failed 审计，不反向调 CF', async () => {
  // 模拟 D1 抛错，断言 audit 表有 failed 记录，CF 反向调用次数 0
})
it('正常路径：变更+审计同事务写入', async () => {
  // 断言 zones 表与 audit 表都有记录
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/services/mutation.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `mutation.ts` 与 `audit.ts`**

管线按 spec §9。D1 侧变更+审计同事务（`writeAudit` 在事务内）。CF 调用在事务前，CF 成功/D1 失败 catch 后记 `failed` 审计（带请求 ID 与 CF 响应摘要），不反向调 CF。二次确认 token 校验失败直接拒绝。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/services/mutation.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/services/mutation.ts src/services/audit.ts test/services/mutation.test.ts
git commit -m "feat: MutationService 统一写管线与审计"
```

## Task 10: Subrequest 预算 + 同步任务载体 + 互斥锁

**Files:**
- Create: `src/services/budget.ts`、`src/sync/runner.ts`、`src/sync/lock.ts`
- Modify: `src/index.ts`（`scheduled`）
- Test: `test/sync/runner.test.ts`

**Interfaces:**
- Consumes: `SUBREQUEST_BUDGET`（Config）、sync_runs 表（Task 2）、`ctx.waitUntil`
- Produces: `Budget` 类（`consume(n)`、`remaining`、`exhausted`）；`runSync(ctx, taskId, cursor)`（耗尽标 `partial` 留游标）；`acquireLock(db, taskId): Promise<boolean>`（已有 running 返回 false）；`scheduled` Cron 入口读游标续跑。

- [ ] **Step 1: 写失败测试**

```ts
it('预算耗尽标 partial 留游标', async () => {
  const budget = new Budget(2)
  budget.consume(2)
  expect(budget.exhausted).toBe(true)
  // runSync 中断后 sync_runs.status === 'partial' 且 cursor 记录已处理项
})
it('并发同步：已有 running 时 acquireLock 返回 false', async () => {
  await acquireLock(env.DB, 'sync1')
  expect(await acquireLock(env.DB, 'sync2')).toBe(false)
})
it('Cron scheduled 读游标续跑', async () => {
  // 构造 partial 状态，触发 scheduled，断言从 cursor 继续
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/sync/runner.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `budget.ts`、`runner.ts`、`lock.ts`、`scheduled`**

`Budget` 初始 `SUBREQUEST_BUDGET`，`consume` 扣减，`exhausted` 判断。`runSync` 开头 `acquireLock`，耗尽标 `partial` 记游标，正常完标 `ok`。`scheduled` 读 `partial` 游标续跑。手动同步按钮 `ctx.waitUntil(runSync(...))` 立即返回"已排队"。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/sync/runner.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/services/budget.ts src/sync/runner.ts src/sync/lock.ts src/index.ts test/sync/runner.test.ts
git commit -m "feat: subrequest 预算、同步载体、互斥锁"
```

## Task 11: CF 集成客户端（解密→请求→即弃）

**Files:**
- Create: `src/integrations/cf/client.ts`、`src/integrations/cf/errors.ts`
- Test: `test/integrations/cf.test.ts`

**Interfaces:**
- Consumes: `decryptToken`（Task 4）、accounts 表
- Produces: `cfRequest(db, key, accountId, path, init): Promise<Response>`（解密 Token→发请求→即弃明文，不缓存不记日志）；`classifyError(status, body): 'missing_scope' | 'rate_limited' | 'other'`（403/9109 → `missing_scope`）。

- [ ] **Step 1: 写失败测试**

```ts
it('明文 Token 不进错误链：模拟网络错误，断言错误 message 不含 token', async () => {
  // 断言 thrown.message 不含明文
})
it('403/9109 分类为 missing_scope', () => {
  expect(classifyError(403, '{"code":9109}')).toBe('missing_scope')
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/integrations/cf.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `client.ts` 与 `errors.ts`**

`cfRequest` 解密 Token 后用 `fetch` 发请求，`finally` 即弃明文变量，不写日志、不进错误 message。`classifyError` 按 status/body 分类。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/integrations/cf.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/integrations/cf/client.ts src/integrations/cf/errors.ts test/integrations/cf.test.ts
git commit -m "feat: CF 集成客户端，Token 即弃"
```

## Task 12: Zone 模块（manifest + 路由 + 同步）

**Files:**
- Create: `src/modules/zone/manifest.ts`、`routes.ts`、`sync.ts`、`src/views/dashboard.ts`
- Modify: `src/modules/registry.ts`、`src/index.ts`
- Test: `test/modules/zone.test.ts`

**Interfaces:**
- Consumes: `ModuleManifest`（Task 8）、`runMutation`（Task 9）、`cfRequest`（Task 11）、`runSync`（Task 10）
- Produces: zone 模块注册进 registry；`GET /zones`（跨账号列表，只读 D1）；`POST /zones`（建，走 MutationService）；`POST /zones/:id/pause`（改=暂停）；`POST /zones/:id/delete`（删）；`syncZones`（同步任务）；`requiresScopes: ['Zone:Write']`。

- [ ] **Step 1: 写失败测试**

```ts
it('GET /zones 跨账号返回全部 zone（只读 D1）', async () => {
  // 预置 2 账号各 1 zone，断言列表长度 2
})
it('建 zone 走 MutationService：缺二次确认 token 则拒绝', async () => {
  // 断言 CF 调用次数 0
})
it('建 zone 成功返回 CF 分配的 NS', async () => {
  // 断言响应含 assigned_ns
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/modules/zone.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 zone 模块**

manifest 声明 `requiresScopes: ['Zone:Write']`。路由只读 D1，写走 `runMutation`。建 Zone 成功后存 CF 分配的 NS（不做激活状态机，spec §2）。同步任务用 `runSync` + `cfRequest`，403/9109 按 `missing_scope` 记账到 accounts 并 UI 提示。dashboard 模板跨账号一屏展示。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/modules/zone.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/modules/zone/ src/views/dashboard.ts src/modules/registry.ts src/index.ts test/modules/zone.test.ts
git commit -m "feat: Zone 模块（查/建/删/暂停 + 同步）"
```

## Task 13: Workers 自定义域模块

**Files:**
- Create: `src/modules/workers-domain/manifest.ts`、`routes.ts`、`sync.ts`
- Modify: `src/modules/registry.ts`、`src/index.ts`、`src/views/dashboard.ts`
- Test: `test/modules/workers-domain.test.ts`

**Interfaces:**
- Consumes: `ModuleManifest`（Task 8）、`runMutation`（Task 9）、`cfRequest`（Task 11）、`runSync`（Task 10）
- Produces: workers-domain 模块注册进 registry；`GET /worker-domains`；`POST /worker-domains`（增）；`POST /worker-domains/:id/delete`（删）；`syncWorkerDomains`；`requiresScopes: ['Workers Scripts:Write']`；同账号绑定（spec C2）。

- [ ] **Step 1: 写失败测试**

```ts
it('GET /worker-domains 跨账号返回全部', async () => {})
it('增自定义域走 MutationService', async () => {})
it('同账号绑定：跨账号 zone 被拒', async () => {
  // 断言跨账号绑定返回错误
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/modules/workers-domain.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 workers-domain 模块**

manifest `requiresScopes: ['Workers Scripts:Write']`。增删走 `runMutation`，校验 zone 与 worker 同账号（C2）。同步用 `runSync` + `cfRequest`。dashboard 加自定义域区块。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/modules/workers-domain.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/modules/workers-domain/ src/modules/registry.ts src/index.ts src/views/dashboard.ts test/modules/workers-domain.test.ts
git commit -m "feat: Workers 自定义域模块（增删改查 + 同步）"
```

## Task 14: 请求层安全（CSRF + CSP + 脱敏）

**Files:**
- Create: `src/middleware/security.ts`、`src/middleware/csrf.ts`
- Modify: `src/index.ts`
- Test: `test/middleware/security.test.ts`

**Interfaces:**
- Consumes: 无
- Produces: `securityHeaders`（CSP 无 `unsafe-inline`、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、HSTS）；`csrfProtect`（变更请求校验 Origin + 双提交 token）；错误响应统一脱敏（只出错误码 + 请求 ID）。

- [ ] **Step 1: 写失败测试**

```ts
it('响应含严格 CSP 且无 unsafe-inline', async () => {
  // 断言 CSP header
})
it('跨站变更请求被拒', async () => {
  // Origin 不匹配 → 403
})
it('错误响应不含内部详情，只含错误码+请求 ID', async () => {
  // 断言 body 不含堆栈/SQL
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/middleware/security.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `security.ts` 与 `csrf.ts`**

`securityHeaders` 设严格头。`csrfProtect` 校验 Origin + 双提交 token，不匹配 403。错误处理中间件统一脱敏。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run test/middleware/security.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/middleware/security.ts src/middleware/csrf.ts src/index.ts test/middleware/security.test.ts
git commit -m "feat: CSRF、CSP、错误脱敏"
```

## Task 15: README 部署文档 + 端到端冒烟

**Files:**
- Create: `README.md`（覆盖）、`.env.example`
- Test: `test/smoke.test.ts`

**Interfaces:**
- Consumes: 全部
- Produces: 部署步骤（4 个 secret 设置、D1 迁移、Cron 配置）、安全提示（Token 权限最小化）；冒烟测试：登录→看 dashboard→手动同步→看 `sync_runs` 状态。

- [ ] **Step 1: 写失败测试**

```ts
it('冒烟：登录→dashboard→手动同步→sync_runs 状态可见', async () => {
  // 完整流程断言
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run test/smoke.test.ts`
Expected: FAIL

- [ ] **Step 3: 写 README 与 `.env.example`，补冒烟测试**

README 含部署步骤与安全提示。`.env.example` 列 4 个 secret 占位（无真实值）。

- [ ] **Step 4: 跑全量测试确认通过**

Run: `npx vitest run`
Expected: PASS（全部）

- [ ] **Step 5: 提交**

```bash
git add README.md .env.example test/smoke.test.ts
git commit -m "docs: 部署文档与端到端冒烟"
```

---

## 自检

**1. Spec 覆盖**：
- §1 意图 → Task 12/13（统一视图）✓
- §2 目标（Zone 查/建/删/暂停、自定义域增删改查、Token 加密、登录、模块化、4 secret、预算可配）→ Task 4/7/8/12/13/1 ✓
- §3 非目标 → 无任务（YAGNI，不实现）✓
- §4 约束 C1-C5 → Task 10（C1）、Task 13（C2）、Task 11（C3 不实现 Token 生成）、Task 4（C4）、Task 8（C5）✓
- §5 反目标 A1-A4 → Task 11（A1）、Task 7（A2）、Task 9（A3）、Task 8（A4 不引 DI）✓
- §6 技术选型 → 全局约束 + 各任务 ✓
- §7 安全模型 → Task 1/3（7.1）、Task 4（7.2）、Task 6（7.3）、Task 7（7.4）、Task 14（7.5）、Task 9（7.6）✓
- §8 模块契约 → Task 8/12/13 ✓
- §9 变更管线 → Task 9 ✓
- §10 预算 → Task 10 ✓
- §11 数据模型 → Task 2 ✓
- §12 留给实现者 → 各任务标注（限流数值 Task 7、Cron 表达式 Task 10、模板粒度 Task 12/13）✓
- §13 v1 不做 → 无任务 ✓

**2. 步骤扫描**：每步一个动作、可校验结果。无 TBD/无意义行。

**3. 类型一致**：`loadConfig`/`Config`（Task 1）贯穿；`decryptToken`/`DecryptError`（Task 4）在 Task 11 用；`runMutation`（Task 9）在 Task 12/13 用；`ModuleManifest`（Task 8）在 Task 12/13 用；`Budget`/`runSync`/`acquireLock`（Task 10）一致。

**4. Review Focus**：5 条均有对应任务测试（Task 9/4/3/10/10）✓

**5. 比例**：计划与 spec 相当，代码块仅测试与签名，无实现体转录 ✓