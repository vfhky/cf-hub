/**
 * 仪表盘页面装配（spec §1、§2；plan Task 12/13 的汇聚点）。
 *
 * `/dashboard`、`/zones`、`/worker-domains` 三个入口共用**同一份**跨账号视图：
 * 两个模块的数据都经 `dashboardPage` 渲染（页面只读 D1，永不实时打 CF，spec §10）。
 *
 * 刻意不在这里合并两个模块的 GET 处理器：那会复制一遍 `setCookie` 与
 * `ZoneView`/`WorkerDomainView` 的装配逻辑。改为各模块导出一个纯装配函数
 * （`renderZonePage` / `renderWorkerDomainPage`），本文件与模块路由都调它——
 * 二次确认 token 的 Cookie 仍由各路由自己下发（`path` 不同：`/zones` 与
 * `/worker-domains`），故双提交的"期望值侧"依旧落在各自前缀下。
 *
 * 不变量：
 * - 不读 env、不打 CF、不写 D1：只读模块传入的行数据。
 * - 不回显 Token 明文/密文/nonce/配置值（A1）。
 */

import { dashboardPage, type AccountOption, type WorkerDomainView, type ZoneView } from './dashboard'
import type { AccountRowView } from './accounts'
import { newConfirmToken } from '../services/mutation'
import { capabilityNote } from '../modules/zone/shared'
import type { AccountRow, ZoneRow } from '../modules/zone/routes'
import type { AccountRow as WorkerAccountRow, WorkerDomainRow } from '../modules/workers-domain/routes'

/** 两个模块的账号行形状相同（`accounts` 表同一份），页面装配只需一种。 */
export type AnyAccountRow = AccountRow | WorkerAccountRow

export interface DashboardData {
  /** Zone 区块；省略则不渲染该面板。 */
  zones?: ZoneView[]
  workerDomains: WorkerDomainView[]
  accounts: AccountOption[]
  /** 账号面板（含 CF Account ID 与权限）；缺省则不渲染该面板。 */
  accountRows?: AccountRowView[]
  /** 建 Zone / 建自定义域表单的二次确认 token（一次性、不进审计/日志）。 */
  confirmToken: string
  /** 提示信息（固定串）；无则不渲染。 */
  notice?: string
  /** 提示信息的 HTML 片段（已由管线脱敏）；优先于 `notice`。 */
  noticeHtml?: string
}

/** 渲染跨账号仪表盘 HTML（两个模块的数据同在一页）。 */
export function renderDashboard(data: DashboardData): string {
  return dashboardPage({
    zones: data.zones,
    // 显式传数组（而不是 undefined）：`/dashboard` 两个区块都要出现。
    workerDomains: data.workerDomains,
    accounts: data.accounts,
    accountRows: data.accountRows,
    confirmToken: data.confirmToken,
    notice: data.notice,
  })
}

/** 生成本页的二次确认 token（全页共用一个，见各模块路由的说明）。 */
export function newDashboardConfirmToken(): string {
  return newConfirmToken()
}

/**
 * 装配 Zone 区块（`/zones` 与 `/dashboard` 共用同一份行映射）。
 *
 * 纯函数：只读传入的行，不打 CF、不写 D1、不碰 Cookie。
 */
export function renderZonePage(
  accounts: AccountRow[],
  zones: ZoneRow[],
  confirmToken: string,
  noticeHtml?: string,
): string {
  const views: ZoneView[] = zones.map((z) => {
    const acct = accounts.find((a) => a.id === z.account_id)
    return {
      accountName: acct?.name ?? z.account_id,
      zoneId: z.zone_id,
      name: z.name,
      status: z.status,
      assignedNs: z.assigned_ns,
      capabilityNote: capabilityNote(acct?.scopes ?? null, acct?.scopes_probed_at ?? null),
      confirmToken,
    }
  })
  return dashboardPage({
    zones: views,
    accounts: accounts.map((a) => ({ id: a.id, name: a.name })),
    accountRows: accounts.map((a) => ({
      id: a.id,
      name: a.name,
      cfAccountId: a.cf_account_id,
      scopes: a.scopes,
    })),
    confirmToken,
    noticeHtml,
  })
}

/** 装配 Workers 自定义域区块（`/worker-domains` 与 `/dashboard` 共用）。 */
export function renderWorkerDomainPage(
  accounts: WorkerAccountRow[],
  domains: WorkerDomainRow[],
  confirmToken: string,
  noticeHtml?: string,
): string {
  const views: WorkerDomainView[] = domains.map((d) => {
    const acct = accounts.find((a) => a.id === d.account_id)
    return {
      accountName: acct?.name ?? d.account_id,
      domain: d.domain,
      workerName: d.worker_name,
      zone: d.zone,
      status: d.status,
      capabilityNote: capabilityNote(acct?.scopes ?? null, acct?.scopes_probed_at ?? null),
      confirmToken,
    }
  })
  return dashboardPage({
    // 该页只展示自定义域：省略 zones 以隐藏 Zone 面板（否则会出现一个空的 Zone 区块）。
    zones: undefined,
    workerDomains: views,
    accounts: accounts.map((a) => ({ id: a.id, name: a.name })),
    accountRows: accounts.map((a) => ({
      id: a.id,
      name: a.name,
      cfAccountId: a.cf_account_id,
      scopes: a.scopes,
    })),
    confirmToken,
    noticeHtml,
    pageTitle: 'Workers 自定义域 · cf-hub',
    pageHeading: 'Workers 自定义域（跨账号）',
    pageLede: '所有账号的 Workers 自定义域一屏看全；页面只读 D1，不实时打 CF API。',
  })
}

/** 跨账号仪表盘的数据源：两个模块各自的行（只读 D1，不打 CF）。 */
export interface DashboardRows {
  accounts: AccountRow[]
  zones: ZoneRow[]
  domains: WorkerDomainRow[]
}

/** 渲染 `/dashboard`：两个模块的数据同在一页（spec §1 的统一视图）。 */
export function renderDashboardFromRows(rows: DashboardRows, confirmToken: string): string {
  const accountOptions: AccountOption[] = rows.accounts.map((a) => ({ id: a.id, name: a.name }))
  const accountRows: AccountRowView[] = rows.accounts.map((a) => ({
    id: a.id,
    name: a.name,
    cfAccountId: a.cf_account_id,
    scopes: a.scopes,
  }))
  const zoneViews: ZoneView[] = rows.zones.map((z) => {
    const acct = rows.accounts.find((a) => a.id === z.account_id)
    return {
      accountName: acct?.name ?? z.account_id,
      zoneId: z.zone_id,
      name: z.name,
      status: z.status,
      assignedNs: z.assigned_ns,
      capabilityNote: capabilityNote(acct?.scopes ?? null, acct?.scopes_probed_at ?? null),
      confirmToken,
    }
  })
  const domainViews: WorkerDomainView[] = rows.domains.map((d) => {
    const acct = rows.accounts.find((a) => a.id === d.account_id)
    return {
      accountName: acct?.name ?? d.account_id,
      domain: d.domain,
      workerName: d.worker_name,
      zone: d.zone,
      status: d.status,
      capabilityNote: capabilityNote(acct?.scopes ?? null, acct?.scopes_probed_at ?? null),
      confirmToken,
    }
  })
  return renderDashboard({
    zones: zoneViews,
    workerDomains: domainViews,
    accounts: accountOptions,
    accountRows,
    confirmToken,
  })
}
