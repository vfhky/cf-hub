#!/usr/bin/env node
/** 统一资源确保 → 配置写回 → DB绑定迁移 → 发布；import无副作用，CLI输出不回显。 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse } from 'smol-toml'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CONFIG_PATH = join(ROOT, 'wrangler.toml')
const WRANGLER_BIN = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
const DB_BINDING = 'DB'
const KV_BINDING = 'RATE_LIMIT'
const D1_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KV_ID = /^[0-9a-f]{32}$/i

class StepError extends Error {}

function document(toml) {
  try { return parse(toml) } catch { throw new StepError('配置 TOML 无效') }
}

function target(rows, binding) {
  if (!Array.isArray(rows)) throw new StepError('缺少目标绑定')
  const matches = rows.filter(row => row.binding === binding)
  if (matches.length !== 1) throw new StepError('目标绑定不唯一')
  return matches[0]
}

function nonempty(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new StepError('目标绑定配置不完整')
  return value
}

/** 标准解析器读取结构；不按第一块、资源名常量或行首正则猜绑定身份。 */
export function readBindings(toml) {
  const data = document(toml)
  const db = target(data.d1_databases, DB_BINDING)
  // Wrangler按名称或binding顺序匹配；其它数据库名撞目标binding时不能安全迁移。
  if (data.d1_databases.some(row => row !== db && row.database_name === DB_BINDING)) {
    throw new StepError('数据库迁移身份不明确')
  }
  const kv = target(data.kv_namespaces, KV_BINDING)
  return {
    workerName: nonempty(data.name),
    db: { binding: DB_BINDING, name: nonempty(db.database_name), id: nonempty(db.database_id) },
    kv: { binding: KV_BINDING, id: nonempty(kv.id) },
  }
}

async function call(runCli, args, message) {
  try { return await runCli(args) } catch { throw new StepError(message) }
}

async function listResources(runCli, resource) {
  const raw = await call(runCli, resource.list, '资源列表读取失败')
  let rows
  try { rows = JSON.parse(raw) } catch { throw new StepError('资源列表格式无效') }
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row[resource.name] !== 'string'
    || typeof row[resource.id] !== 'string' || !resource.pattern.test(row[resource.id]) || /^[0-]+$/.test(row[resource.id]))) {
    throw new StepError('资源列表格式无效')
  }
  return rows
}

function selectResource(rows, configuredId, resource) {
  if (resource.pattern.test(configuredId) && !/^[0-]+$/.test(configuredId)
    && rows.some(row => row[resource.id].toLowerCase() === configuredId.toLowerCase())) return configuredId
  const matches = rows.filter(row => resource.names.has(row[resource.name]))
  if (matches.length > 1) throw new StepError('资源身份不明确')
  return matches[0]?.[resource.id]
}

async function createResource(runCli, resource) {
  // 创建竞争/已存在可由随后列表裁决；任何错误都不保存原始stderr或cause。
  let failed = false
  try { await runCli(resource.create) } catch { failed = true }
  const id = selectResource(await listResources(runCli, resource), '', resource)
  if (id === undefined) throw new StepError(failed ? '资源创建失败' : '无法确认创建的资源')
  return id
}

/** 先检查两种资源的身份歧义，再创建缺失资源；有效ID优先于名称。 */
export async function resolveResources(bindings, runCli) {
  const db = {
    list: ['d1', 'list', '--json'], create: ['d1', 'create', bindings.db.name],
    id: 'uuid', name: 'name', pattern: D1_ID, names: new Set([bindings.db.name]),
  }
  const kv = {
    list: ['kv', 'namespace', 'list'], create: ['kv', 'namespace', 'create', bindings.kv.binding],
    id: 'id', name: 'title', pattern: KV_ID,
    names: new Set([bindings.kv.binding, `${bindings.workerName}-${bindings.kv.binding}`]),
  }
  const dbRows = await listResources(runCli, db)
  const kvRows = await listResources(runCli, kv)
  const dbId = selectResource(dbRows, bindings.db.id, db)
  const kvId = selectResource(kvRows, bindings.kv.id, kv)
  return {
    ...bindings,
    db: { ...bindings.db, id: dbId ?? await createResource(runCli, db) },
    kv: { ...bindings.kv, id: kvId ?? await createResource(runCli, kv) },
  }
}

