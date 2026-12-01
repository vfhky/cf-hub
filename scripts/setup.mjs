#!/usr/bin/env node
/**
 * 一条命令完成首次部署：建 D1 → 建 KV → 把 id 写回 wrangler.toml → 跑远程迁移 →
 * 提示设置唯一 secret → 部署 → 打印访问地址与首次运行引导。
 *
 * 设计约束：
 * - 口令只能由人输：脚本**绝不**自动写 TOKEN_PASSPHRASE（不落盘、不进仓库、不进日志），
 *   只打印 `wrangler secret put` 命令让人自己在终端输。
 * - 不吞错：任一步失败即打印 wrangler 原始 stderr 并以非零码退出，绝不静默继续。
 * - 幂等：D1/KV 已存在则复用；wrangler.toml 的 id 若已是真实值（非全零占位）则不覆盖。
 * - 全程 shell out 到 `wrangler` CLI（不引任何 CF SDK），与"单 Worker + wrangler"的技术栈一致。
 *
 * `--resources-only`：只建 D1/KV 并把 id 写回 wrangler.toml 就停（不迁移、不部署），
 * 供 CI 在迁移前复用同一份幂等逻辑（见 .github/workflows/deploy.yml）。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WRANGLER_TOML = join(ROOT, 'wrangler.toml')
// 本地安装的 wrangler 的 JS 入口（`npm ci` 保证存在）。直接用它而非 `npx wrangler`：
// win 上 `npx` 是 `.cmd`，走 shell 会拉起 cmd→npx→node 多层进程，失败退出时撞 libuv 的
// `UV_HANDLE_CLOSING` 断言（还会冒 npm notice 噪声）；用当前 node 直接跑单个进程则跨平台
// 一致、无 shell、无 npx 解析开销，失败路径输出干净。
const WRANGLER_BIN = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js')

const D1_NAME = 'cf-hub'
const KV_TITLE = 'RATE_LIMIT'
// wrangler.toml 里可被本脚本改写的"占位" id：全零占位，以及仓库提交的默认 id
// （一键部署按钮 provision 后会改写它们；本脚本建好自己的资源后同样改写）。已是其它真实
// id（非占位）则跳过——既幂等，又绝不覆盖人已填好的真实值。
const D1_PLACEHOLDERS = new Set([
  '00000000-0000-0000-0000-000000000000',
  'edfdb825-4291-427b-bb92-9fd7f2bfc380',
])
const KV_PLACEHOLDERS = new Set([
  '00000000000000000000000000000000',
  'a3220fc5dbbeaeb4dafdb4f81a70db2f',
])

function log(msg) {
  process.stdout.write(`\n→ ${msg}\n`)
}

/**
 * 步骤失败的哨兵错误：消息已就地打印，抛出只为中断流程。
 *
 * 刻意**不**用 `process.exit(1)`：win 上紧接 execFileSync 失败就强制退出，会撞上
 * libuv 清理子进程句柄的断言（`UV_HANDLE_CLOSING`）。改成抛哨兵、由 main 设
 * `process.exitCode` 后**自然退出**，让 libuv 优雅收尾。
 */
class StepError extends Error {}

/**
 * 调 `wrangler` CLI，返回 stdout。
 *
 * 用当前 node 直接跑本地安装的 wrangler 入口（见 WRANGLER_BIN 的说明），而非
 * `npx wrangler`——后者在 win 上会引入多层子进程与退出期 libuv 断言。参数都是本文件
 * 内的固定常量（子命令 / 资源名），无用户输入。
 */
