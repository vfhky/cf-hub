/**
 * Zone 同步任务（spec §8、§10、§10.1；plan Task 12）。
 *
 * `work()` 返回**完整**工作项列表：每个账号一项。runner 按游标从 `work[cursor]`
 * 起逐项执行、耗尽标 `partial` 留游标（Task 10）——本文件**不自行按游标切片**
 * （双重跳过是 bug），但**必须自己扣预算**（C1：打一次 CF 就 `consume(1)`，
 * runner 把 `Budget` 传进 `run`，不替工作项扣）。
 *
 * 每个工作项做三件事：
 * 1. `cfRequest` 拉该账号的 zone 列表（一次 subrequest）；
 * 2. 失败按 `classifyError` 分类：403/9109 → `missing_scope` 记账到 `accounts`
 *    并缓存（UI 显示"该账号 Token 缺 X，已跳过"），本轮**不改 zones**；
 * 3. 成功 → upsert 每个 zone 到 D1（页面只读 D1，永不实时打 CF），并清除该账号
 *    的 `missing:` 标记（首次成功即恢复，spec §8）。
 *
 * 不变量：
 * - Token 明文只在 `cfRequest` 内存在（A1）；本文件不接触密文/明文，也不记审计
 *   以外的自由文本（审计只含账号 id 与固定动作名）。
 * - 解密失败（`DecryptError`）与账号行缺失（`CfError`）**不吞**：抛出后由 runner
 *   标 `failed`，绝不静默跳过账号（静默跳过会让"账号被删了"伪装成"没有 zone"）。
 */

import { cfRequest } from '../../integrations/cf/client'
import { cfErrorFromResponse, isCfFailure } from '../../integrations/cf/errors'
import { query, exec } from '../../db/client'
import { writeAudit } from '../../services/audit'
import type { Budget } from '../../services/budget'
import type { SyncTaskDef, SyncWorkItem } from '../types'
import { joinNs, parseZones, recordScopeResult } from './shared'

/** 同步任务标识（对应 `sync_runs.task`）。 */
export const ZONE_SYNC_TASK_ID = 'syncZones'

/** 账号行里本任务要读的列。 */
interface AccountRow {
  /** D1 行 id：工作项 key、取密文与解密 AAD 用它。 */
  id: string
  /** `accounts.cf_account_id`：CF API 路径里的账号段用它（不是行 id）。 */
  cf_account_id: string
}

/** 一次 CF 列表调用最多取多少条（CF 单页上限 50；够用且省预算）。 */
const ZONES_PER_PAGE = 50

/** 把该账号的 zone 列表同步进 D1（upsert，页面唯一数据源）。 */
async function syncAccountZones(
  db: D1Database,
  key: CryptoKey,
  account: { rowId: string; cfAccountId: string },
  now: string,
  budget: Budget,
): Promise<void> {
  // 一次 CF 列表调用 = 一个 subrequest（C1：显式扣减）。
  budget.consume(1)
  const res = await cfRequest(
    db,
    key,
    { rowId: account.rowId, accountId: account.cfAccountId },
    `/zones?per_page=${ZONES_PER_PAGE}`,
  )

  if (isCfFailure(res)) {
    const err = await cfErrorFromResponse(res)
    // 缺权限：记账 + 缓存，本轮跳过该账号（不改 zones）。
    await recordScopeResult(db, account.rowId, err.kind, now)
    if (err.kind === 'missing_scope') {
      // 审计只含账号 id 与固定动作名（不含响应体、不含 Token）。
      await writeAudit(db, {
        ts: now,
        jti: null,
        account: account.cfAccountId,
        action: 'zone.sync_missing_scope',
        target: null,
        result: 'failed',
        request_id: null,
      })
    }
    return
  }

  // 成功：清除该账号的 missing 标记（首次成功即恢复，spec §8）。
  await recordScopeResult(db, account.rowId, 'ok', now)

  const zones = parseZones(await res.text())
  for (const zone of zones) {
    // upsert：主键 (account_id, zone_id)。页面只读这张表，故每次同步覆盖为最新。
    // `zones.account_id` 是**外键指向 accounts.id**，故存行 id（不是 cf_account_id）。
    await exec(
      db,
      `INSERT INTO zones (account_id, zone_id, name, status, ns_delegation, assigned_ns,
                          expires_at, custom_domain_count, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, zone_id) DO UPDATE SET
         name = excluded.name,
         status = excluded.status,
         ns_delegation = excluded.ns_delegation,
         assigned_ns = excluded.assigned_ns,
         expires_at = excluded.expires_at,
         synced_at = excluded.synced_at`,
      account.rowId,
      zone.id,
      zone.name,
      zone.status,
      zone.ns_delegation ?? null,
      joinNs(zone.name_servers),
      zone.expires_at ?? null,
      // CF 的 zone 列表接口不返回"自定义域计数"字段（建 Zone 的响应也没有），
      // 故该列保持默认 0——不是漏填，是平台不提供（spec §11 保留该列）。
      0,
      now,
    )
  }
}

