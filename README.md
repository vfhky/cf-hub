# cf-hub - 跨账号 Cloudflare 管理控制台

[![CI](https://img.shields.io/github/actions/workflow/status/vfhky/cf-hub/deploy.yml?label=CI)](https://github.com/vfhky/cf-hub/actions/workflows/deploy.yml)
[![MIT License](https://img.shields.io/github/license/vfhky/cf-hub)](LICENSE)
[![contributors](https://img.shields.io/github/contributors/vfhky/cf-hub)](https://github.com/vfhky/cf-hub/graphs/contributors)
[![top language](https://img.shields.io/github/languages/top/vfhky/cf-hub)](https://github.com/vfhky/cf-hub)
[![last commit](https://img.shields.io/github/last-commit/vfhky/cf-hub)](https://github.com/vfhky/cf-hub/commits/main)

**一个人运维多个Cloudflare账号，按账号管理Zone、DNS记录与Workers自定义域。**

- **单 Worker 部署** - 一个 Worker + D1 + KV 承载全部；当前 PBKDF2 缺省10k迭代，免费档 CPU 尚未线上验证
- **分类工作台** - 总览先展示本地账号；总览、账号、域名、Workers自定义域与审计五类导航，DNS并入域名管理
- **实时资源** - 选定账号后，Zone、DNS与Workers自定义域直接读取Cloudflare，不必先同步；分页不承诺跨请求稳定快照
- **写操作收口** - 会话绑定 CSRF 双提交 → 官方归属及当前目标核对 → CF调用 → 必要操作证据与审计同一D1事务；不写旧资源副本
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

- `/dashboard` 首次SSR只展示本地账号和总账号数，Zone/Workers/DNS数量显示“未查询”；不查询旧资源表或遍历全部DNS。
- 当前页账号的Zone/Workers摘要渐进加载，各分项独立显示成功、未知或固定错误；`/accounts/:id/summary` 同时支持原生HTML GET与明确 `Accept: application/json`。HTML入口显示为“账号资源统计”，只展示数量与查询状态；Zone统计内的“查看域名”保留当前账号并进入现有域名列表，不重复加载明细。普通资源读取不持久化缓存、读取状态或权限结论，旧scopes/失败证据明确标为历史。
- DNS总数由用户主动触发：逐页枚举当前账号Zone，再调用每个Zone的小页计数；只在当前页面内存保存。显示已知小计、已统计/枚举Zone、未知/失败Zone和时间范围；只有枚举完整且每个Zone计数可信才标完整总数。当前页账号完成不等于全局账号全部完成，未知不记为零。
- `/accounts/new`、`/zones/new`、`/worker-domains/new` 提供独立创建表单；资源创建必须显式选择账号。URL与表单账号不一致时在CF调用前拒绝，成功跳转服务端确定的资源列表，不接受任意返回URL。
- Zone名称默认进入该Zone的DNS；“域名设置”和旧 `/zones/:id?account=...` 深链接保留。未选Zone的旧DNS入口转到域名分类；DNS详情、新建、编辑及删除确认均高亮域名导航。
- 域名管理及Workers自定义域只读取明确选择的单账号；顶部未选项显示“请选择账号”，未选账号时只引导顶部选择，不显示资源搜索或重复账号按钮，也不自动查询全部账号。选定账号后展示实时资源及原生GET筛选；总览、账号管理和审计保留“全部账号”范围。
- 顶栏保持有界账号选项，并提供“更多账号”进入完整分页目录；目录账号名可进入详情，也可显式进入该账号工作台。账号删除被拒绝或失败时，返回列表仍保留总数和翻页入口；不改用全量账号加载或跨账号资源搜索。
- Zone/DNS每页50条官方offset分页；Workers读取官方SinglePage完整集合后本地筛选、排序和分页。可信无筛选元信息支持一次末页重查；无法证明筛选总数时显示未知，不用当前页长度冒充总数。分页期间资源变化可能导致重复或遗漏，不宣称时间点快照。
- 界面中的日期时间统一按北京时间（`Asia/Shanghai`）显示为 `YYYY-MM-DD HH:mm:ss`；实时读取提示、动态摘要查询时间、DNS统计起止时间、审计及同步历史共用格式规则。SSR日期显示无需JavaScript，动态统计复用同一实现；数据库、接口和DNS完整原始JSON中的机器时间保持不变。
- `/sync-runs` 保留受保护的只读历史入口，`/audit` 保留原生GET筛选。隐藏同步与DNS菜单不取消路由鉴权；切换账号清除旧Zone、记录、筛选和页码，不用Cookie记上下文。
- 公共SSR壳与CSS tokens统一明暗主题、侧栏、面包屑、焦点与移动布局。账号下拉选择后自动以原生GET切换，自动切换绑定成功后移除旁边的“切换”按钮；无JS或脚本加载失败时仍保留按钮。无JS可原生导航、提交表单、查询账号统计及单Zone数量；账号全量DNS统计需要JS。所有页面读取共用默认最多3槽的请求池，离页或切账号会取消队列、在途请求并隔离过期渲染；恢复保留页面后，再次点击统计会启动新一轮，不复用被取消的任务。

- 登录、初始化、错误页与工作台共用原创网络枢纽SVG标记和网站favicon；几何与品牌色集中在 `src/views/brand.ts`，CSS复用同一组primitive。资产由同源公开路由提供，不依赖外部图片服务，也不绕过全局配置校验或放宽CSP。
- 资源总览把数量与“已知小计／未完成账号”说明分层显示；实时表格不重复显示账号名，但动态可访问名称保留账号上下文。公共筛选栏在桌面横排、手机纵排；账号列表同样采用手机字段卡片，详情字段、实时提示和表单操作沿用统一间距。表单字段按上沿对齐，textarea不拉伸其它输入；混合链接与提交按钮保持同排对齐，DNS保存/返回及删除/取消共用操作行。
- 账号与Workers删除先展开原生确认区，核对目标及影响后才能点击最终提交按钮；无需JavaScript。账号删除只移除本地凭据，不删除Cloudflare远端账号或资源；Workers删除只解除该域名绑定，不删除Worker服务。确认区是防误触交互，CSRF及服务端归属校验仍负责写操作安全。
- Zone创建已有顶部账号时固定当前目标，未选账号时才提供原生账号选择；不允许正文选择与URL矛盾的账号。首次配置提前提示管理员口令最低长度，数字输入范围复用DNS业务契约；服务器仍作最终校验。

### Zone

- [x] 指定本地账号的官方实时有界列表，严格核对每条Zone的CF账号身份
- 生命周期筛选使用原生下拉，支持官方查询枚举 `initializing/pending/active/moved` 及全部状态；这是查询条件，不是手动改写生命周期。未知深链接筛选值保留，响应中的其它状态仍原样展示；暂停/恢复仍是独立操作。
- [x] 建 Zone，建完只显示 CF 分配的 NS，激活由 CF 侧自行完成（不做激活状态机）
- [x] 暂停及恢复（`paused` 与 CF 生命周期 `status` 分开保存，响应须匹配目标ID与实际请求状态）
- [x] 删除：独立确认页展示影响，提交时用必要官方GET再次核对归属和当前域名名称；不匹配时业务DELETE为零，操作不可撤销

### DNS 解析

- `/dns-records?account=...&zone=...` 读取当前官方清单，支持名称/类型筛选和每页50条；详情保留完整响应JSON，不把缺失内容退化成空文本。
- 列表、详情和计数先以同一凭据读取Zone，严格核对CF账号和Zone ID；记录ID、名称与当前Zone必须匹配。读取失败显示本次固定分类和查询时间，不用旧资源或历史状态冒充当前结果。
- `/dns-records/count?account=...&zone=...` 原生GET只取小页的可信 `total_count`，默认 `per_page=1`，不遍历全部DNS；缺可信元信息时返回数量未知，不返回零。
- 共享输入契约限定A/AAAA/CNAME/MX/TXT；名称支持IDN、`@`、相对名及下划线/通配符。带结尾点的Zone外名称拒绝，其余非当前Zone后缀按相对名称处理。
- 编辑请求按官方白名单保留实时记录的 `comment/tags/settings`，A/AAAA另保留 `private_routing`，不提交只读 `meta` 或时间。上游 `comment: null` 表示无注释，不因此限制编辑或删除，PATCH中省略该字段；字符串注释（包括空串）原样保留。不能无损表达、平台管理、缺失内容或代理状态不明确的记录只读；不会为开启代理静默清除CNAME高级设置。
- TTL=1表示Auto；30–59秒需套餐支持，最终由CF校验，普通Zone最低60秒。原生TTL输入限制1–86400，MX优先级限制0–65535；开启CNAME扁平化的编辑页不提供无效的代理操作。开启代理使用Auto，编辑还须实际 `proxiable` 证据；TXT不擅自裁剪、分片或重写引号。详情和删除确认均展示内容、TTL、代理及适用的MX优先级，便于区分同名记录。
- A/AAAA/CNAME/MX/TXT可确认创建、编辑及删除，编辑不能转换类型；其他类型及平台管理记录保持只读，包括删除。创建至少2次、编辑/删除至少3次CF调用；完整预算不足不发第一请求。
- 响应ID、类型、名称、内容、TTL/代理及已提交高级字段通过核对后，才记录CF已应用、必要写证据与成功审计；不写DNS副本或缓存版本。失败显示请求ID与同源手动重开入口，不追加CF读取或从旧副本重建表单；DNS内容不进审计或日志。
- **验收边界：fixture仅证明虚构上游流程，不能代替真实DNS业务写入或线上验收。真实只读空Zone集合不能证明原有资源覆盖或DNS权限恢复，权限拒绝、分页缺口和数据变化必须单独报告；测试资源也必须核实清理结果。**

### Workers 自定义域

- [x] 指定账号实时读取官方SinglePage完整集合，不编造CF offset分页参数
- [x] 增 / 删
- [x] 增时校验 Zone 与 Worker 同账号——平台不允许跨账号绑定，绑错了直接拒
- [x] 行表单携带本次官方Domain ID；删除前重新读取完整集合，唯一匹配账号路径内的hostname + Domain ID，再按Domain ID调用DELETE并严格核对响应。缺失、重复或不匹配均不业务删除，绝不以hostname或旧D1行替代ID
- 自定义域状态来自 CF `enabled`，显示 `enabled` / `disabled` / `unknown`，不伪造证书或域名状态

### 写管线与审计

- [x] 账号/Zone/DNS/Workers自定义域业务写走 `MutationService`：会话绑定CSRF校验 → 官方目标校验与CF调用 → 本地账号或必要写证据与审计同事务；资源模块不更新旧资源副本
- [x] 缺失、错误或自选 Cookie + 表单值不能放行，拒绝先于业务CF调用
- [x] CF与D1不具备跨系统事务；只有严格验证实际业务响应才标 `cfApplied=true` 并允许成功跳转，本地事务成功不等于CF业务成功
- [x] CF已应用而本地审计未完成时，显示“CF已应用但本地审计未完成，请核实后再操作”，保留请求ID并尽力补记失败；不自动撤销、重试或重复apply
- [x] 追加写审计：时间、`jti`、本地账号身份、动作、目标、结果、请求ID；原始时间保留UTC ISO-8601，审计页面按北京时间（`Asia/Shanghai`）显示为 `YYYY-MM-DD HH:mm:ss`，无需JavaScript

确认 token 使用独立 HMAC 用途并绑定有效会话的 `jti`/`iat`，不新增 secret。
同一签发身份重复 GET 与多标签页值稳定；表单 = Cookie = 当前会话服务端期望值才允许业务 apply。
根 Cookie 为 `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=600`，同时清理旧 `/zones`、`/worker-domains` 同名 Cookie；重复 Cookie 不依赖头顺序。
600秒是浏览器 Cookie 生命周期，不是服务端一次性授权期限；凭据可复用，不构成再认证或独立二次授权。
会话续期后旧表单明确拒绝，刷新 GET 获取新凭据后重试。初始化、登录、登出与已退役同步POST保留各自的认证/Origin契约，不强加业务确认管线。
资源模块仅接收只读查询、不可执行SQL描述及CF/写管线闭包；只有显式活跃且提供工厂的模块可获调度闭包，不持有裸D1绑定、真实prepared statement或加密密钥。
`prepare().bind()` 只构造待提交描述，真实编译与提交由 mutation/sync-cache 服务承担；读取入口仅允许无分号的单条 `SELECT`。
这是正常模块代码的能力与职责边界，不是针对恶意模块代码的安全沙箱；不能防止故意读取 Hono 环境或使用不安全类型转换旁路。

### 同步退役与历史

- 生产注册表不再登记Zone、DNS或Workers资源同步工厂；资源访问、写入定位和摘要均不依赖旧资源表、同步游标或锁。
- 旧 `/zones/sync`、`/dns-records/sync`、`/worker-domains/sync` POST仍受会话与Origin保护，返回410“同步已停用”及同源实时入口；不调用CF、不排队、不修改历史。
- Cron保留fail-closed与登录失败历史清理等维护，不恢复资源轮次。旧 `partial` / `running`、游标、锁、资源副本及审计原样保留，不自动终结或清空。
- `/sync-runs` 只读展示历史状态、进度与实际退避截止；历史失败不代表本次实时读取结果。旧 `cache_changed` 仅表示历史资源副本曾变更，不是重试指令。
- `src/sync/` 中保留历史预算、租约、游标与快照算法及其集成测试，测试通过显式专用注册表启用；这不赋予生产模块同步能力。

`migrations/0008_live_operation_state.sql` 无损重建必要操作状态表，只移除其对旧Zone副本的复合外键；保留本地账号外键、删除cascade、列、约束、索引和历史原值，不迁移或删除旧资源表。升级仍由统一 `setup` / `deploy` 入口执行迁移，应用内资源读取不会自动运行迁移。

每次请求仍共享配置中的CF HTTP与D1绑定调用预算，默认各50；每个读取请求有配置deadline，不自动重试。预算和本地wall time不能证明平台全部成本、免费档CPU或无限资源可用。

### 登录与会话

- [x] 用户名 + 密码，PBKDF2-SHA256 10k 迭代（管理员口令 ≥32 字符），常数时间比较
- [x] 按 IP 限流：D1 原子累计，5次失败后封禁60秒，截止后再次失败指数退避，最高3600秒
- [x] 会话存 D1，可精确吊销 + 滑动续期；条件更新保证同一旧会话最多一个有效后继
- [x] 登出即吊销；已吊销或续期竞争失败的请求跳转登录，不继续放行

## 技术架构

### 系统架构

- **形态**: 单 Worker 出页面 + API，服务端渲染，无独立前端构建
- **资源真相源**: Cloudflare；Zone/DNS/Workers实时读取，HTTP与响应解析共用有界deadline
- **数据库**: D1保存本地账号 / 密文 / 管理员 / 审计 / 会话 / 必要操作状态；旧资源副本、同步历史与游标仅保留
- **限流状态**: D1 原子失败计数与封禁截止；KV 仅缓存已确认的封禁状态，未命中必须查 D1
- **后台维护**: Cron清理过期登录失败历史；生产资源同步退役，不引Queues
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
- **模块层**: `src/modules/{zone,dns,workers-domain}`，纯数据manifest与routes/queries/mutations/views分离；生产manifest仅保留`syncHistory`历史身份，不登记资源同步工厂
- **统一装配**: `src/modules/registry.ts` 的 `MODULE_REGISTRY` 一处登记；入口自动按manifest前缀鉴权/挂载，导航组从元信息产生；无可变全局运行时
- **能力适配**: `src/services/module-deps.ts` 持有真实绑定、加密密钥与共享预算，向模块提供只读查询、实时读取和MutationService闭包
- **实时契约**: `src/services/live-read.ts` 与 `src/integrations/cf/read.ts` 提供账号身份、deadline和分项结果；`src/integrations/cf/pagination.ts` 统一分页验证
- **公共工作台**: `src/views/` 集中页面壳、导航、组件、主题与只读历史；`live-data.ts` 为摘要、Zone枚举和DNS计数提供共用请求池，模块`views.ts`提供资源内容
- **工作台查询**: `src/services/workspace.ts` 集中本地账号上下文及原生参数；`live-summary.ts`只读取Zone/Workers轻量摘要，不遍历DNS
- **CF 集成**: `src/integrations/cf`，解密 → 请求 → 即弃；普通资源GET不持久化读取状态、权限推断或资源副本
- **历史同步算法**: `src/sync/` 保留预算、锁、游标与快照实现，生产不启用资源任务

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
| `SUBREQUEST_BUDGET` | 非密钥 | `wrangler.toml` 的 `[vars]`（可选） | 每次fetch/scheduled共享的CF HTTP请求额度，默认50，不按模块重置 | 设0或非整数拒绝；调高不证明平台全部成本或线上CPU可用 |
| `D1_QUERY_BUDGET` | 非密钥 | `wrangler.toml` 的 `[vars]`（可选） | 每次fetch/scheduled的D1绑定调用额度，默认50；包含启动、鉴权、审计及必要状态 | 与CF预算独立；设0或非整数拒绝；过小可能无法完成请求启动 |
| `CF_READ_TIMEOUT_MS` | 非密钥 | `wrangler.toml` 的 `[vars]`（可选） | 单次CF读取含响应解析的deadline，默认8000毫秒 | 只接受1000–30000的安全正十进制整数；非法配置拒绝，不回显值 |
| `LIVE_READ_CONCURRENCY` | 非密钥 | `wrangler.toml` 的 `[vars]`（可选） | 同一页面摘要/Zone枚举/DNS计数共用的并发槽，默认3 | 只接受1–3；切换账号或离页取消队列与在途读取 |
| `DNS_COUNT_PAGE_SIZE` | 非密钥 | `wrangler.toml` 的 `[vars]`（可选） | 单Zone数量查询的小页大小，默认1 | 只接受1–50；缺可信total_count仍返回未知，不遍历DNS |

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
`SUBREQUEST_BUDGET` / `D1_QUERY_BUDGET`、三个实时读取配置与Cron表达式在 `wrangler.toml` 配置，默认值和合法范围集中在 `src/config.ts`。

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
- **CF API 契约**：建账号先通过确认，再用目标 `account.id` 的Zone列表验证Token；空列表只证明该请求成功，不证明目标账号全部读写权限。Zone创建显式传 `account.id`，所有资源读取严格核对官方身份；Workers Domain使用 `hostname` / `service` / `zone_id`，删除按当前集合内的官方Domain ID。HTTP成功还须 `success: true`、有效 `result` 与目标字段匹配，坏响应不记录CF已应用或成功审计。
- **CF 请求预算**：每个fetch/scheduled共用同一CF `Budget`，新账号验证也计入；每次网络请求前扣减，超额拒绝，禁止自动重定向与写请求自动重试。D1单独用 `D1_QUERY_BUDGET` 统计；两者不是线上CPU、读写计费或平台所有子请求成本的完整预算。CF读取deadline包含响应解析，取消后不交付过期页面结果。
- **能力记账**：标签集中在 `src/integrations/cf/scopes.ts`，不是Cloudflare权限组ID。普通实时GET不写持久操作状态、权限结论或读取审计（既有解密失败安全审计除外）；已有读状态/scopes仅作历史展示。必要写状态只记录有界分类与实际HTTP状态，未收到响应记NULL，不保存响应原文；读成功不证明写权限，403不证明唯一缺失策略，网络/限流不当成缺权限。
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

`fixture` 的CF请求只进入本机虚构上游，不访问真实CF；浏览器只允许当前loopback origin。每次运行创建权限为 `0700` 的临时目录，截图、固定检查名及脱敏记录以 `0600` 保留本机，旧失败记录不覆盖。新矩阵核对实际官方替身状态与实时详情，不要求创建结果位于第一页；旧资源表与 `sync_runs` 始终空，禁止资源同步POST。覆盖五类导航、Zone/DNS分页筛选、五类型虚构CRUD、共享请求池及部分计数/取消、无JS降级、主题/键盘/CSP与响应式布局；界面矩阵额外检查375/768/1024/1440宽度下的总览、账号、资源列表/创建/详情、审计与同步历史，核对统计分层、筛选对齐、输入范围、确认区和减少动效。原生200%若被环境阻塞必须记未验证，不能用CDP缩放模拟代替。生成口令和Token不进诊断。

资源表在窄平板宽度使用表内横向滚动，表头、短类型标签及 TTL/代理短列不拆行，长名称和内容仍可换行；手机使用带字段名的纵向记录卡片，页面本身不横向滚动。

`--mode=readonly --accounts-file=<本机私有文件>` 只读取官方 CF GET：每行格式为 `<label> <cf_account_id> <token>`（空白分隔，支持空行与 `#` 注释），账号 ID 必须为 32 位十六进制，重复 ID 或非私有文件权限会被拒绝；建议文件权限 `0600`，不放入仓库。宿主只保留不含 Token 的账号元数据，Token 临时用于本地账号表单或单次官方读取，不复制原文件、不进诊断。

只读模式只允许本地初始化、认证与新增本地账号；资源业务及同步POST在浏览器和CF出口分别拒绝。通过同一入口独立读取官方分页，与实时页面每页字段、DNS详情完整JSON及Workers官方Domain ID对账，不触发旧同步或写资源副本。前后官方数据变化标不完整而非稳定快照成功；DNS403继续检查本次失败提示，汇总为未读取而非空集合，整体入口失败。可见Zone为空时不执行DNS作用域验证；exit0仅表示当前可见集合对账一致，不能证明原有资源覆盖或DNS权限恢复。

本版真实只读账号清单、真实业务写入、线上与免费档CPU尚未验证，fixture不替代这些证据。真实只读验收须另有适用于当前版本的凭据读取授权；发布须完成适用矩阵、私有截图检查及独立代码评审，并取得合并、推送和部署的明确授权。覆盖缺口须解决或明确接受风险，不能以空集合exit0绕过。真实Zone/DNS/Workers业务写入始终不在readonly入口内。

测试包含独立 Node 部署脚本用例及 workerd 用例，均不执行真实 setup/deploy。
CF 出口用 `vi.stubGlobal('fetch')` 替身，D1/KV 是 Miniflare 本地绑定
（`remoteBindings: false`）。`test/smoke.test.ts` 覆盖真实登录、实时资源页面与显式测试注册表启用的历史同步算法；历史算法测试不是生产仍可手动同步的证明。

## 许可

[MIT](LICENSE)