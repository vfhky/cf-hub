# cf-hub - 跨账号 Cloudflare 管理控制台

[![CI](https://img.shields.io/github/actions/workflow/status/vfhky/cf-hub/deploy.yml?label=CI)](https://github.com/vfhky/cf-hub/actions/workflows/deploy.yml)
[![MIT License](https://img.shields.io/github/license/vfhky/cf-hub)](LICENSE)
[![contributors](https://img.shields.io/github/contributors/vfhky/cf-hub)](https://github.com/vfhky/cf-hub/graphs/contributors)
[![top language](https://img.shields.io/github/languages/top/vfhky/cf-hub)](https://github.com/vfhky/cf-hub)
[![last commit](https://img.shields.io/github/last-commit/vfhky/cf-hub)](https://github.com/vfhky/cf-hub/commits/main)

**一个人运维多个 Cloudflare 账号，把 Zone 与 Workers 自定义域的增删改查收进一张统一视图。**

- **单 Worker 部署** - 一个 Worker + D1 + KV 承载全部；当前 PBKDF2 缺省10k迭代，免费档 CPU 尚未线上验证
- **一屏看全** - 所有账号的 Zone 与自定义域同页展示，不用在 4 个 Dashboard 之间来回切
- **读缓存不打 API** - 页面只读 D1，列全部账号的 Zone 消耗 0 次 Cloudflare API
- **写操作收口** - 会话绑定 CSRF 双提交 → CF 调用 → 本地变更 + 审计同一事务
- **仓库无密钥** - 统一脚本发布，只需设1个应用 secret（口令 ≥32 字符），缺失即拒绝服务；部署按钮尚未验收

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
- [x] 暂停（`paused` 与 CF 生命周期 `status` 分开保存）
- [x] 删除

### Workers 自定义域

- [x] 跨账号列表
- [x] 增 / 删
- [x] 增时校验 Zone 与 Worker 同账号——平台不允许跨账号绑定，绑错了直接拒
- [x] 保存 CF Domain ID，删除按账号 + Domain ID 调用；旧行缺 ID 时须先同步，不以 hostname 顶替
- 自定义域状态来自 CF `enabled`，显示 `enabled` / `disabled` / `unknown`，不伪造证书或域名状态

### 写管线与审计

- [x] 账号/Zone/Workers 自定义域业务写操作走 `MutationService`：会话绑定 CSRF 校验 → CF 调用 → 本地变更与审计同事务 → 缓存失效
- [x] 缺失、错误或自选 Cookie + 表单值不能放行，拒绝先于业务 CF 调用
- [x] D1 变更与审计同事务，但 CF HTTP 不可回滚；CF 已应用而 D1 提交失败时尽力补记 `failed`，不承诺跨系统原子性
- [x] 追加写审计表：时间、`jti`、账号、动作、目标、结果、请求 ID

确认 token 使用独立 HMAC 用途并绑定有效会话的 `jti`/`iat`，不新增 secret。
同一签发身份重复 GET 与多标签页值稳定；表单 = Cookie = 当前会话服务端期望值才允许业务 apply。
根 Cookie 为 `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=600`，同时清理旧 `/zones`、`/worker-domains` 同名 Cookie；重复 Cookie 不依赖头顺序。
600秒是浏览器 Cookie 生命周期，不是服务端一次性授权期限；凭据可复用，不构成再认证或独立二次授权。
会话续期后旧表单明确拒绝，刷新 GET 获取新凭据后重试。初始化、登录、登出与缓存同步遵循各自的认证/Origin及事务契约，不强加业务确认管线。
资源模块仅接收只读查询、不可执行的 SQL 描述以及 CF/写管线/调度服务闭包，不持有裸 D1 绑定、真实 prepared statement 或加密密钥。
`prepare().bind()` 只构造待提交描述，真实编译与提交由 mutation/sync-cache 服务承担；读取入口仅允许无分号的单条 `SELECT`。
这是正常模块代码的能力与职责边界，不是针对恶意模块代码的安全沙箱；不能防止故意读取 Hono 环境或使用不安全类型转换旁路。

### 后台同步

- [x] 手动「同步」按钮走 `ctx.waitUntil()` 立即返回「已排队」
- [x] Cron 定时为注册模块保鲜；优先恢复 `partial` 或中断的 `running` 轮次，没有活动轮次才新建
- [x] 每次 fetch/scheduled 共用 CF HTTP 预算（`SUBREQUEST_BUDGET`）和独立 D1 调用预算（`D1_QUERY_BUDGET`），默认均为50
- [x] 拥有者租约全局互斥，已有有效租约时提示「同步进行中」；过期可接管，旧拥有者不能提交或释放新锁
- [x] 版本化游标保留稳定账号快照与页位置；缓存、已见集合与游标同事务提交，失败页可重放
- [x] Zone 完整分页成功才对账删除该账号未见资源；Workers Domains 按公开 SinglePage 契约读取，不编造分页参数

`waitUntil()` 不是持久队列：响应后的运行窗口有限，恢复靠 D1 的最后已提交游标及 Cron。
租约15分钟到期，页提交时续租；运行中断后不以历史 `running` 审计行充当永久锁。
账号删除后跳过该账号，新账号下一轮纳入；旧数字或无效 JSON 游标保守从第一页重启。

- `ok`：本轮账号快照完整成功；不代表资源列表是 Cloudflare 的跨请求强一致时间点快照。
- `partial`：额度不足、网络/429、畸形或显式不完整响应、本地事务失败，保留最后已提交位置，Cron 续跑，不删除未见缓存。
- `failed`：权限不足或凭据被拒，本轮不宣称完整成功；失败账号不执行删除对账，后续 Cron 可新建轮次重新验证。

D1 页落库使用 batch，一次 batch 按一次绑定调用扣额度，每条语句最多100个绑定参数；为启动、锁与终态预留额度。
Zone 页最多50条资源；Workers SinglePage 用 JSON 集合语句保持 batch 语句数固定，仍受 D1 绑定值/SQL时限和 Worker 内存约束。
超大或失败响应保留 `partial`，不承诺无限资源一轮成功。历史终态已见集合每次最多清理500行，活动轮次保留恢复事实。

### 登录与会话

- [x] 用户名 + 密码，PBKDF2-SHA256 10k 迭代（管理员口令 ≥32 字符），常数时间比较
- [x] 按 IP 限流：D1 原子累计，5次失败后封禁60秒，截止后再次失败指数退避，最高3600秒
- [x] 会话存 D1，可精确吊销 + 滑动续期；条件更新保证同一旧会话最多一个有效后继
- [x] 登出即吊销；已吊销或续期竞争失败的请求跳转登录，不继续放行

## 技术架构

### 系统架构

- **形态**: 单 Worker 出页面 + API，服务端渲染，无独立前端构建
- **数据库**: Cloudflare D1 作为主库（账号 / 密文 / 缓存 / 审计 / 会话 / 同步游标）
- **限流状态**: D1 原子失败计数与封禁截止；KV 仅缓存已确认的封禁状态，未命中必须查 D1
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
- **模块层**: `src/modules/{zone,workers-domain}`，纯数据 manifest 与 `createRoutes`/`createSync` 工厂分离
- **统一装配**: `src/modules/registry.ts` 的 `MODULE_REGISTRY` 一处登记；入口自动按 manifest 前缀鉴权/挂载，Cron 遍历同一注册表；无可变全局运行时
- **能力适配**: `src/services/module-deps.ts` 持有真实绑定、加密密钥与共享预算，向模块提供服务闭包
- **公共契约**: `src/app-types.ts`、`src/services/cache-types.ts` 集中环境与缓存行类型，页面不反向依赖模块路由类型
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
派生（PBKDF2，盐与校验值落 D1 的 `meta` 表，**密钥本身绝不落盘**）；会话签名密钥由密钥服务在
首次启动时生成并存入 `meta`，管理员凭据由 `/setup` 原子创建，不覆盖已有凭据或轮换会话密钥。
故不再需要 `SESSION_SECRET` / `TOKEN_ENC_KEY` / `ADMIN_USERNAME` /
`ADMIN_PASSWORD_HASH` 四个 secret。

| 配置项 | 类型 | 位置 | 用途 | 泄露 / 缺失后果 |
| --- | --- | --- | --- | --- |
| `TOKEN_PASSPHRASE` | **唯一 secret** | Worker secret（`wrangler secret put`） | 派生账号 Token 的 AES 密钥 | 泄露 = 可解密全部账号 Token；缺失/空/短于 32 字符 = 拒绝服务（fail-closed），每个请求返回 503 |
| `SUBREQUEST_BUDGET` | 非密钥 | `wrangler.toml` 的 `[vars]`（可选） | 每次 fetch/scheduled 的 CF HTTP 请求额度，默认50；后台同步共用，不按模块重置 | 非敏感；设0或非整数拒绝；调高不保证一轮完成或线上CPU可用 |
| `D1_QUERY_BUDGET` | 非密钥 | `wrangler.toml` 的 `[vars]`（可选） | 每次 fetch/scheduled 的 D1 绑定调用额度，默认50；包含启动、鉴权、缓存和状态写入 | 与CF预算独立；设0或非整数拒绝；同步不足时留进度，过小可能无法完成请求启动 |

`TOKEN_PASSPHRASE` 不进仓库，只在派生密钥那一瞬存在，不落盘、不进日志、不进错误链。它**至少需 32 字符**
（10k 迭代下抗暴破靠口令熵），可以是记得住的一句长口令，也可 `openssl rand -base64 32` 随机生成。

**故 D1 泄露 ≠ Token 泄露**：账号 Token 的密文虽在 D1，但解密密钥由口令派生、从不落库——只有
`meta` 里的盐与校验值（非密钥）泄露，没有口令就解不开任何 Token。

> **密钥参数与 CPU 边界**：当前新部署缺省 PBKDF2-SHA256 **10k 迭代**；算法与迭代数保存于
> `meta.encKeyKdf`，盐和校验值保持不变。当前基线只有盐、没有参数的旧库固定按10k兼容，
> 以后修改新部署默认值不会改变已有密文的派生参数。密钥服务按口令摘要、盐和参数缓存；
> 冷路径只派生一次，热路径仍复核校验值。管理员密码 hash 自带迭代数，格式不变。
> 恢复加密数据必须保留原口令、盐、参数与校验值；未知历史迭代数不能猜测或靠重置盐恢复。
> 口令长度不等于随机熵，应使用高熵口令。本地测试没有验证免费档 CPU，不能用 wall time
> 或10k这个数值保证线上可用。
- **登录限流**：失败历史保留24小时，封禁期间（包括已经开始校验、随后遇到封禁的并发失败）不再累计或延长截止时间；截止后再次失败继续退避，成功登录清理该 IP 的 D1 状态并尽力删除 KV 缓存。KV 只缓存封禁截止时间，不缓存“允许登录”；未命中或故障必须查 D1，缓存写失败不让登录变成500。KV 最终一致，残留的有效封禁缓存可能保守拒绝到截止时间。过期历史只由 Cron 每次最多清理100行，不在普通请求上清理。


首次部署访问 `/setup` 创建管理员凭据（写入 `meta`），之后登录页可用。可选非密钥配置
`SUBREQUEST_BUDGET` / `D1_QUERY_BUDGET` 与 Cron 表达式在 `wrangler.toml` 配置，预算默认值集中在 `src/config.ts`。

### 初始化边界与异常恢复

- 尚未初始化时，**首个成功提交者**创建管理员；应用不会验证该操作者是否为部署者。应先通过可靠的访问隔离完成初始化，再公开访问；“部署后及时点击”不能替代访问控制。应用不自动配置外部访问控制，也不要求在浏览器中输入 `TOKEN_PASSPHRASE`。
- D1 在一条条件写入中同时创建用户名与密码 hash；两个请求都已通过初始化检查时，也只允许一个创建成功。完成后 `/setup` 命名空间继续跳转 `/login`，不覆盖管理员或会话签名密钥。
- 若旧库仅有 `adminUsername` 或 `adminPasswordHash` 一行，视为异常半初始化，向导返回固定服务错误，不静默覆盖或补建。恢复前隔离访问并备份 D1，核对原管理员凭据及 `meta`、`sessions` 状态，再由部署者决定恢复完整匹配的凭据或进行明确授权的管理员重建；不要删除整库或重置加密盐来解决此问题。
- `meta.sessionSecret` 是认证秘密，不是普通非密钥配置。D1 读取泄露若同时暴露签名密钥与有效会话行，可能使对应会话被伪造；账号 Token 加密密钥不落 D1，不能据此宣称 D1 泄露没有认证风险。

## 安全

- **仓库内永不出现任何密钥、Token、账号信息。** `.dev.vars`、`.env` 已 gitignore；
  `wrangler.toml` 只提交显式占位 ID；统一发布入口生成的真实资源 ID 保留本地，不提交公共仓库。
- **Token 明文只存在于发 CF 请求那一瞬间**：`integrations/cf` 解密 → 发请求 → 即弃，
  不落盘、不进日志、不进错误链、不回显。`CfError` 刻意不带 `cause`，
  底层 fetch 错误没法顺着错误链把请求头带出来。
- **Token 权限最小化（重要）**：每个账号的 CF API Token 只授予本控制台用得到的最小权限集，
  不要复用有全局权限的 Token：
  - Zone 读 + 建/暂停/删：`Zone:Read` + `Zone:Write`
  - Workers 自定义域读：`Workers Metadata Read-Only`（列表接口也接受更高权限）；增/删：`Workers Scripts Write`。应按所用端点选择等价的最小授权，不把一次读成功当作写权限证明
  - **不要**给 `API Tokens Write`——本控制台不生成 Token，给了只是扩大泄露面
  - 按账号建独立 Token，泄露时只轮换一个账号
- **CF API 契约**：建账号先通过确认，再用目标 `account.id` 的 Zone 列表请求验证 Token；空列表只证明该请求成功，不证明目标账号全部读写权限。Zone 创建显式传 `account.id`，列表按目标账号过滤；响应带账号字段时必须匹配。Workers Domain 使用 `hostname` / `service` / `zone_id`，保存返回的 `id`。HTTP 成功还须 `success: true`、有效 `result` 与资源字段，坏响应不写成功资源或成功审计。
- **CF 请求预算**：一个 fetch/scheduled 调用及其后台工作共享同一 `Budget`，新账号验证也计入；每次网络请求前扣减，超额拒绝，禁止自动重定向。D1 调用单独用 `D1_QUERY_BUDGET` 统计；两者不是线上 CPU、读写计费或平台所有子请求成本的完整预算。
- **能力记账**：权限标签集中在 `src/integrations/cf/scopes.ts`，按本次读/写调用分别记录推断；读成功不清除写失败，缺标记或空列表不等于全面权限验证。标签不是 Cloudflare 权限组 ID。
- **请求层**：变更请求校验 Origin；业务写操作另校验会话绑定 CSRF 双提交；严格 CSP（无 `unsafe-inline`）、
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