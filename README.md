# cf-hub - 跨账号 Cloudflare 管理控制台

[![CI](https://img.shields.io/github/actions/workflow/status/vfhky/cf-hub/deploy.yml?label=CI)](https://github.com/vfhky/cf-hub/actions/workflows/deploy.yml)
[![MIT License](https://img.shields.io/github/license/vfhky/cf-hub)](LICENSE)
[![contributors](https://img.shields.io/github/contributors/vfhky/cf-hub)](https://github.com/vfhky/cf-hub/graphs/contributors)
[![top language](https://img.shields.io/github/languages/top/vfhky/cf-hub)](https://github.com/vfhky/cf-hub)
[![last commit](https://img.shields.io/github/last-commit/vfhky/cf-hub)](https://github.com/vfhky/cf-hub/commits/main)

**一个人运维多个 Cloudflare 账号，把 Zone 与 Workers 自定义域的增删改查收进一张统一视图。**

- **单 Worker 部署** - 一个 Worker + D1 + KV 承载全部；PBKDF2 10k 迭代 + 口令 ≥32 字符，免费档（~10 ms CPU）即可用
- **一屏看全** - 所有账号的 Zone 与自定义域同页展示，不用在 4 个 Dashboard 之间来回切
- **读缓存不打 API** - 页面只读 D1，列全部账号的 Zone 消耗 0 次 Cloudflare API
- **写操作收口** - 二次确认 → CF 调用 → 变更 + 审计同一事务，模块碰不到 D1
- **仓库无密钥** - 一键按钮部署（或 `npm run setup`），只需设 1 个 secret（口令 ≥32 字符），fail-closed，缺了就拒绝服务

## 目录

- [核心功能](#核心功能)
- [技术架构](#技术架构)
- [快速开始](#快速开始)
- [部署方式](#部署方式)
- [配置](#配置)
- [安全](#安全)
- [开发](#开发)
- [许可](#许可)

## 核心功能

### Zone

- [x] 跨账号列表，一屏看到全部账号的 Zone
- [x] 建 Zone，建完只显示 CF 分配的 NS，激活由 CF 侧自行完成（不做激活状态机）
- [x] 暂停 / 计划切换
- [x] 删除

### Workers 自定义域

- [x] 跨账号列表
- [x] 增 / 删
- [x] 增时校验 Zone 与 Worker 同账号——平台不允许跨账号绑定，绑错了直接拒

### 写管线与审计

- [x] 所有写操作走 `MutationService`：二次确认 → CF 调用 → 写审计 → 失效缓存
- [x] 变更与审计在同一个 D1 事务里，杜绝「改了但没记」
- [x] 模块不直接写 D1，二次确认与审计在结构上无法被单个模块绕过
- [x] 追加写审计表：时间、`jti`、账号、动作、目标、结果、请求 ID

### 后台同步

- [x] 手动「同步」按钮走 `ctx.waitUntil()` 立即返回「已排队」
- [x] Cron 定时起跑，读同一份游标续跑
- [x] subrequest 预算受控（`SUBREQUEST_BUDGET`，默认 50），耗尽标 `partial` 留游标
- [x] 同步任务全局互斥，已有任务在跑时提示「同步进行中」

### 登录与会话

- [x] 用户名 + 密码，PBKDF2-SHA256 10k 迭代（管理员口令 ≥32 字符），常数时间比较
- [x] 按 IP 限流 + 指数退避
- [x] 会话存 D1，可精确吊销 + 滑动续期
- [x] 登出即吊销

## 技术架构

### 系统架构

- **形态**: 单 Worker 出页面 + API，服务端渲染，无独立前端构建
- **数据库**: Cloudflare D1 作为主库（账号 / 密文 / 缓存 / 审计 / 会话 / 同步游标）
- **限流计数**: Cloudflare KV（可丢、最终一致无妨）
- **后台任务**: `ctx.waitUntil()` + Cron Trigger，不引 Queues
- **加密**: WebCrypto AES-256-GCM 落库，HMAC-SHA256 签会话

### 技术栈

- **语言**: TypeScript
- **框架**: Hono（TrieRouter）
- **存储**: Cloudflare D1 + KV
- **加密**: WebCrypto（AES-256-GCM / PBKDF2 / HMAC）
- **测试**: Vitest + Miniflare（真 workerd + 真 D1，完全离线）

### 主要组件

- **Worker**: `src/index.ts`，装配中间件、挂载模块路由、Cron 入口
- **MutationService**: `src/services/mutation.ts`，统一写管线
- **模块层**: `src/modules/{zone,workers-domain}`，声明式 manifest，编译期注册
- **CF 集成**: `src/integrations/cf`，解密 → 请求 → 即弃
- **同步**: `src/sync/`，预算、全局锁、游标续跑

## 快速开始

**一键按钮**，全程不碰命令行、不手工建库建 KV：

1. **点按钮**：点下方「部署方式 → 一键按钮」。
2. **填一页配置**：Cloudflare 的部署配置页会预填仓库名、Worker 名、D1/KV 资源名（都可直接用默认值），
   并让你填 secret `TOKEN_PASSPHRASE`（**至少 32 字符**，可 `openssl rand -base64 32` 生成）。
3. **Save and Deploy**：Cloudflare 自动建 D1 / KV、把真实 id 写回配置、跑 D1 迁移、部署 Worker。
4. **设用户名密码**：浏览器打开 Worker 地址，首次访问跳 `/setup` 设管理员用户名密码，之后用 `/login` 登录。

命令行路径（建库 → 建 KV → 写回 id → 迁移 → 部署）作为备选，适合本地起线上，全程不碰密钥：

```bash
git clone https://github.com/vfhky/cf-hub && cd cf-hub
npm ci
npm run setup          # 自动建 D1/KV、写回 wrangler.toml、跑迁移、部署；最后提示你输口令（≥32 字符）
```

`npm run setup` 跑完会提示你用 `npx wrangler secret put TOKEN_PASSPHRASE` 亲自设口令（脚本绝不自动写）。
Workers Builds / GitHub Actions 两条路径见「部署方式」。

## 部署方式

**一键按钮是唯一不需要预先建资源的路径**；Workers Builds 与 GitHub Actions 作为备选，都要求资源先存在。
`wrangler.toml` 提交进仓库且保持有效，三条路径都读它。无论哪条，应用 secret 都只有 `TOKEN_PASSPHRASE`
这一个（**至少 32 字符**），且**只在你手里**（不进仓库、不进 CI 日志）。

### 一键按钮（推荐）

点下面按钮，在配置页填好口令即可，其余全自动：

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Fvfhky%2Fcf-hub)

按钮会读 `wrangler.toml` 的 binding 声明自动 provision D1 / KV 并写回真实 id，
再跑 `package.json` 的 `deploy` 脚本。该脚本**自己也会幂等建资源**
（`node scripts/setup.mjs --resources-only`），所以即便按钮的 provision 漏建了某个库，
构建仍会把库建出来、把配置里的死 id 改写成真实 id，然后迁移、部署。
部署完成后直接访问 Worker 地址，首次会跳 `/setup`。

> **仓库名已被占用？** 按钮会把源仓库克隆到**你自己的** GitHub 账号。若你账号里已有同名仓库
> （本仓库 owner，或 fork 过本仓库的人），配置页会提示「已存在具有该名称的存储库」——
> 把 Repository name 改一个（如 `cf-hub-app`）即可，其余栏位保持默认。Worker 名与
> `wrangler.toml` 里的 `name` 不一致无妨，Workers Builds 会自动覆盖。

### Workers Builds

Cloudflare Dashboard → Workers & Pages → 你的 Worker → Settings → Build → 连接 Git 仓库。

Build command 留空；Deploy command 用 `npm run deploy`（含迁移），或
`npm test && npm run typecheck && npm run deploy` 把测试设成门禁。
secret 在 Settings → Variables and Secrets → Add → Secret 加 `TOKEN_PASSPHRASE`（至少 32 字符）。

**注意：Workers Builds 不会自动建资源**——它的 bindings 直接取自仓库里的 `wrangler.toml`。
首次用这条路径，必须先在 Dashboard 的 Settings → Bindings 里绑好 D1 与 KV（或本地 `npm run setup` 建好并写回 id），
否则构建会报 `KV namespace ... not found [code: 10041]`。想省掉这一步就用上面的按钮。

### GitHub Actions

`.github/workflows/deploy.yml` 的顺序是 `npm test` → `npm run typecheck` →
建 D1/KV（幂等）→ `wrangler d1 migrations apply` → `wrangler deploy`，红灯即拦住发布。

需要在仓库 Settings → Secrets and variables → Actions 配两个 secret：

- `CLOUDFLARE_API_TOKEN`：最小权限（Account → D1 → Edit、Workers Scripts → Edit）
- `CLOUDFLARE_ACCOUNT_ID`

应用 secret（`TOKEN_PASSPHRASE`）不进 GitHub Secrets，用 `wrangler secret bulk` 直接写进 Worker。

## 配置

配置面已收口到**唯一一个 secret**：`TOKEN_PASSPHRASE`。账号 Token 的加密密钥由口令 + 每部署随机盐
派生（PBKDF2，盐与校验值落 D1 的 `meta` 表，**密钥本身绝不落盘**）；会话密钥、管理员凭据由首次
运行向导 `/setup` 写入 `meta`。故不再需要 `SESSION_SECRET` / `TOKEN_ENC_KEY` / `ADMIN_USERNAME` /
`ADMIN_PASSWORD_HASH` 四个 secret。

| 配置项 | 类型 | 位置 | 用途 | 泄露 / 缺失后果 |
| --- | --- | --- | --- | --- |
| `TOKEN_PASSPHRASE` | **唯一 secret** | Worker secret（`wrangler secret put`） | 派生账号 Token 的 AES 密钥 | 泄露 = 可解密全部账号 Token；缺失/空/短于 32 字符 = 拒绝服务（fail-closed），每个请求返回 503 |
| `SUBREQUEST_BUDGET` | 非密钥 | `wrangler.toml` 的 `[vars]` | 每请求 CF subrequest 上限（默认 50 免费档，付费改 1000，代码不分叉） | 非敏感；设 0 或非整数会被拒（配置错误） |

`TOKEN_PASSPHRASE` 不进仓库，只在派生密钥那一瞬存在，不落盘、不进日志、不进错误链。它**至少需 32 字符**
（10k 迭代下抗暴破靠口令熵），可以是记得住的一句长口令，也可 `openssl rand -base64 32` 随机生成。

**故 D1 泄露 ≠ Token 泄露**：账号 Token 的密文虽在 D1，但解密密钥由口令派生、从不落库——只有
`meta` 里的盐与校验值（非密钥）泄露，没有口令就解不开任何 Token。

> **免费档 CPU 提示**：账号 Token 的 AES 密钥按口令 + 盐派生（PBKDF2-SHA256 **10k 迭代**），单次派生
> 在免费档 ~10 ms CPU 预算内即可完成。缓存未命中（冷启动落到全新 isolate）时连跑**两次**派生（先一次性
> 盐、再部署盐），同 isolate 的热路径命中缓存则 **0 次**派生。**前提是口令 ≥32 字符**——10k 迭代下抗暴破
> 靠口令熵而非迭代数。要更高迭代数（付费档 30 s CPU 上限）调 `src/crypto/token.ts` 的
> `KEY_DERIVATION_ITERATIONS` 一处即可，代码不分叉。

首次部署访问 `/setup` 创建管理员凭据（写入 `meta`），之后登录页可用。非密钥配置（`SUBREQUEST_BUDGET`
与 Cron 表达式）都在 `wrangler.toml`。

## 安全

- **仓库内永不出现任何密钥、Token、账号信息。** `.dev.vars`、`.env` 已 gitignore；
  `wrangler.toml` 里只有两个默认资源 id（真实格式，一键按钮 / `npm run setup` provision 后改写成本账号的真实 id），不含凭据。
- **Token 明文只存在于发 CF 请求那一瞬间**：`integrations/cf` 解密 → 发请求 → 即弃，
  不落盘、不进日志、不进错误链、不回显。`CfError` 刻意不带 `cause`，
  底层 fetch 错误没法顺着错误链把请求头带出来。
- **Token 权限最小化（重要）**：每个账号的 CF API Token 只授予本控制台用得到的最小权限集，
  不要复用有全局权限的 Token：
  - Zone 读 + 建/暂停/删：`Zone:Read` + `Zone:Write`
  - Workers 自定义域：`Workers Scripts:Read` + `Workers Scripts:Write`
  - **不要**给 `API Tokens Write`——本控制台不生成 Token，给了只是扩大泄露面
  - 按账号建独立 Token，泄露时只轮换一个账号
- **请求层**：所有变更请求校验 Origin 与 CSRF token（双提交）；严格 CSP（无 `unsafe-inline`）、
  `X-Frame-Options: DENY`、HSTS；错误响应统一脱敏（只出错误码与请求 ID）。
- **审计**：不记 Token 明文、不记 Cookie、不记密码。
- **fail-closed**：缺任一必需 secret 即拒绝服务，绝不默认放行。

## 开发

```bash
npm ci
cp .dev.vars.example .dev.vars
npx wrangler d1 migrations apply cf-hub --local
npm run dev

npm test            # 全量（真 workerd + 真 D1，离线，不需要任何 CF 凭据）
npm run typecheck   # src/ + test/
```

测试完全离线：CF 出口用 `vi.stubGlobal('fetch')` 替身，D1/KV 是 Miniflare 本地绑定
（`remoteBindings: false`）。`test/smoke.test.ts` 是端到端冒烟：登录 → 页面 → 手动同步
→ `sync_runs` 终态可见。

## 许可

[MIT](LICENSE)