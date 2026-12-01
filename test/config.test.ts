import { describe, it, expect } from 'vitest'
import { loadConfig, ConfigError } from '../src/config'

const base = {
  SESSION_SECRET: 's'.repeat(32),
  TOKEN_ENC_KEY: 'k'.repeat(32),
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD_HASH: 'h',
  SUBREQUEST_BUDGET: '50',
}

describe('loadConfig', () => {
  it('缺 SESSION_SECRET 抛 ConfigError（fail-closed）', () => {
    const { SESSION_SECRET, ...rest } = base
    expect(() => loadConfig(rest as any)).toThrow(ConfigError)
  })
  it('ADMIN_USERNAME 为空抛 ConfigError', () => {
    expect(() => loadConfig({ ...base, ADMIN_USERNAME: '' } as any)).toThrow(ConfigError)
  })
  it('SUBREQUEST_BUDGET 默认 50', () => {
    expect(loadConfig(base as any).SUBREQUEST_BUDGET).toBe(50)
  })
  it('SUBREQUEST_BUDGET 读配置', () => {
    expect(loadConfig({ ...base, SUBREQUEST_BUDGET: '1000' } as any).SUBREQUEST_BUDGET).toBe(1000)
  })
})