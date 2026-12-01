/**
 * 启动校验（spec §7.1、§10）：缺任一必需 secret 即拒绝服务。
 *
 * 测试跑在真实 workerd 里，经 `cloudflare:test` 的 `SELF` 打到 Worker 入口
 * （`SELF` = wrangler.toml `main` 指向的默认导出，与本测试同 isolate）。
 * `env` 故意是"无 secret"的环境：wrangler.toml 只声明非密钥 vars，
 * 仓库里没有 .dev.vars，所以 loadConfig 必然抛 ConfigError。
 */
import { describe, it, expect, vi } from 'vitest'
import { SELF, env } from 'cloudflare:test'
import { REQUIRED_SECRETS } from '../src/config'

describe('bootstrap: fail-closed', () => {
  it('env 确实缺 secret（前置条件）', () => {
    for (const name of REQUIRED_SECRETS) {
      expect((env as unknown as Record<string, unknown>)[name]).toBeUndefined()
    }
  })

  it('缺 secret 时任意路径（含 /setup）均 503 纯文本「配置错误」', async () => {
    // 路由尚未挂载（fail-closed 在挂载前就返回），任何路径都必须被拦在 503。
    for (const path of ['/', '/setup', '/login', '/zones', '/anything']) {
      const res = await SELF.fetch(`https://cf-hub.test${path}`)
      expect(res.status, path).toBe(503)
      const body = await res.text()
      expect(body, path).toContain('配置错误')
      expect(body, path).toContain('<!doctype html>')
    }
  })

  it('503 响应不泄露 secret 名以外的细节（无堆栈/无 secret 名）', async () => {
    const res = await SELF.fetch('https://cf-hub.test/anything')
    expect(res.status).toBe(503)
    const body = await res.text()
    for (const name of REQUIRED_SECRETS) {
      expect(body.includes(name)).toBe(false)
    }
    expect(body).not.toContain('ConfigError')
    expect(body).not.toContain('Error')
  })

  it('写请求同样被拦下，不落到路由（无写副作用、无 404）', async () => {
    const res = await SELF.fetch('https://cf-hub.test/accounts', { method: 'POST' })
    expect(res.status).toBe(503)
    expect(await res.text()).toContain('配置错误')
  })
})

// 保留一个显式占位，说明 config 模块被真实加载（类型与运行期都参与）。
describe('bootstrap: 依赖的配置基座', () => {
  it('loadConfig 在缺 secret 时抛 ConfigError（错误链不含值）', async () => {
    const { loadConfig, ConfigError } = await import('../src/config')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() => loadConfig(env)).toThrow(ConfigError)
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})