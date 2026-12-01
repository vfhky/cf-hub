# cf-hub

跨账号 Cloudflare 管理控制台。一个人运维 4 个 Cloudflare 账号，把 Zone 与
Workers 自定义域的增删改查收进一张统一视图。自部署、开源、仓库不含任何密钥。

## 当前状态

设计已定稿，见 `docs/superpowers/specs/2026-12-01-cf-multi-account-console-design.md`。
下一步：写实施计划（superpowers:writing-plans）。

## 技术栈（已定，勿擅自更换）

TypeScript + Hono + D1 + KV + WebCrypto；服务端渲染，无独立前端构建；
D1 裸 prepared statement，不引 ORM；独立仓库，与 initServer 无关。

## 不可协商的约束

- 仓库内永不出现任何密钥、Token、账号信息。
- Token 明文只存在于发 CF 请求那一瞬间，不落盘、不进日志、不进错误链、不回显。
- 缺任一必需 secret 即拒绝服务（fail-closed），绝不默认放行。
- 所有写操作走 `MutationService`：二次确认 → CF 调用 → 审计 → 失效缓存。
  模块不直接写 D1。
- 页面永不实时打 CF API，只读 D1；同步走 `ctx.waitUntil()` + Cron。
- subrequest 预算来自配置（默认 50），不硬编码、不分叉。