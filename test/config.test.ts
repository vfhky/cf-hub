import { describe, it, expect } from 'vitest'
import { loadConfig, ConfigError, REQUIRED_SECRETS } from '../src/config'

const base = {
  TOKEN_PASSPHRASE: 'test-passphrase',
  SUBREQUEST_BUDGET: '50',
}

describe('loadConfig', () => {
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
    expect(loadConfig(base as any).TOKEN_PASSPHRASE).toBe('test-passphrase')
  })
})