/** 定位行式资源块只为保留原文；块内身份仍交标准解析器确认，未唯一定位则拒绝。 */
function replaceId(toml, table, binding, field, previousId, nextId) {
  if (previousId === nextId) return toml
  const headers = [...toml.matchAll(/^[\t ]*\[[^\r\n]+\][\t ]*(?:#[^\r\n]*)?\r?$/gm)]
  const replacements = []
  for (let i = 0; i < headers.length; i++) {
    const header = headers[i]
    if (!new RegExp(`^[\\t ]*\\[\\[[\\t ]*${table}[\\t ]*\\]\\]`).test(header[0])) continue
    const start = header.index
    const end = headers[i + 1]?.index ?? toml.length
    const block = toml.slice(start, end)
    let parsed
    try { parsed = parse(block)[table] } catch { continue }
    if (!Array.isArray(parsed) || parsed.length !== 1 || parsed[0].binding !== binding || parsed[0][field] !== previousId) continue
    const matches = [...block.matchAll(new RegExp(`^([\\t ]*${field}[\\t ]*=[\\t ]*)(['"])([^'"\\r\\n]*)(\\2)([\\t ]*(?:#[^\\r\\n]*)?\\r?)$`, 'gm'))]
    if (matches.length !== 1 || matches[0][3] !== previousId) throw new StepError('无法唯一定位目标 ID，请手动配置')
    const match = matches[0]
    const offset = start + match.index + match[1].length + match[2].length
    replacements.push({ start: offset, end: offset + previousId.length })
  }
  if (replacements.length !== 1) throw new StepError('无法唯一定位目标 ID，请手动配置')
  const location = replacements[0]
  return toml.slice(0, location.start) + nextId + toml.slice(location.end)
}

/** 只替换两个已识别目标ID，并复核完整结构中没有其它变化。 */
export function patchBindingIds(toml, resolved) {
  const bindings = readBindings(toml)
  if (!D1_ID.test(resolved.db.id) || !KV_ID.test(resolved.kv.id)) throw new StepError('资源 ID 无效')
  let patched = replaceId(toml, 'd1_databases', bindings.db.binding, 'database_id', bindings.db.id, resolved.db.id)
  patched = replaceId(patched, 'kv_namespaces', bindings.kv.binding, 'id', bindings.kv.id, resolved.kv.id)
  const expected = document(toml)
  target(expected.d1_databases, bindings.db.binding).database_id = resolved.db.id
  target(expected.kv_namespaces, bindings.kv.binding).id = resolved.kv.id
  if (!isDeepStrictEqual(document(patched), expected)) throw new StepError('配置结构校验失败')
  return patched
}

/** 唯一发布步骤；runCli/writeConfig均可离线注入，秘密只提示人工设置。 */
export async function runSetup({ toml, runCli, writeConfig, resourcesOnly = false, log = () => {} }) {
  try {
    const bindings = readBindings(toml)
    const resolved = await resolveResources(bindings, runCli)
    await writeConfig(patchBindingIds(toml, resolved))
    if (resourcesOnly) return
    await call(runCli, ['d1', 'migrations', 'apply', bindings.db.binding, '--remote'], '数据库迁移失败')
    log('应用唯一 secret 请人工执行：npm exec -- wrangler secret put TOKEN_PASSPHRASE；先隔离访问再初始化。')
    await call(runCli, ['deploy'], 'Worker 部署失败')
    log('部署步骤已执行。请在控制台查看地址，先完成访问隔离及 /setup，再公开访问。')
  } catch (error) {
    throw error instanceof StepError ? error : new StepError('部署步骤失败')
  }
}

async function main() {
  await runSetup({
    toml: readFileSync(CONFIG_PATH, 'utf8'),
    writeConfig: value => writeFileSync(CONFIG_PATH, value),
    resourcesOnly: process.argv.includes('--resources-only'),
    log: message => process.stdout.write(`${message}\n`),
    runCli: async args => {
      if (!existsSync(WRANGLER_BIN)) throw new StepError('缺少 Wrangler，请先执行 npm ci')
      return execFileSync(process.execPath, [WRANGLER_BIN, ...args], {
        cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      })
    },
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`${error instanceof StepError ? error.message : '部署步骤失败'}\n`)
    process.exitCode = 1
  })
}
