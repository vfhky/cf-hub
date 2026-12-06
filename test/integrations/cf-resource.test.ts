import { describe, it, expect } from 'vitest'
import { parseZones, capabilityNote } from '../../src/modules/zone/shared'
import { parseWorkerDomains } from '../../src/modules/workers-domain/shared'
import { CfError } from '../../src/integrations/cf/errors'

const response = (result: unknown) => JSON.stringify({ success: true, result })

describe('CF 资源响应契约', () => {
  it.each([null, {}, { id: '', name: 'example.com' }, [{ id: 'z1', name: 'example.com' }, { name: 'invalid' }]])(
    'Zone 无效资源不能变成空成功：%j', value => {
      expect(() => parseZones(response(value))).toThrow(CfError)
    },
  )
  it('Zone 生命周期与 paused、account 分开解析', () => {
    const zones = parseZones(response({ id: 'z1', name: 'example.com', status: 'active', paused: true, account: { id: 'cf-a' } }))
    expect(zones[0]).toMatchObject({ status: 'active', paused: true, accountId: 'cf-a' })
  })
  it('Workers Domain 采用官方 id/hostname/service/enabled 字段', () => {
    expect(parseWorkerDomains(response({
      id: 'domain-id', hostname: 'app.example.com', service: 'worker-app',
      zone_name: 'example.com', zone_id: 'z1', enabled: false,
    }))[0]).toMatchObject({
      id: 'domain-id', name: 'app.example.com', workerName: 'worker-app',
      zoneName: 'example.com', zoneId: 'z1', status: 'disabled',
    })
  })
  it.each([{}, { hostname: 'app.example.com', service: 'worker-app' },
    { id: 'domain-id', hostname: 'app.example.com' }])('Domain 缺身份或 service 必须拒绝：%j', value => {
    expect(() => parseWorkerDomains(response(value))).toThrow(CfError)
  })
  it('能力提示按模块隔离，失败标记不冒充成功验证', () => {
    expect(capabilityNote('missing:Workers Scripts:Write', '2026-01-01T00:00:00Z', ['Zone:Read', 'Zone:Write']))
      .not.toContain('Workers')
    expect(capabilityNote('missing:Zone:Read', null, ['Zone:Read', 'Zone:Write']))
      .toContain('Zone:Read')
  })
  it('一次成功请求或空列表不能宣称全部权限正常', () => {
    expect(capabilityNote(null, '2026-01-01T00:00:00Z')).not.toContain('权限正常')
    expect(capabilityNote(null, null)).toBe('权限未验证')
  })
})
