import { describe, it, expect } from 'vitest'
import { loadConfig, ConfigError, REQUIRED_SECRETS, MIN_PASSPHRASE_LENGTH } from '../src/config'

const base = {
  TOKEN_PASSPHRASE: 'test-passphrase-for-cf-hub-vitest-suite',
  SUBREQUEST_BUDGET: '50',
}

describe('loadConfig', () => {
  it('D1 预算独立默认50，可显式配置；非法值 fail-closed', () => {
    expect((loadConfig(base) as any).D1_QUERY_BUDGET).toBe(50)
    expect((loadConfig({ ...base, D1_QUERY_BUDGET: '12' } as any) as any).D1_QUERY_BUDGET).toBe(12)
    for (const value of ['0', '-1', '1e3', 'bad']) expect(() => loadConfig({ ...base, D1_QUERY_BUDGET: value } as any)).toThrow(ConfigError)
  })
  it('REQUIRED_SECRETS 恰为 [TOKEN_PASSPHRASE]', () => {
    expect(REQUIRED_SECRETS).toEqual(['TOKEN_PASSPHRASE'])
  })

  it('缺 TOKEN_PASSPHRASE 抛 ConfigError（fail-closed）', () => {
    expect(() => loadConfig({} as any)).toThrow(ConfigError)
  })

  it('TOKEN_PASSPHRASE 为空串抛 ConfigError', () => {
    expect(() => loadConfig({ ...base, TOKEN_PASSPHRASE: '' } as any)).toThrow(ConfigError)
  })

  it('TOKEN_PASSPHRASE 为纯空白抛 ConfigError', () => {
    expect(() => loadConfig({ ...base, TOKEN_PASSPHRASE: '   ' } as any)).toThrow(ConfigError)
  })

  it('MIN_PASSPHRASE_LENGTH 是导出常量', () => {
    expect(MIN_PASSPHRASE_LENGTH).toBe(32)
  })
  it('口令短于 32 字符抛 ConfigError', () => {
    expect(() => loadConfig({ ...base, TOKEN_PASSPHRASE: 'a'.repeat(31) } as any))
      .toThrow(ConfigError)
  })
  it('口令恰好 32 字符通过', () => {
    expect(loadConfig({ ...base, TOKEN_PASSPHRASE: 'a'.repeat(32) } as any).TOKEN_PASSPHRASE)
      .toBe('a'.repeat(32))
  })
  it('错误文案不含口令本身', () => {
    try { loadConfig({ ...base, TOKEN_PASSPHRASE: 'short' } as any) } catch (e) {
      expect((e as Error).message).not.toContain('short')
    }
  })

  it('SUBREQUEST_BUDGET 默认 50', () => {
    expect(loadConfig(base as any).SUBREQUEST_BUDGET).toBe(50)
  })

  it('SUBREQUEST_BUDGET 读配置', () => {
    expect(loadConfig({ ...base, SUBREQUEST_BUDGET: '1000' } as any).SUBREQUEST_BUDGET).toBe(1000)
  })

  it('SUBREQUEST_BUDGET 非正整数串抛 ConfigError', () => {
    for (const bad of ['50abc', '1e3', '-1', '0']) {
      expect(() => loadConfig({ ...base, SUBREQUEST_BUDGET: bad } as any)).toThrow(ConfigError)
    }
  })

  it('TOKEN_PASSPHRASE 原样返回（不 trim）', () => {
    expect(loadConfig(base as any).TOKEN_PASSPHRASE).toBe(base.TOKEN_PASSPHRASE)
  })
})