function wrangler(args) {
  if (!existsSync(WRANGLER_BIN)) {
    process.stderr.write(
      `\n✗ 找不到 wrangler（${WRANGLER_BIN}）。请先在本仓库执行 \`npm ci\`。\n`,
    )
    throw new StepError()
  }
  return execFileSync(process.execPath, [WRANGLER_BIN, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/** 跑 wrangler，失败即打印原始 stderr 并中断（不吞错）；成功返回 stdout。 */
function wranglerOrExit(args, step) {
  try {
    return wrangler(args)
  } catch (err) {
    // err.stderr 是 wrangler 的原始输出（含具体报错）；取不到才退回 err.message。
    process.stderr.write(`\n✗ ${step} 失败：\n${err.stderr ?? err.message}\n`)
    throw new StepError()
  }
}

/** 解析 wrangler 的 JSON 输出；解析失败即视为真错误中断（不把脏输出往下传）。 */
function parseJsonOrExit(raw, step) {
  try {
    return JSON.parse(raw)
  } catch {
    process.stderr.write(`\n✗ 无法解析 ${step} 的输出：\n${raw}\n`)
    throw new StepError()
  }
}

/**
 * 确保 D1 存在并返回 uuid 与账号里全部 D1 uuid。
 *
 * create 的失败**不当场退出**：它既可能是"已存在"，也可能是真错误（未登录/配额）。
 * 交给随后的 `d1 list` 裁决——list 成功且找得到 = 已存在（复用）；list 本身失败 =
 * 真错误（如未登录），在 wranglerOrExit 里清晰报错退出；list 成功但没有 = create
 * 真失败（若只是"已存在"list 必找得到），此时**以 create 的原始报错为主因**——
 * 否则配额耗尽（wrangler 7406）、token 缺 D1:Edit 等真因会被"未找到"掩盖。
 *
 * 返回全部 uuid 是给写回逻辑判断"配置里的 id 是否还活着"用的（见 patchWranglerToml）。
 */
function ensureD1() {
  log(`建 D1 数据库 ${D1_NAME}（已存在则复用）`)
  let createErr
  try {
    wrangler(['d1', 'create', D1_NAME])
  } catch (err) {
    createErr = err
  }

  const list = parseJsonOrExit(wranglerOrExit(['d1', 'list', '--json'], 'wrangler d1 list'), 'wrangler d1 list')
  const found = list.find((d) => d.name === D1_NAME)
  if (found === undefined) {
    // create 失败 + list 也找不到 = create 真失败（不是"已存在"）：把 create 的原始
    // stderr 作为主因，而非误导性的"未找到"。create 成功却找不到（极罕见一致性延迟）
    // 才报"未找到"。
    if (createErr !== undefined) {
      process.stderr.write(
        `\n✗ 创建 D1 数据库 ${D1_NAME} 失败（d1 list 中也无它）。create 原始输出：\n${createErr.stderr ?? createErr.message}\n`,
      )
    } else {
      process.stderr.write(`\n✗ d1 list 中找不到刚创建的 D1 数据库 ${D1_NAME}\n`)
    }
    throw new StepError()
  }
  log(`D1 uuid = ${found.uuid}`)
  return { uuid: found.uuid, ids: new Set(list.map((d) => d.uuid)) }
}

/**
 * 确保 KV 命名空间存在并返回 id 与账号里全部 KV id。
 *
 * `kv namespace list` 直接输出 JSON（无需 `--json`）。wrangler 可能给 title 加
 * `"<worker>-"` 前缀，故按"等于 RATE_LIMIT / 等于 worker 名 / 以 -RATE_LIMIT 结尾"匹配，
 * 兼容三种命名——第三种是**一键部署按钮**按 worker 名建出来的命名空间，认领它免得留孤儿。
 */
function ensureKv() {
  log(`建 KV 命名空间 ${KV_TITLE}（已存在则复用）`)
  let createErr
  try {
    wrangler(['kv', 'namespace', 'create', KV_TITLE])
  } catch (err) {
    createErr = err
  }

  const list = parseJsonOrExit(
    wranglerOrExit(['kv', 'namespace', 'list'], 'wrangler kv namespace list'),
    'wrangler kv namespace list',
  )
  const found = list.find(
    (n) =>
      n.title === KV_TITLE ||
      n.title === `${D1_NAME}-${KV_TITLE}` ||
      n.title === D1_NAME ||
      n.title?.endsWith(`-${KV_TITLE}`),
  )
  if (found === undefined) {
    // 与 ensureD1 同理：create 失败 + list 找不到 = create 真失败，以 create 原始报错为主因。
    if (createErr !== undefined) {
      process.stderr.write(
        `\n✗ 创建 KV 命名空间 ${KV_TITLE} 失败（list 中也无它）。create 原始输出：\n${createErr.stderr ?? createErr.message}\n`,
      )
    } else {
      process.stderr.write(`\n✗ kv namespace list 中找不到刚创建的 ${KV_TITLE}\n`)
    }
    throw new StepError()
  }
  log(`KV id = ${found.id}`)
  return { id: found.id, ids: new Set(list.map((n) => n.id)) }
}

/**
 * 把两个 id 写回 wrangler.toml。
 *
 * 改写条件：配置里的 id 是**占位**（全零或仓库默认 id），**或者它在账号里已经不存在**
 * （`existing` 里没有它）。后者是一键部署按钮留下的坑：按钮 provision 失败时会把新 id
 * 写进配置、却没把库建出来，只认占位就会跳过写回、让构建继续打向死 id。
 * 配置指向一个**仍然存在**的库/命名空间则跳过——既幂等，又绝不覆盖人已填好的真实值。
 *
 * `=` 两侧的行内空白用 `[ \t]*`（非 `\s*`）精确匹配；KV 的 id 额外锚定 `[[kv_namespaces]]`
 * 块（见下）；一律用函数式替换避免 id 里的 `$` 被当成替换模式。
 */
function patchWranglerToml(db, kv) {
  log('把 id 写回 wrangler.toml')
  let toml = readFileSync(WRANGLER_TOML, 'utf8')

  const d1Re = /^(database_id[ \t]*=[ \t]*")([0-9a-fA-F-]{36})(")/m
  const d1Match = toml.match(d1Re)
  if (d1Match === null) {
    process.stderr.write('\n✗ wrangler.toml 里找不到 database_id 行\n')
    throw new StepError()
  }
  if (D1_PLACEHOLDERS.has(d1Match[2]) || !db.ids.has(d1Match[2])) {
    toml = toml.replace(d1Re, (_m, p1, _p2, p3) => `${p1}${db.uuid}${p3}`)
    log(`  database_id 已写入（原值 ${d1Match[2]}）`)
  } else {
    log(`  database_id 已是有效值（${d1Match[2]}），跳过`)
  }

  // KV 的 id 必须锚定在 `[[kv_namespaces]]` 块内：裸的行首 `id = "<32hex>"` 可能先撞上
  // 别的块（如 [vars] 里恰好有个 32 位十六进制 id），误判"已是真实值，跳过"而 KV 绑定仍是全零。
  // 用 `[[kv_namespaces]]` 起头 + 惰性跨行到块内首个行首 id，锁定正确的那一行。
  const kvRe = /(\[\[kv_namespaces\]\][\s\S]*?^[ \t]*id[ \t]*=[ \t]*")([0-9a-fA-F]{32})(")/m
  const kvMatch = toml.match(kvRe)
  if (kvMatch === null) {
    process.stderr.write('\n✗ wrangler.toml 里找不到 KV 的 id 行\n')
    throw new StepError()
  }
  if (KV_PLACEHOLDERS.has(kvMatch[2]) || !kv.ids.has(kvMatch[2])) {
    toml = toml.replace(kvRe, (_m, p1, _p2, p3) => `${p1}${kv.id}${p3}`)
    log(`  KV id 已写入（原值 ${kvMatch[2]}）`)
  } else {
    log(`  KV id 已是有效值（${kvMatch[2]}），跳过`)
  }

  writeFileSync(WRANGLER_TOML, toml)
}

/** 提示设置唯一 secret——只打印命令，绝不自动写（口令只能由人输）。 */
function promptSecret() {
  log('设置唯一 secret（口令只能由人输，脚本不自动写、不落盘）')
  process.stdout.write(
    '\n  在另一个终端执行（口令直接读入 Worker secret，不进仓库、不进日志）：\n' +
      '    npx wrangler secret put TOKEN_PASSPHRASE\n' +
      '  未设置前，Worker 对每个请求返回 503（fail-closed，属预期行为）。\n',
  )
}

/** 部署 Worker，返回 wrangler 的部署输出（用于提取访问地址）。 */
function deploy() {
  log('部署 Worker')
  return wranglerOrExit(['deploy'], 'wrangler deploy')
}

/** 打印访问地址与首次运行引导。 */
function printFinish(deployOut) {
  // wrangler 部署后会打印 "https://<name>.<subdomain>.workers.dev"；尽力提取，提不到给通用占位。
  const matched = deployOut.match(/https:\/\/[^\s]+\.workers\.dev[^\s]*/)
  const url = matched?.[0] ?? 'https://<your-worker>.<your-subdomain>.workers.dev'
  process.stdout.write(
    `\n✅ 部署完成。\n` +
      `  访问地址：${url}\n` +
      '  首次访问会跳到 /setup：设置管理员用户名与密码，之后用 /login 登录。\n' +
      '  （若还没设 TOKEN_PASSPHRASE，先执行上面的 secret 命令，否则整站 503。）\n',
  )
}

function main() {
  log('cf-hub 一键部署开始')
  const db = ensureD1()
  const kv = ensureKv()
  patchWranglerToml(db, kv)

  // `--resources-only`：只建 D1/KV 并写回 id，迁移/部署交给后续步骤。
  // CI（deploy.yml）用它复用同一份幂等逻辑，避免在 YAML 里再抄一遍建库/改 wrangler.toml。
  if (process.argv.includes('--resources-only')) {
    log('资源就绪（--resources-only：跳过迁移与部署）')
    return
  }

  log('应用远程 D1 迁移')
  wranglerOrExit(['d1', 'migrations', 'apply', D1_NAME, '--remote'], 'wrangler d1 migrations apply')
  promptSecret()
  const deployOut = deploy()
  printFinish(deployOut)
}

try {
  main()
} catch (err) {
  // 哨兵：消息已打印，设非零码后自然退出（见 StepError 的说明）。
  // 其它异常是脚本自身的 bug，照抛（打印堆栈便于定位），同样非零退出。
  if (err instanceof StepError) {
    process.exitCode = 1
  } else {
    console.error(err)
    process.exitCode = 1
  }
}