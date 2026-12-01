# cf-hub

跨账号 Cloudflare 管理控制台。单 Worker、服务端渲染、自部署、开源，仓库里没有任何密钥。

一个人运维多个 Cloudflare 账号，日常最高频的操作是 Zone 与 Workers 自定义域的增删改查。
cf-hub 把它们收进一张统一视图：所有账号的 Zone 与自定义域一屏看全，增删改走同一条带二次确认
与审计的写管线。

设计文档见 `docs/superpowers/specs/2026-12-01-cf-multi-account-console-design.md`，
实施计划见 `docs/superpowers/plans/2026-12-01-cf-hub-implementation.md`。

## 技术栈

TypeScript + Hono + D1 + KV + WebCrypto。服务端渲染，无独立前端构建。
D1 裸 prepared statement，不引 ORM。测试跑在真实 workerd 里（Miniflare 本地模拟 + 真 D1）。

## 功能

- **Zone**：跨账号列表、建 Zone（建完只显示 CF 分配的 NS，不做激活状态机）、暂停、删除。
- **Workers 自定义域**：跨账号列表、增、删；增时校验 Zone 与 Worker 同账号（平台不允许跨账号绑定）。
- **统一写管线**：所有写操作走 `MutationService`——二次确认 → CF 调用 → D1 事务写变更 + 审计 → 失效缓存。
  模块不直接写 D1。
- **后台同步**：手动「同步」按钮走 `ctx.waitUntil()` 立即返回「已排队」；Cron 定时续跑。
  受 `SUBREQUEST_BUDGET` 约束，耗尽标 `partial` 留游标，下轮续跑。
- **登录**：用户名 + 密码（PBKDF2-SHA256，600k 迭代），按 IP 限流 + 指数退避，D1 存会话（可精确吊销 + 滑动续期）。

## 部署

两条路径任选其一，**都受支持、可同时存在**（仓库里的 `wrangler.toml` 是提交进仓库的，
Workers Builds 直接读它；GitHub Actions 也读它）。

共同前置：一个 Cloudflare 账号、Node 22、`npm ci`。

### 0. 建 D1 与 KV，填进 `wrangler.toml`

```bash
npx wrangler d1 create cf-hub
npx wrangler kv namespace create RATE_LIMIT
```

把两条命令返回的 id 填进 `wrangler.toml` 的两个占位值：

- `[[d1_databases]].database_id`（当前是 `00000000-0000-0000-0000-000000000000`）
- `[[kv_namespaces]].id`（当前是 `00000000000000000000000000000000`）

占位 id 不能直接用——必须换成你自己 `wrangler d1 create` / `wrangler kv namespace create`
的输出。`wrangler.toml` 其余内容（`main`、`compatibility_date`、`[vars]` 的
`SUBREQUEST_BUDGET`、`[triggers]` 的 Cron）不用改。

### 1. 设 4 个 secret

四个 secret 一律不进仓库（本地开发放 `.dev.vars`，已在 `.gitignore` 里；线上用
`wrangler secret put`）：

| Secret | 用途 | 泄露后果 |
|---|---|---|
| `SESSION_SECRET` | 会话 Cookie 签名 | 可伪造会话 |
| `TOKEN_ENC_KEY` | 账号 Token 加密（AES-256-GCM，32 字节） | 可解密全部账号 Token |
| `ADMIN_USERNAME` | 登录用户名 | — |
| `ADMIN_PASSWORD_HASH` | 密码 PBKDF2 校验值 | 可离线爆破 |

缺任一即拒绝服务（fail-closed）：Worker 对每个请求先校验配置，缺 secret 返回 503
「配置错误」，不挂路由、不打 CF、不读 D1。`ADMIN_USERNAME` 为空同样视为配置错误，
而不是「放行所有人」。

生成方式见 `.env.example` 的注释（`openssl rand -base64 32` 生成随机值；
`hashPassword` 生成 `ADMIN_PASSWORD_HASH`）。

### 2. 应用 D1 迁移

```bash
npx wrangler d1 migrations apply cf-hub --remote
```

迁移文件在 `migrations/`，只含 DDL，不含任何密钥。Worker 起来时表必须已存在。

### 路径 A：Workers Builds（Cloudflare 原生 Git 集成）