/**
 * Zone 同步任务。
 *
 * `work()` 每次调用都重新读 `accounts`：新账号加进来无需改代码，删掉的账号自然
 * 不再出现（不为已删账号留孤儿工作项）。
 */
export const syncZones: SyncTaskDef = {
  taskId: ZONE_SYNC_TASK_ID,
  work: async (): Promise<SyncWorkItem[]> => {
    // 依赖经模块级注入（见下方 `setZoneSyncRuntime`）：`SyncTaskDef.work()` 不带
    // 参数，而同步要用的 `db` / `key` 是运行时资源。
    const runtime = zoneSyncRuntime
    if (runtime === undefined) return []
    const { db, key } = runtime
    const accounts = await query<AccountRow>(db, 'SELECT id, cf_account_id FROM accounts')
    // 每个账号一个工作项；时间在该账号真正执行时取，与它的同步时间一致。
    // `budget` 由 runner 传入，工作项内 `consume(1)`（C1）。
    //
    // **两种 id 不混用**：工作项 `key` 与 `rowId` 是 D1 行 id（取密文 + 解密 AAD），
    // `cfAccountId` 是 `accounts.cf_account_id`——CF API 路径里的账号段用它。
    // 用行 id 拼路径会让每个 CF 调用都打到不存在的账号（Task 15 修复的缺陷）。
    return accounts.map((row) => ({
      key: row.id,
      run: (budget) =>
        syncAccountZones(
          db,
          key,
          { rowId: row.id, cfAccountId: row.cf_account_id },
          new Date().toISOString(),
          budget,
        ),
    }))
  },
}

/**
 * 运行时注入点（`index.ts` 在启动时 `setZoneSyncRuntime`）。
 *
 * `SyncTaskDef.work()` 不带参数（Task 10 的契约），而同步要用的 `db` / `key`
 * 是运行时资源。这里用**模块级注入**而不是读 env：与 `ModuleDeps` 的窄注入同一
 * 精神——模块拿不到 `Config`，只拿到用得到的那两样。
 *
 * 未注入时 `work()` 返回空列表（不是抛错）：Cron 在 fail-closed 分支前不会走到
 * 这里，空列表是"没有可跑的工作"而非"放行"。
 */
export interface ZoneSyncRuntime {
  db: D1Database
  /** 由 `TOKEN_PASSPHRASE` 派生的 AES 密钥（`cfRequest` 解密用）。 */
  key: CryptoKey
}

let zoneSyncRuntime: ZoneSyncRuntime | undefined

/** 注入同步运行时（`index.ts` 启动时调用一次）。 */
export function setZoneSyncRuntime(runtime: ZoneSyncRuntime): void {
  zoneSyncRuntime = runtime
}
