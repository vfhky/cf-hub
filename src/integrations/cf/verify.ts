/** 新账号只验证目标账号的 Zone 列表请求，不宣称已验证所有读写权限。 */
import { cfRequestWithToken } from './client'
import { CfError } from './errors'
import { readCfResult } from './response'
import { parseZoneResult, assertZoneAccount } from './resources'
import type { Budget } from '../../services/budget'

export interface TokenVerifyResult {
  ok: boolean
  status: number | null
}

export class TokenVerifyError extends Error {
  constructor() {
    super('Token 校验失败')
    this.name = 'TokenVerifyError'
  }
}

export async function verifyToken(token: string, accountId: string, budget: Budget): Promise<TokenVerifyResult> {
  try {
    const params = new URLSearchParams({ 'account.id': accountId, per_page: '5' })
    const res = await cfRequestWithToken(token, `/zones?${params}`, budget)
    if (!res.ok) return { ok: false, status: res.status }
    const zones = await readCfResult(res, value => {
      if (!Array.isArray(value)) throw new CfError('other', res.status)
      return parseZoneResult(value)
    })
    assertZoneAccount(zones, accountId)
    return { ok: true, status: res.status }
  } catch (error) {
    return { ok: false, status: error instanceof CfError ? error.status : null }
  }
}