1. Cloudflare Dashboard → Workers & Pages → 你的 Worker → Settings → Build →
   连接 Git 仓库。
2. Build command 留空即可（无需构建步骤）；Deploy command 用：

   ```bash
   npx wrangler deploy
   ```

   若要在部署前跑测试与类型检查（推荐），Deploy command 用：

   ```bash
   npm test && npm run typecheck && npx wrangler deploy
   ```

   D1 迁移在 Dashboard 里连一次 Git 后手工跑一次（见上文第 2 步），或在 Build 的
   Deploy command 前加 `npx wrangler d1 migrations apply cf-hub --remote`。
3. 4 个 secret 在 Dashboard → 你的 Worker → Settings → Variables and Secrets →
   Add → Secret 逐个加（`wrangler secret put <NAME>` 的等价 UI）。

`wrangler.toml` 必须保持提交进仓库、保持有效：Workers Builds 从仓库读它。

### 路径 B：GitHub Actions

`.github/workflows/deploy.yml` 的顺序是 `npm test` → `npm run typecheck` →
`wrangler d1 migrations apply` → `wrangler deploy`：红灯即拦住发布。

需要在仓库 Settings → Secrets and variables → Actions 配两个 secret：

- `CLOUDFLARE_API_TOKEN`：建议最小权限（Account → D1 → Edit、Workers Scripts → Edit）
- `CLOUDFLARE_ACCOUNT_ID`

4 个应用 secret 不进 GitHub Secrets，而是用 `wrangler secret bulk` 直接写进 Worker
（一次性，本地执行；文件用完即删）：

```bash
npx wrangler secret bulk .dev.vars      # .dev.vars 里是那 4 个 secret
rm .dev.vars
```

`wrangler secret bulk` 读 `.dev.vars` 的 `KEY=VALUE` 行写进 Worker 的 secret 绑定，
值不进仓库、不进 CI 日志。

### 本地开发

```bash
npm ci
cp .env.example .dev.vars     # 填成自己的随机值
npx wrangler d1 migrations apply cf-hub --local
npm run dev
```

`npm test` 跑全量测试（真 workerd + 真 D1，离线，不需要任何 CF 凭据）；
`npm run typecheck` 同时检查 `src/` 与 `test/`。

## 安全

- **仓库内永不出现任何密钥、Token、账号信息。** `.dev.vars`、`.env` 已 gitignore；
  `wrangler.toml` 里只有两个占位 id，不含凭据。
- **Token 明文只存在于发 CF 请求那一瞬间**：`integrations/cf` 解密 → 发请求 → 即弃，
  不落盘、不进日志、不进错误链、不回显。响应体里不含明文/密文/nonce/配置值。
- **Token 权限最小化（重要）**：每个账号的 CF API Token 只授予本控制台用得到的最小权限集，
  不要复用有全局权限的 Token：
  - Zone 读 + 建/暂停/删：`Zone:Read` + `Zone:Write`（Account 级或 Zone 级均可，
    但只圈定本实例要管的 Zone）。
  - Workers 自定义域：`Workers Scripts:Read` + `Workers Scripts:Write`。
  - **不要**给 `API Tokens Write`——本控制台不生成 Token（v1 明确不做），
    给了只是扩大泄露面。
  - 建议按账号建独立 Token，泄露时只轮换一个账号。
- **请求层**：所有变更请求校验 Origin 与 CSRF token（双提交）；严格 CSP（无 `unsafe-inline`）、
  `X-Frame-Options: DENY`、HSTS；错误响应统一脱敏（只出错误码与请求 ID）。
- **审计**：追加写 `audit` 表（时间、`jti`、账号、动作、目标、结果、请求 ID），
  不记 Token 明文、不记 Cookie、不记密码。
- **fail-closed**：缺任一必需 secret 即拒绝服务，绝不默认放行。

## 测试

```bash
npm test            # 全量（真 workerd + 真 D1）
npm run typecheck   # src/ + test/
```

测试完全离线：CF 出口用 `vi.stubGlobal('fetch')` 替身，D1/KV 是 Miniflare 本地绑定
（`remoteBindings: false`）。`test/smoke.test.ts` 是端到端冒烟：登录 → 页面 → 手动同步
→ `sync_runs` 终态可见。

## 许可

MIT，见根目录的 `LICENSE`（与 `package.json` 的 `license` 字段一致）。
