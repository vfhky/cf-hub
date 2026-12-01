<div align="center">

# cf-hub

**One console for every Cloudflare account you run.**

Zone 与 Workers 自定义域的增删改查，从 4 个 Dashboard 收进一张统一视图。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Fvfhky%2Fcf-hub)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Fvfhky%2Fcf-hub)
[![CI](https://github.com/vfhky/cf-hub/actions/workflows/deploy.yml/badge.svg)](https://github.com/vfhky/cf-hub/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[Quick start](#quick-start) · [Configuration](#configuration) · [Security](#security) · [Development](#development)

</div>

---

A single Worker serves the whole app. Server-rendered, no frontend build, no external
database, no secrets in the repo — you clone it, set four secrets, and it runs.

## Why

If you look after more than one Cloudflare account, the daily loop is the same: switch
Dashboard, find the Zone, make the change, switch again. cf-hub collapses that into one
page that reads from a local D1 cache, so listing every Zone across every account costs
zero Cloudflare API calls.

## Features

| | |
|---|---|
| **Zone** | Cross-account list · create (shows the CF-assigned NS; activation stays out of scope) · pause · delete |
| **Workers custom domains** | Cross-account list · add · delete, with same-account binding enforced (the platform forbids cross-account) |
| **One write path** | Every mutation goes through `MutationService`: confirm token → CF call → change + audit in one D1 transaction → cache invalidation. Modules never touch D1 directly. |
| **Background sync** | Manual sync returns "已排队" immediately via `ctx.waitUntil()`; Cron resumes from a persisted cursor. Bounded by `SUBREQUEST_BUDGET`; exhaustion marks the run `partial` and resumes next round. |
| **Auth** | Username + password (PBKDF2-SHA256, 600k iterations), per-IP rate limiting with exponential backoff, D1-backed sessions with exact revocation and sliding renewal. |

## Quick start

<kbd>Deploy to Cloudflare</kbd> above provisions a Worker and walks you through the D1 and
KV bindings. Afterwards set the four secrets and apply the migration:

```bash
git clone https://github.com/vfhky/cf-hub && cd cf-hub
npm ci
cp .env.example .dev.vars        # fill in your own random values
npx wrangler d1 create cf-hub    # paste the returned id into wrangler.toml
npx wrangler kv namespace create RATE_LIMIT   # same
npx wrangler d1 migrations apply cf-hub --remote
npx wrangler secret bulk .dev.vars && rm .dev.vars
npx wrangler deploy
```

Prefer CI? See [GitHub Actions](#github-actions) — the same steps run as a gated pipeline.

## Configuration

Four secrets, never committed. Missing any one makes the Worker refuse every request
(fail-closed, `503 配置错误`) rather than defaulting to open.

| Secret | Purpose | If leaked |
|---|---|---|
| `SESSION_SECRET` | Session cookie signing | Sessions can be forged |
| `TOKEN_ENC_KEY` | AES-256-GCM key for account tokens (32 bytes) | Every account token can be decrypted |
| `ADMIN_USERNAME` | Login username | — |
| `ADMIN_PASSWORD_HASH` | PBKDF2 verification value | Offline brute force |

Generate them with `openssl rand -base64 32`; see `.env.example` for the exact commands.
An empty `ADMIN_USERNAME` is a configuration error, not "allow everyone".

Non-secret settings live in `wrangler.toml`: `SUBREQUEST_BUDGET` (default `50`, the free
tier — paid deployments set `1000` and change nothing else) and the Cron expression.

## Deploy

Both paths are supported and can coexist. `wrangler.toml` is committed and stays valid —
Workers Builds reads it from the repo, and Actions reads it too.

### Workers Builds

Connect the repo under **Workers & Pages → your Worker → Settings → Build**. Leave the
build command empty; the deploy command is `npx wrangler deploy`, or
`npm test && npm run typecheck && npx wrangler deploy` to gate on a green suite. Add the
four secrets under **Settings → Variables and Secrets → Add → Secret**.

### GitHub Actions

`.github/workflows/deploy.yml` runs `npm test` → `npm run typecheck` →
`wrangler d1 migrations apply` → `wrangler deploy`, so a red suite blocks the release.
Add `CLOUDFLARE_API_TOKEN` (least privilege: D1 → Edit, Workers Scripts → Edit) and
`CLOUDFLARE_ACCOUNT_ID` under **Settings → Secrets and variables → Actions**. The four
application secrets go straight into the Worker via `wrangler secret bulk`, never into
GitHub Secrets or CI logs.

## Security

- **No secret, token, or account detail ever enters the repo.** `.dev.vars` and `.env` are
  gitignored; `wrangler.toml` holds two placeholder ids and no credentials.
- **Token plaintext exists for one instant.** `integrations/cf` decrypts, sends, discards —
  never written to disk, logs, the error chain, or a response. `CfError` deliberately
  carries no `cause`, so an underlying fetch error can't smuggle headers out.
- **Least-privilege tokens.** Per account, grant only what this console uses —
  `Zone:Read` + `Zone:Write` for zones, `Workers Scripts:Read` + `Workers Scripts:Write`
  for custom domains. **Never** `API Tokens Write`: this console does not mint tokens, and
  granting it only widens the blast radius. One token per account keeps rotation cheap.
- **Request layer.** Origin + CSRF double-submit on every mutation, strict CSP without
  `unsafe-inline`, `X-Frame-Options: DENY`, HSTS, and uniform error redaction (code and
  request ID only).
- **Audit.** Append-only: time, `jti`, account, action, target, result, request ID. No
  token plaintext, no cookies, no passwords.

## Development

```bash
npm ci
cp .env.example .dev.vars
npx wrangler d1 migrations apply cf-hub --local
npm run dev

npm test            # full suite: real workerd + real D1, fully offline
npm run typecheck   # src/ and test/
```

Tests never touch the network — CF egress is a `vi.stubGlobal('fetch')` double and D1/KV
are local Miniflare bindings. `test/smoke.test.ts` is the end-to-end path: login → dashboard
→ manual sync → `sync_runs` terminal state.

## License

[MIT](LICENSE)