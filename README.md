# cf-hub

跨账号 Cloudflare 管理控制台（Cloudflare Worker + D1 + KV）。

一个人运维多个 Cloudflare 账号，日常最高频的操作是 Zone 与 Workers 自定义域的
增删改查。cf-hub 把它们收进一张统一视图，自部署、开源、不含任何密钥。

## 状态

设计阶段。设计文档见
`docs/superpowers/specs/2026-12-01-cf-multi-account-console-design.md`，
已评审定稿，下一步是写实施计划。

## 技术栈（已定）

TypeScript + Hono + D1 + KV + WebCrypto，服务端渲染，无独立前端构建。

## 快速开始

尚未实现。