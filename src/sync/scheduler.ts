/** 有界候选与单页片段轮转；活动run和保鲜目标共享唯一全局租约及两类预算。 */
import { query } from '../db/client'
import { SYNC_LIMITS } from '../config'
import type { ModuleDefinition, ModuleSyncDeps } from '../modules/types'
import type { Budget } from '../services/budget'
import { decodeSyncScope, encodeSyncScope } from './scope'
import { runSync } from './runner'

interface Candidate { scope_key: string; run_id: string | null; last_attempt_at: string; family_last_attempt_at: string }
interface Family {
  definition: ModuleDefinition & { createSync: NonNullable<ModuleDefinition['createSync']> }
  taskId: string
  mode: 'account' | 'zone'
  completed: Set<string>
  touched: Map<string, number>
}

async function candidates(db: D1Database, family: Family): Promise<Candidate[]> {
  const scopeKey = 'scopes.scope_key'
  const json = (path: string) => `CASE WHEN json_valid(${scopeKey}) THEN json_extract(${scopeKey}, '${path}') END`
  const length = `CASE WHEN json_valid(${scopeKey}) THEN json_array_length(${scopeKey}) END`
  const fresh = family.mode === 'account' ? 'SELECT ? AS scope_key'
    : `SELECT json_array(account_id, zone_id) AS scope_key FROM operation_state
      WHERE module = ? AND operation = 'read' AND zone_id IS NOT NULL`
  const alive = family.mode === 'account'
    ? `(${scopeKey} = ? OR (${length} = 1 AND EXISTS (SELECT 1 FROM accounts WHERE id = ${json('$[0]')})))`
    : `(${length} = 2 AND EXISTS (SELECT 1 FROM zones JOIN accounts ON accounts.id = zones.account_id
      WHERE zones.account_id = ${json('$[0]')} AND zones.zone_id = ${json('$[1]')}))`
  return query<Candidate>(db, `WITH scopes AS (
    SELECT scope_key FROM sync_runs WHERE task = ? ${family.mode === 'zone' ? "AND status IN ('partial', 'running')" : ''} UNION ${fresh}
  ), history AS (
    SELECT scope_key, MAX(COALESCE(last_attempt_at, started_at, '')) AS last_attempt_at
    FROM sync_runs WHERE task = ? GROUP BY scope_key
  ), active AS (
    SELECT id, scope_key, next_attempt_at, ROW_NUMBER() OVER (PARTITION BY scope_key ORDER BY started_at, id) AS position
    FROM sync_runs WHERE task = ? AND status IN ('partial', 'running')
  ) SELECT scopes.scope_key, active.id AS run_id, COALESCE(history.last_attempt_at, '') AS last_attempt_at,
    (SELECT COALESCE(MAX(last_attempt_at), '') FROM history) AS family_last_attempt_at
    FROM scopes LEFT JOIN history ON history.scope_key = scopes.scope_key
    LEFT JOIN active ON active.scope_key = scopes.scope_key AND active.position = 1
    WHERE ${alive} AND (active.next_attempt_at IS NULL OR active.next_attempt_at <= ?)
      AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value = scopes.scope_key)
    ORDER BY last_attempt_at, scopes.scope_key LIMIT ?`,
    family.taskId, family.mode === 'account' ? encodeSyncScope() : family.definition.manifest.id,
    family.taskId, family.taskId, ...(family.mode === 'account' ? [encodeSyncScope()] : []),
    new Date().toISOString(), JSON.stringify([...family.completed]), SYNC_LIMITS.candidateLimit)
}

export async function runScheduledTasks(
  db: D1Database,
  ctx: { waitUntil: (promise: Promise<unknown>) => void },
  definitions: readonly ModuleDefinition[],
  deps: ModuleSyncDeps,
  budget: Budget,
  d1Budget: Budget,
): Promise<void> {
  const families: Family[] = definitions.flatMap(definition => {
    const { createSync } = definition, sync = definition.manifest.sync
    return sync === undefined || createSync === undefined ? [] : [{ definition: { ...definition, createSync },
      taskId: sync.taskId, mode: sync.scope, completed: new Set<string>(), touched: new Map<string, number>() }]
  })
  let ordinal = 0
  async function choose(family: Family): Promise<Candidate | undefined> {
    if (d1Budget.remaining < SYNC_LIMITS.startD1 + SYNC_LIMITS.pageD1 + SYNC_LIMITS.finishD1 + 1) return undefined
    const rows = await candidates(db, family)
    rows.sort((a, b) => a.last_attempt_at.localeCompare(b.last_attempt_at)
      || (family.touched.get(a.scope_key) ?? 0) - (family.touched.get(b.scope_key) ?? 0)
      || a.scope_key.localeCompare(b.scope_key))
    return rows[0]
  }
  async function slice(family: Family, candidate: Candidate): Promise<boolean> {
    const scope = decodeSyncScope(candidate.scope_key)
    const task = family.definition.createSync(deps, scope)
    if (task.taskId !== family.taskId || encodeSyncScope(task.scope) !== candidate.scope_key) throw new Error('同步元数据与工厂不一致')
    if (budget.remaining < (task.minimumCfCalls ?? 1)
      || d1Budget.remaining < SYNC_LIMITS.startD1 + SYNC_LIMITS.pageD1 + SYNC_LIMITS.finishD1 + (task.minimumCfCalls ?? 1) - 1) {
      family.completed.add(candidate.scope_key)
      return true
    }
    const result = await runSync(db, ctx, { task, ...(candidate.run_id === null ? {} : { runId: candidate.run_id }),
      budget, d1Budget, maxPages: 1 })
    if (result.status === 'busy') return false
    family.touched.set(candidate.scope_key, ++ordinal)
    if (result.status !== 'partial') family.completed.add(candidate.scope_key)
    return true
  }
  // 首轮每个可执行家族最多一页；剩余片段按持久历史和本轮同分轮转。
  const first: { family: Family; candidate: Candidate }[] = []
  for (const family of families) {
    const candidate = await choose(family)
    if (candidate) first.push({ family, candidate })
  }
  first.sort((a, b) => a.candidate.family_last_attempt_at.localeCompare(b.candidate.family_last_attempt_at) || a.family.taskId.localeCompare(b.family.taskId))
  for (const item of first) if (!await slice(item.family, item.candidate)) return
  const sliceLimit = d1Budget.remaining
  for (let i = 0; i < sliceLimit && !budget.exhausted; i++) {
    const available: { family: Family; candidate: Candidate }[] = []
    for (const family of families) {
      const candidate = await choose(family)
      if (candidate) available.push({ family, candidate })
    }
    available.sort((a, b) => a.candidate.last_attempt_at.localeCompare(b.candidate.last_attempt_at)
      || (a.family.touched.get(a.candidate.scope_key) ?? 0) - (b.family.touched.get(b.candidate.scope_key) ?? 0)
      || a.family.taskId.localeCompare(b.family.taskId))
    const next = available[0]
    if (!next || !await slice(next.family, next.candidate)) break
  }
}
