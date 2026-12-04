import { beforeAll, describe, expect, it, vi } from 'vitest'

const cli = vi.hoisted(() => vi.fn(() => { throw new Error('test-only import CLI sentinel') }))
vi.mock('node:child_process', () => ({ execFileSync: cli }))

interface Bindings {
  workerName: string
  db: { binding: string; name: string; id: string }
  kv: { binding: string; id: string }
}
type RunCli = (args: string[]) => Promise<string>
interface SetupModule {
  readBindings(toml: string): Bindings
  resolveResources(bindings: Bindings, runCli: RunCli): Promise<Bindings>
  patchBindingIds(toml: string, resolved: Bindings): string
  runSetup(options: { toml: string; runCli: RunCli; writeConfig: (value: string) => void; resourcesOnly?: boolean; log?: (value: string) => void }): Promise<void>
}
let setup: SetupModule
const ZERO_DB = '00000000-0000-0000-0000-000000000000'
const ZERO_KV = '00000000000000000000000000000000'
const DB_ID = '11111111-1111-4111-8111-111111111111'
const KV_ID = '11111111111111111111111111111111'
const OTHER_KV_ID = '22222222222222222222222222222222'
const template = `name = 'custom-worker'
[[d1_databases]]
binding = 'OTHER'
database_name = 'unrelated'
database_id = '33333333-3333-4333-8333-333333333333'
[[d1_databases]]
  binding = 'DB'
  database_name = 'custom-db'
  database_id = '${ZERO_DB}' # keep this comment
[[kv_namespaces]]
binding = 'OTHER_KV'
id = '${OTHER_KV_ID}'
[[kv_namespaces]]
  binding = 'RATE_LIMIT'
  id = '${ZERO_KV}' # keep KV comment
[vars]
id = '${OTHER_KV_ID}'
`

beforeAll(async () => {
  const exitCode = process.exitCode
  try {
    const modulePath = new URL('../../scripts/setup.mjs', import.meta.url).href
    setup = await import(modulePath) as SetupModule
  } finally {
    process.exitCode = exitCode
  }
})

function available() {
  expect(typeof setup.readBindings).toBe('function')
  expect(typeof setup.resolveResources).toBe('function')
  expect(typeof setup.patchBindingIds).toBe('function')
  expect(typeof setup.runSetup).toBe('function')
}

function lists(db: unknown[], kv: unknown[]) {
  const calls: string[][] = []
  const runCli: RunCli = async args => {
    calls.push(args)
    if (args.join(' ') === 'd1 list --json') return JSON.stringify(db)
    if (args.join(' ') === 'kv namespace list') return JSON.stringify(kv)
    return ''
  }
  return { calls, runCli }
}

