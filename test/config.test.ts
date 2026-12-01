import { describe, it, expect } from 'vitest'
import { loadConfig, ConfigError } from '../src/config'

const base = {
  SESSION_SECRET: 's'.repeat(32),
  TOKEN_ENC_KEY: 'k'.repeat(32),
  ADMIN_USERNAME: 'admin',
  // 形状合法的 hash（非真实凭据，只用于配置校验测试）。
  ADMIN_PASSWORD_HASH:
    'pbkdf2-sha256$600000$Fci2fARiCZUVxb784LYkeA==$bLp5oID/aqc/KS7sMm/iDLRGpqeYUySzbAAHfDNGVzc=',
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

  // 长度校验：必须在启动期拦住，否则 importKey 会让每个请求 500。
  it('TOKEN_ENC_KEY 不是 32 字节抛 ConfigError', () => {
    expect(() => loadConfig({ ...base, TOKEN_ENC_KEY: 'k'.repeat(44) } as any)).toThrow(ConfigError)
    expect(() => loadConfig({ ...base, TOKEN_ENC_KEY: 'k'.repeat(31) } as any)).toThrow(ConfigError)
  })
  it('TOKEN_ENC_KEY 按 UTF-8 字节数校验（非 ASCII 占多字节）', () => {
    // 16 个汉字 = 48 字节，字符数虽为 16 也不合法。
    expect(() => loadConfig({ ...base, TOKEN_ENC_KEY: '密'.repeat(16) } as any)).toThrow(ConfigError)
  })
  it('TOKEN_ENC_KEY 恰好 32 字节时通过', () => {
    expect(loadConfig({ ...base, TOKEN_ENC_KEY: '0123456789abcdef0123456789abcdef' } as any)
      .TOKEN_ENC_KEY).toBe('0123456789abcdef0123456789abcdef')
  })

  it('ADMIN_PASSWORD_HASH 形状不对抛 ConfigError', () => {
    for (const bad of ['h', 'replace-me-with-pbkdf2-sha256-hash', 'pbkdf2-sha256$600000$onlythree']) {
      expect(() => loadConfig({ ...base, ADMIN_PASSWORD_HASH: bad } as any)).toThrow(ConfigError)
    }
  })
})