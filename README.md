# cf-hub - 跨账号 Cloudflare 管理控制台

[![CI](https://img.shields.io/github/actions/workflow/status/vfhky/cf-hub/deploy.yml?label=CI)](https://github.com/vfhky/cf-hub/actions/workflows/deploy.yml)
[![MIT License](https://img.shields.io/github/license/vfhky/cf-hub)](LICENSE)
[![contributors](https://img.shields.io/github/contributors/vfhky/cf-hub)](https://github.com/vfhky/cf-hub/graphs/contributors)
[![top language](https://img.shields.io/github/languages/top/vfhky/cf-hub)](https://github.com/vfhky/cf-hub)
[![last commit](https://img.shields.io/github/last-commit/vfhky/cf-hub)](https://github.com/vfhky/cf-hub/commits/main)

**一个人运维多个Cloudflare账号，按账号管理Zone、DNS记录与Workers自定义域。**

- **单 Worker 部署** - 一个 Worker + D1 + KV 承载全部；当前 PBKDF2 缺省10k迭代，免费档 CPU 尚未线上验证
- **分类工作台** - 总览聚合账号缓存数量，Zone、DNS与Workers自定义域分类管理；支持URL账号/Zone上下文及每页50条稳定分页
- **读缓存不打 API** - 普通页面只读 D1，聚合统计与资源列表消耗 0 次 Cloudflare API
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

### 账号工作台

- `/dashboard` 为 D1 聚合总览，仅显示账号概要、资源缓存数量与管理入口，不再内嵌资源创建表单。
- `/accounts` 提供账号列表；`/accounts/:id` 显示该账号的聚合数量、实际状态与资源入口；`/zones/:id?account=...` 显示按复合归属校验的域名详情。
- `/accounts/new`、`/zones/new`、`/worker-domains/new` 提供独立创建表单，不在列表重复内嵌。资源创建须显式选择账号；URL与表单账号不一致时在CF调用前拒绝，成功只跳转服务端确定的账号列表，不接受任意返回URL。
- `/zones`、`/worker-domains` 支持 `account`、`q`、`status`、`page`；`/sync-runs` 和 `/audit` 提供原生GET筛选与分页，游标只展示已验证的进度和固定分类，不回显原始JSON。
- 列表每页50条、稳定复合键排序；筛选值参数绑定。顶栏账号、侧栏链接与分页使用同一 URL 上下文，切换账号清除旧 Zone、记录和页码，不保存上下文 Cookie。
- 公共 SSR 页面壳与三层 CSS tokens 统一明暗主题、侧栏、面包屑、焦点与移动布局。登录、初始化、错误页复用公共文档与样式，不显示工作台导航；本地脚本仅做渐进增强，无 JS 仍可使用原生导航与表单。
- 核心与模块导航均来自已注册清单；总览、账号、域名、DNS、Workers自定义域、同步任务与审计日志构成七类，不维护第二份模块菜单。
- 新布局已在独立本地 Worker/D1/KV 与 Chrome 上完成虚构上游验收，覆盖375/768/1440宽度、明暗主题、原生200%缩放、键盘、CSP及无JS表单实际落库；该结果不等同于真实账号资源覆盖或线上验收。

### Zone

- [x] 跨账号或指定账号的有界列表
- [x] 建 Zone，建完只显示 CF 分配的 NS，激活由 CF 侧自行完成（不做激活状态机）
- [x] 暂停及恢复（`paused` 与 CF 生命周期 `status` 分开保存，响应须匹配目标ID与实际请求状态）
- [x] 删除：独立确认页展示影响，服务端再次核对当前域名名称；不匹配时CF调用为零，操作不可撤销

### DNS 解析

- 已提供按 `(account_id, zone_id, record_id)` 归属的缓存模型；缺失内容保存为NULL，结构化 `data`、高级设置及元信息保留原始JSON，不退化成空文本。
- 单Zone同步每页先用同一凭据读取Zone并严格核对CF账号/Zone ID，再以明确 `page/per_page` 读取DNS；不足两次CF预算不发出第一请求。完整快照才对账该Zone及写入读取成功状态，空快照也保留保鲜资格。
- 共享输入契约限定A/AAAA/CNAME/MX/TXT；名称支持IDN、`@`、相对名及下划线/通配符。带结尾点的Zone外名称拒绝，其余非当前Zone后缀按相对名称处理。
- 编辑请求按官方白名单保留实时记录的 `comment/tags/settings`，A/AAAA另保留 `private_routing`，不提交只读 `meta` 或时间。无法无损表达、平台管理、缺失内容或代理状态不明确的记录只读；不会为开启代理静默清除CNAME高级设置。
- TTL=1表示Auto；30–59秒需套餐支持，最终由CF校验，普通Zone最低60秒。开启代理使用Auto，编辑还须实际 `proxiable` 证据；TXT不擅自裁剪、分片或重写引号。
- `/dns-records?account=...&zone=...` 是单Zone有界缓存列表，支持名称/类型筛选与每页50条稳定分页；未选目标时先选择账号和Zone，不默认第一项。详情、独立新建、编辑、删除确认页均保留归属，无JS可按原生GET表单选择记录类型。
- A/AAAA/CNAME/MX/TXT可确认创建、编辑及删除，编辑不能转换类型；其他类型、平台管理或不能无损表达的记录保持只读，包括删除。写入必须通过会话确认，并重新核对Zone及当前记录；创建至少2次、编辑/删除至少3次CF调用，不足完整预算不发第一请求。
- 只有响应ID、类型、名称、内容、TTL/代理及已提交高级字段通过核对后，才同批更新缓存、版本、操作状态与成功审计。CF已应用但本地失败不反向撤销；失败保留表单意图和请求ID，DNS内容不进审计或日志。
- 页面分别显示未完成同步、进行中/等待续跑、最近失败旧缓存和完整同步后空缓存。读取/写入证据按账号+Zone独立，不把其他Zone或账号级历史探测当作本Zone权限结论。
- **验收边界：本地虚构上游浏览器流程与最终独立代码评审已完成；真实只读验收仅证明当前Token可见资源的一致性，不能据空Zone列表认定原有资源或DNS读取已覆盖。真实账号完整对账仍需确认权限及资源范围，未执行真实DNS业务写入，未验证线上行为。**

### Workers 自定义域

- [x] 跨账号列表
- [x] 增 / 删
- [x] 增时校验 Zone 与 Worker 同账号——平台不允许跨账号绑定，绑错了直接拒
- [x] 保存 CF Domain ID，删除按账号 + Domain ID 调用并核对响应 ID；缺失/错误 ID 不删除缓存或记成功审计，旧行缺 ID 时须先同步，不以 hostname 顶替
- 自定义域状态来自 CF `enabled`，显示 `enabled` / `disabled` / `unknown`，不伪造证书或域名状态

### 写管线与审计

- [x] 账号/Zone/DNS/Workers自定义域业务写操作走 `MutationService`：会话绑定CSRF校验 → CF调用 → 本地变更与审计同事务 → 缓存失效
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

- [x] 手动「同步」通过 `ctx.waitUntil()` 推进；已取得执行资格才显示「已排队」，同作用域退避时显示实际下次可执行时间
- [x] 同步服务按固定 task + global/账号/账号与 Zone 作用域恢复活动轮次；不同目标不混用游标或为绕过等待另建轮次
- [x] Cron 的活动轮次与保鲜目标共同竞争片段；首轮每个可执行任务家族最多一页，剩余预算按作用域最近获得片段的时间轮转
- [x] 每次 fetch/scheduled 共用 CF HTTP 预算（`SUBREQUEST_BUDGET`）和独立 D1 调用预算（`D1_QUERY_BUDGET`），默认均为50
- [x] 拥有者租约全局互斥，已有有效租约时提示「同步进行中」；过期可接管，旧拥有者不能提交或释放新锁
- [x] v2 游标保留稳定账号快照、页位置、累计数量和本轮失败证据；缓存、已见集合、完整性守卫与游标同事务提交
- [x] Zone 完整分页成功只标记当前可见/未见，不删除未见缓存；Workers Domains 按公开 SinglePage 契约读取，不编造分页参数
- [x] 校验页长与可选分页元数据、跨页声明稳定性及累计原始数量与唯一已见数量；重复或矛盾快照不能执行完整对账
- [x] 持久操作状态按模块、账号、读/写隔离，页面只从 D1 显示权限不足、限流、响应校验和本地提交失败

`waitUntil()` 不是持久队列：响应后的运行窗口有限，恢复靠 D1 的最后已提交游标及 Cron。
租约15分钟到期，页提交时续租；运行中断后不以历史 `running` 审计行充当永久锁。
账号删除后跳过该账号，新账号下一轮纳入；旧数字或无效 JSON 游标保守从第一页重启。
同步目标在排队与执行前从 D1 核对归属；partial/running 不长期持有锁，也不阻塞其他目标保鲜。
429、网络失败、无效快照和本地提交失败保存进度与重试截止时间，默认退避60秒，控制参数集中在 `src/config.ts`；不在请求中等待或立即反复请求。
片段时间与页游标同批保存；低预算首轮按任务家族最近执行时间轮转，不让不断新增的目标挤掉其他家族。
默认50次 D1额度下可能无法一轮完成全部账号，后续 Cron 从持久进度继续；增加预算不代表平台所有成本或线上 CPU 已验证。
DNS作用域调度只保鲜已请求且仍存在的目标，完整成功的空Zone也保留资格；不会无目标调用工厂或扫描全部Zone的DNS。手动响应为最复杂的DNS页面预留6次D1只读调用，统一定义在 `src/config.ts`。
有效 v1 保留已完成账号的位置，但未完成多页部分因缺少累计证明而重取当前账号。
Zone 列表只证明凭据当前可见集合：未见旧行显示“可能已删除或权限范围变化，保留旧缓存”，不级联删除关联数据。
只有应用内校验 Cloudflare 删除成功或明确删除本地账号时，才本地删除及级联。

- `ok`：本轮账号快照完整成功；不代表资源列表是 Cloudflare 的跨请求强一致时间点快照。
- `partial`：额度不足、网络/429、本地事务失败保留最后已提交位置；畸形响应、重复或总量/页数变动只重启当前账号的页和已见集合。Cron 续跑，不删除未见 Zone 缓存。
- `failed`：权限不足或凭据被拒时推进到后续账号；健康账号仍可刷新，整轮结束仍保留失败结果，不冒充完整成功。后续 Cron 可新建轮次重新验证。

成功业务变更的资源、成功审计和受影响缓存版本在同一 D1 事务提交，失败不递增版本。
同步在 CF 请求前冻结账号缓存版本，落库前再次读取并在最终 batch 原子断言；普通页不增版本，完整快照提交才递增。
版本变化时拒绝旧页、清理当前作用域的已见集合并重启，不覆盖编辑、不复活删除，也不以旧快照清理刚创建的记录。
重启原因以 `cache_changed` 保存在持久游标，表示“资源已变更，重新同步”，不作为 CF 失败或权限不足记账。
这不构成 CF 与 D1 的跨系统事务；CF 成功但本地失败仍需后续同步对账。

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
- **模块层**: `src/modules/{zone,dns,workers-domain}`，纯数据 manifest 与 `createRoutes`/`createSync` 工厂分离
- **统一装配**: `src/modules/registry.ts` 的 `MODULE_REGISTRY` 一处登记；入口自动按 manifest 前缀鉴权/挂载，Cron 遍历同一注册表；无可变全局运行时
- **能力适配**: `src/services/module-deps.ts` 持有真实绑定、加密密钥与共享预算，向模块提供服务闭包
- **公共契约**: `src/app-types.ts`、`src/services/cache-types.ts` 集中环境与缓存行类型，页面不反向依赖模块路由类型
- **公共工作台**: `src/views/` 集中页面壳、导航、组件、主题与只读历史页面；模块 `views.ts` 只提供自己的资源内容
- **工作台查询**: `src/services/workspace.ts` 集中有界分页、参数绑定与复合归属查询，普通GET不持有CF能力
- **CF 集成**: `src/integrations/cf`，解密 → 请求 → 即弃
- **同步**: `src/sync/`，预算、全局锁、游标续跑

## 快速开始

推荐命令行入口（资源确保 → 写回 ID → 迁移 → 部署）：

```bash
git clone https://github.com/vfhky/cf-hub && cd cf-hub
npm ci
npm test
npm run typecheck
npm run setup
```

`npm run setup` 与 `npm run deploy` 共用 `scripts/setup.mjs` 的同一发布步骤。
需由部署者提供 Cloudflare 登录或部署凭据，并具备 D1、KV、Workers Scripts 的相应 Edit 权限。
脚本只提示人工执行 `npm exec -- wrangler secret put TOKEN_PASSPHRASE` 设置唯一应用 secret（至少32字符），不读取或自动写入口令。
缺 secret 时应用返回503；在可靠访问隔离下完成 `/setup`，再公开访问，不能依赖“及时打开初始化页”。

## 部署方式

`wrangler.toml` 的 `DB` 与 `RATE_LIMIT` 保留显式占位 ID；真实 ID 不提交公共仓库。
标准 TOML 解析器按目标 binding 读取配置，数据库名称来自 `database_name`，不是硬编码项目名。
有效且仍存在的 ID 优先复用，不无条件 create；缺失时只认领精确名称候选或创建资源。
KV 仅接受 `RATE_LIMIT` 或 `<wrangler.name>-RATE_LIMIT`，不认领任意 `*-RATE_LIMIT`；多个候选歧义时停止，不猜测。
写回只改目标 ID 并保留其它块、注释与格式；合法 TOML 若无法唯一定位行式 ID，则拒绝写回并提示手动配置。

迁移按 `DB` 绑定执行，然后部署；若其它数据库名称恰好为 `DB`，会在资源操作前拒绝，避免 Wrangler 顺序匹配到错误数据库。`--resources-only` 只确保资源与写配置，不迁移或部署。
CLI 错误只输出固定步骤错误，不回显原始 stderr、JSON、凭据或错误链；成功也不原样打印 CLI 输出。
部署完成后请在 Cloudflare 控制台查看地址及诊断，脚本不承诺自动配置访问隔离。

### 部署按钮（未验收）

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Fvfhky%2Fcf-hub)

按钮和 Workers Builds 的自动 provision、ID 写回、名称覆盖与权限授权流程尚未线上验证，
不保证“填一页配置即全自动”。如使用按钮，应核对构建是否执行统一 `npm run deploy`，并确认资源权限与应用 secret。

### Workers Builds

Cloudflare Dashboard → Workers & Pages → 你的 Worker → Settings → Build → 连接 Git 仓库。
推荐把 `npm test && npm run typecheck` 作为构建门禁，Deploy command 使用 `npm run deploy`。
该发布入口自身包含资源确保、写配置、迁移与部署；能否创建资源取决于构建凭据，不依赖未经验证的外部自动 provision。
在 Settings → Variables and Secrets 配置 `TOKEN_PASSPHRASE`；初始化前另行做好可靠访问隔离。

### GitHub Actions

`.github/workflows/deploy.yml` 先运行 `npm run typecheck` 与 `npm test`，全部通过才在 main push 调用 `npm run deploy`。
CI 不另抄资源创建、数据库名或迁移步骤。

需要在仓库 Settings → Secrets and variables → Actions 配置：

- `CLOUDFLARE_API_TOKEN`：Account → D1 → Edit、Workers KV Storage → Edit、Workers Scripts → Edit
- `CLOUDFLARE_ACCOUNT_ID`

应用 secret `TOKEN_PASSPHRASE` 不进仓库或 GitHub Secrets，由部署者通过 `wrangler secret put` 人工写入 Worker。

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

首次部署访问 `/setup` 创建管理员凭据（写入 `meta`），之后登录页可用。可选非密钥配置
`SUBREQUEST_BUDGET` / `D1_QUERY_BUDGET` 与 Cron 表达式在 `wrangler.toml` 配置，预算默认值集中在 `src/config.ts`。

### 初始化边界与异常恢复

- 尚未初始化时，**首个成功提交者**创建管理员；应用不会验证该操作者是否为部署者。应先通过可靠的访问隔离完成初始化，再公开访问；“部署后及时点击”不能替代访问控制。应用不自动配置外部访问控制，也不要求在浏览器中输入 `TOKEN_PASSPHRASE`。
- D1 在一条条件写入中同时创建用户名与密码 hash；两个请求都已通过初始化检查时，也只允许一个创建成功。完成后 `/setup` 命名空间继续跳转 `/login`，不覆盖管理员或会话签名密钥。
- 若旧库仅有 `adminUsername` 或 `adminPasswordHash` 一行，视为异常半初始化，向导返回固定服务错误，不静默覆盖或补建。恢复前隔离访问并备份 D1，核对原管理员凭据及 `meta`、`sessions` 状态，再由部署者决定恢复完整匹配的凭据或进行明确授权的管理员重建；不要删除整库或重置加密盐来解决此问题。
- `meta.sessionSecret` 是认证秘密，不是普通非密钥配置。D1 读取泄露若同时暴露签名密钥与有效会话行，可能使对应会话被伪造；账号 Token 加密密钥不落 D1，不能据此宣称 D1 泄露没有认证风险。

## 安全

- **登录限流**：失败历史保留24小时，封禁期间（包括已经开始校验、随后遇到封禁的并发失败）不再累计或延长截止时间；截止后再次失败继续退避，成功登录清理该 IP 的 D1 状态并尽力删除 KV 缓存。KV 只缓存封禁截止时间，不缓存“允许登录”；未命中或故障必须查 D1，缓存写失败不让登录变成500。KV 最终一致，残留的有效封禁缓存可能保守拒绝到截止时间。过期历史只由 Cron 每次最多清理100行，不在普通请求上清理。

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
- **能力记账**：权限标签集中在 `src/integrations/cf/scopes.ts`，按本次读/写调用分别记录推断；读成功不清除写失败，失败调用不更新成功验证时间。持久操作状态只记录有界分类与实际 HTTP 状态（未收到响应记 NULL），不保存响应原文；页面按模块隔离显示，不将网络/限流当成缺权限，也不把缺标记或空列表当成全面权限验证。标签不是 Cloudflare 权限组 ID。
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
npm run typecheck   # 自动cf-typegen，再检查src/ + test/
npm run build       # 仅 Wrangler dry-run，产物写 dist；不进入 setup/deploy 包装
```

### 本地浏览器验收

```bash
npm run build
npm run test:browser -- --mode=fixture
```

入口使用现有 Miniflare 启动当前构建的实际 Worker、独立本地 D1/KV，并用原生 CDP 驱动独立 Chrome；需要支持原生 WebSocket 的 Node、Linux 桌面环境、`google-chrome` 和 `xdotool`（原生浏览器缩放检查）。不复用日常 Chrome profile，不重启既有开发服务。

`fixture` 的 CF 请求只进入本机虚构上游，不访问真实 CF；浏览器只允许当前 loopback origin。每次运行创建权限为 `0700` 的临时目录，截图、固定检查名汇总及仅含 method/status 的出站记录保留本机。同步检查等待所点击作用域的实际 `sync_runs` 状态，不把“已排队”当成成功。旧失败记录不覆盖。

资源表在窄平板宽度使用表内横向滚动，表头、短类型标签及 TTL/代理短列不拆行，长名称和内容仍可换行；手机使用带字段名的纵向记录卡片，页面本身不横向滚动。

`--mode=readonly --accounts-file=<本机私有文件>` 只读取官方 CF GET：每行格式为 `<label> <cf_account_id> <token>`（空白分隔，支持空行与 `#` 注释），账号 ID 必须为 32 位十六进制，重复 ID 或非私有文件权限会被拒绝；建议文件权限 `0600`，不放入仓库。宿主只保留不含 Token 的账号元数据，Token 临时用于本地账号表单或单次官方读取，不复制原文件、不进诊断。

只读模式仅允许本地初始化、认证、添加账号与读取同步；浏览器请求和 CF 出口分别拒绝资源业务写入。实际同步终态后，独立读取官方完整分页，核对 Zone 字段、DNS 全列与完整 JSON，以及所有列表页和记录详情；真实截图和数据仅保留本机私有目录。遇到官方 DNS 403 时继续验证对应失败状态和页面提示，汇总标为未读取而非空集合，整体入口仍失败，不把权限拒绝算作完整对账通过。若Token可见Zone列表为空，本轮不会执行DNS作用域验证；入口exit0仅表示当前可见集合对账一致，不能证明原有资源完整覆盖或DNS权限恢复。发布前须完成适用的验收矩阵、私有截图检查及独立代码评审，并取得合并、推送和部署的明确授权；真实只读覆盖缺口须先解决或明确接受对应风险，不能以入口exit0绕过完整验收要求。真实 Zone/DNS/Workers 业务写入仍排除。

测试包含独立 Node 部署脚本用例及 workerd 用例，均不执行真实 setup/deploy。
CF 出口用 `vi.stubGlobal('fetch')` 替身，D1/KV 是 Miniflare 本地绑定
（`remoteBindings: false`）。`test/smoke.test.ts` 是端到端冒烟：登录 → 页面 → 手动同步
→ `sync_runs` 终态可见。

## 许可

[MIT](LICENSE)