describe('部署脚本：离线 Node 契约', () => {
  it('import不执行CLI或部署', () => {
    expect(cli.mock.calls.length).toBe(0)
  })
  it('结构解析选择目标binding，支持单引号、缩进和多个资源块', () => {
    available()
    expect(setup.readBindings(template)).toEqual({ workerName: 'custom-worker', db: { binding: 'DB', name: 'custom-db', id: ZERO_DB }, kv: { binding: 'RATE_LIMIT', id: ZERO_KV } })
  })
  it('现有有效ID优先，即使名称不同也零create', async () => {
    available()
    const source = template.replace(ZERO_DB, DB_ID).replace(ZERO_KV, KV_ID)
    const fake = lists([{ name: 'renamed-db', uuid: DB_ID }], [{ title: 'renamed-kv', id: KV_ID }])
    expect(await setup.resolveResources(setup.readBindings(source), fake.runCli)).toEqual(setup.readBindings(source))
    expect(fake.calls).toEqual([['d1', 'list', '--json'], ['kv', 'namespace', 'list']])
  })
  it('相似后缀namespace不抢精确候选，按binding/worker精确选择', async () => {
    available()
    const fake = lists([{ name: 'custom-db', uuid: DB_ID }], [{ title: 'AAA-RATE_LIMIT', id: OTHER_KV_ID }, { title: 'custom-worker-RATE_LIMIT', id: KV_ID }])
    const resolved = await setup.resolveResources(setup.readBindings(template), fake.runCli)
    expect(resolved.kv.id).toBe(KV_ID)
    expect(fake.calls.some(args => args.includes('create'))).toBe(false)
  })
  it('仅有相似后缀时创建自己namespace，不认领别的Worker资源', async () => {
    available()
    let reads = 0
    const calls: string[][] = []
    const runCli: RunCli = async args => {
      calls.push(args)
      if (args[0] === 'd1') return JSON.stringify([{ name: 'custom-db', uuid: DB_ID }])
      if (args.includes('create')) return ''
      reads++
      return JSON.stringify([{ title: 'AAA-RATE_LIMIT', id: OTHER_KV_ID }, ...(reads > 1 ? [{ title: 'custom-worker-RATE_LIMIT', id: KV_ID }] : [])])
    }
    expect((await setup.resolveResources(setup.readBindings(template), runCli)).kv.id).toBe(KV_ID)
    expect(calls).toContainEqual(['kv', 'namespace', 'create', 'RATE_LIMIT'])
  })
  it.each(['db', 'kv'])('多个精确候选%s歧义时固定错误、不创建、不写配置', async target => {
    available()
    const fake = lists(target === 'db' ? [{ name: 'custom-db', uuid: DB_ID }, { name: 'custom-db', uuid: '44444444-4444-4444-8444-444444444444' }] : [{ name: 'custom-db', uuid: DB_ID }],
      target === 'kv' ? [{ title: 'RATE_LIMIT', id: KV_ID }, { title: 'custom-worker-RATE_LIMIT', id: OTHER_KV_ID }] : [])
    const written: string[] = []
    await expect(setup.runSetup({ toml: template, runCli: fake.runCli, writeConfig: value => { written.push(value) }, resourcesOnly: true })).rejects.toThrow('资源身份不明确')
    expect(fake.calls.some(args => args.includes('create'))).toBe(false)
    expect(written).toEqual([])
  })
  it('列表返回占位ID不能被当成已创建真实资源', async () => {
    available()
    const fake = lists([{ name: 'custom-db', uuid: ZERO_DB }], [{ title: 'RATE_LIMIT', id: ZERO_KV }])
    const written: string[] = []
    await expect(setup.runSetup({ toml: template, runCli: fake.runCli, writeConfig: value => { written.push(value) }, resourcesOnly: true })).rejects.toThrow('资源列表格式无效')
    expect(written).toEqual([])
  })
  it('只修改目标ID，保留其它binding、变量、注释、单引号和缩进原文', async () => {
    available()
    const fake = lists([{ name: 'custom-db', uuid: DB_ID }], [{ title: 'RATE_LIMIT', id: KV_ID }])
    const resolved = await setup.resolveResources(setup.readBindings(template), fake.runCli)
    const patched = setup.patchBindingIds(template, resolved)
    expect(patched).toBe(template.replace(ZERO_DB, DB_ID).replace(ZERO_KV, KV_ID))
    expect(setup.readBindings(patched).db.id).toBe(DB_ID)
  })
  it('其它数据库名称等于目标binding时迁移身份碰撞，资源操作前拒绝', async () => {
    available()
    const source = template.replace("database_name = 'unrelated'", "database_name = 'DB'")
    const fake = lists([], [])
    const written: string[] = []
    await expect(setup.runSetup({ toml: source, runCli: fake.runCli, writeConfig: value => { written.push(value) } })).rejects.toThrow('数据库迁移身份不明确')
    expect(fake.calls).toEqual([])
    expect(written).toEqual([])
  })
  it('自定义数据库名称仍按DB绑定迁移，统一步骤先写配置再迁移再部署', async () => {
    available()
    const fake = lists([{ name: 'custom-db', uuid: DB_ID }], [{ title: 'RATE_LIMIT', id: KV_ID }])
    const events: string[] = []
    await setup.runSetup({ toml: template, writeConfig: () => { events.push('write') }, log: () => {}, runCli: async args => {
      if (args.includes('migrations')) events.push('migrate')
      if (args[0] === 'deploy') events.push('deploy')
      return fake.runCli(args)
    } })
    expect(events).toEqual(['write', 'migrate', 'deploy'])
    expect(fake.calls).toContainEqual(['d1', 'migrations', 'apply', 'DB', '--remote'])
  })
  it('resourcesOnly只解析/确保/写配置，不迁移或部署', async () => {
    available()
    const fake = lists([{ name: 'custom-db', uuid: DB_ID }], [{ title: 'RATE_LIMIT', id: KV_ID }])
    const written: string[] = []
    await setup.runSetup({ toml: template, runCli: fake.runCli, writeConfig: value => { written.push(value) }, resourcesOnly: true, log: () => {} })
    expect(written).toHaveLength(1)
    expect(fake.calls).toEqual([['d1', 'list', '--json'], ['kv', 'namespace', 'list']])
  })
  it.each(['cli', 'json', 'create'])('%s失败只出固定错误，不输出原始stderr/JSON/token或继续部署', async kind => {
    available()
    const canary = 'test-token-do-not-print'
    const messages: string[] = []
    const calls: string[][] = []
    const written: string[] = []
    const runCli: RunCli = async args => {
      calls.push(args)
      if (kind === 'json') return canary
      if (kind === 'create' && args.includes('list')) return '[]'
      throw Object.assign(new Error(canary), { stderr: `Authorization: Bearer ${canary}` })
    }
    let caught: unknown
    try {
      await setup.runSetup({ toml: template, runCli, writeConfig: value => { written.push(value) }, resourcesOnly: true, log: value => { messages.push(value) } })
    } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(Error)
    expect(String(caught)).not.toContain(canary)
    expect((caught as Error).cause).toBeUndefined()
    expect(messages.join('')).not.toContain(canary)
    expect(written).toEqual([])
    expect(calls.some(args => args[0] === 'deploy')).toBe(false)
  })
})
