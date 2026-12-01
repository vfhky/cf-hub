<!-- markdownlint-disable-file MD033 MD045 -->
# cf-hub - 跨账号 Cloudflare 管理控制台

<p align="center">
  <a href="https://github.com/vfhky/cf-hub/actions/workflows/deploy.yml" target="_blank">
    <img alt="CI" src="https://img.shields.io/github/actions/workflow/status/vfhky/cf-hub/deploy.yml?label=CI">
  </a>
  <a href="https://github.com/vfhky/cf-hub/blob/main/LICENSE" target="_blank">
    <img alt="MIT License" src="https://img.shields.io/github/license/vfhky/cf-hub">
  </a>
  <a href="https://github.com/vfhky/cf-hub/graphs/contributors" target="_blank">
    <img alt="GitHub contributors" src="https://img.shields.io/github/contributors/vfhky/cf-hub">
  </a>
  <a href="" target="_blank">
    <img alt="GitHub top language" src="https://img.shields.io/github/languages/top/vfhky/cf-hub">
  </a>
  <a href="" target="_blank">
    <img src="https://img.shields.io/github/last-commit/vfhky/cf-hub">
  </a>
</p>

<p align="center">
  <a href="README.md">中文文档</a>
</p>

**一个人运维多个 Cloudflare 账号，把 Zone 与 Workers 自定义域的增删改查收进一张统一视图。**

- **零成本** - 单 Worker + D1 + KV，跑在 Cloudflare 免费档上
- **一屏看全** - 所有账号的 Zone 与自定义域同页展示，不用在 4 个 Dashboard 之间来回切
- **读缓存不打 API** - 页面只读 D1，列全部账号的 Zone 消耗 0 次 Cloudflare API
- **写操作收口** - 二次确认 → CF 调用 → 变更 + 审计同一事务，模块碰不到 D1
- **仓库无密钥** - clone 后设 4 个 secret 即可运行，fail-closed，缺一个就拒绝服务

## 部署 - 快速开始

<a href="https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Fvfhky%2Fcf-hub">
  <img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare Workers" height="32">
</a>

一键部署会拉起 Worker 并引导绑定 D1 / KV。部署完成后仍需设置 4 个 secret 并跑一次迁移：

```bash
git clone https://github.com/vfhky/cf-hub && cd cf-hub
npm ci
cp .env.example .dev.vars      # 填成自己的随机值
npx wrangler d1 create cf-hub  # 把返回的 id 填进 wrangler.toml
npx wrangler kv namespace create RATE_LIMIT   # 同上
npx wrangler d1 migrations apply cf-hub --remote
npx wrangler secret bulk .dev.vars && rm .dev.vars
npx wrangler deploy
```

也可以用 GitHub Actions 部署（测试 → 类型检查 → 迁移 → 部署，红灯拦住发布），见下文「部署方式」。

<details open>
<summary>目录（点击收缩/展开）</summary>

- [核心功能](#核心功能)
  - [Zone](#zone)
  - [Workers 自定义域](#workers-自定义域)
  - [写管线与审计](#写管线与审计)
  - [后台同步](#后台同步)
  - [登录与会话](#登录与会话)
- [技术架构](#技术架构)
  - [系统架构](#系统架构)
  - [技术栈](#技术栈)
  - [主要组件](#主要组件)
- [部署方式](#部署方式)
- [配置](#配置)
- [安全](#安全)
- [开发](#开发)
- [许可](#许可)

</details>

## 核心功能

<details open>
<summary>核心功能详情（点击收缩/展开）</summary>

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

- [x] 用户名 + 密码，PBKDF2-SHA256 600k 迭代，常数时间比较
- [x] 按 IP 限流 + 指数退避
- [x] 会话存 D1，可精确吊销 + 滑动续期
- [x] 登出即吊销

</details>

## 技术架构

<details>
<summary>技术架构详情（点击收缩/展开）</summary>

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

</details>

## 部署方式

两条路径都支持，可同时存在。`wrangler.toml` 提交进仓库且保持有效，两条路径都读它。

### Workers Builds

Cloudflare Dashboard → Workers & Pages → 你的 Worker → Settings → Build → 连接 Git 仓库。

Build command 留空；Deploy command 用 `npx wrangler deploy`，或
`npm test && npm run typecheck && npx wrangler deploy` 把测试设成门禁。
4 个 secret 在 Settings → Variables and Secrets → Add → Secret 逐个加。

### GitHub Actions

`.github/workflows/deploy.yml` 的顺序是 `npm test` → `npm run typecheck` →
`wrangler d1 migrations apply` → `wrangler deploy`，红灯即拦住发布。

需要在仓库 Settings → Secrets and variables → Actions 配两个 secret：

- `CLOUDFLARE_API_TOKEN`：最小权限（Account → D1 → Edit、Workers Scripts → Edit）
- `CLOUDFLARE_ACCOUNT_ID`

4 个应用 secret 不进 GitHub Secrets，用 `wrangler secret bulk` 直接写进 Worker。

## 配置

4 个 secret 一律不进仓库。缺任一即拒绝服务（fail-closed）：Worker 对每个请求先校验配置，
缺 secret 返回 503「配置错误」，不挂路由、不打 CF、不读 D1。

| Secret | 用途 | 泄露后果 |
|---|---|---|
| `SESSION_SECRET` | 会话 Cookie 签名 | 可伪造会话 |
| `TOKEN_ENC_KEY` | 账号 Token 加密（AES-256-GCM，32 字节） | 可解密全部账号 Token |
| `ADMIN_USERNAME` | 登录用户名 | — |
| `ADMIN_PASSWORD_HASH` | 密码 PBKDF2 校验值 | 可离线爆破 |

生成方式见 `.env.example` 注释（`openssl rand -base64 32` 生成随机值）。
`ADMIN_USERNAME` 为空同样视为配置错误，而不是「放行所有人」。

非密钥配置在 `wrangler.toml`：`SUBREQUEST_BUDGET`（默认 50 免费档，付费部署改 1000，
代码不分叉）与 Cron 表达式。

## 安全

- **仓库内永不出现任何密钥、Token、账号信息。** `.dev.vars`、`.env` 已 gitignore；
  `wrangler.toml` 里只有两个占位 id，不含凭据。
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
cp .env.example .dev.vars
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