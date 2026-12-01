import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

// 测试跑在真实 workerd 里（Miniflare 本地模拟），D1/KV 绑定来自 wrangler.toml。
// remoteBindings: false —— 测试完全离线，不建远程绑定代理会话、不需要 CF 凭据。
const base = {
  wrangler: { configPath: './wrangler.toml' },
  remoteBindings: false,
} as const

// 登录流程测试需要 4 个 secret 才能通过 fail-closed 启动校验。这些是**确定性
// 假值**（非真实密钥），只存在于测试配置里，仓库与生产中都不出现；密码 hash 由
// 测试在运行时用 `hashPassword` 现算并写入 D1（见 login.test.ts），此处仅占位。
const loginTestBindings = {
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD_HASH: 'test-hash-placeholder',
  SESSION_SECRET: 'test-session-secret-32-bytes-long',
  TOKEN_ENC_KEY: 'test-token-enc-key-32-bytes-placeholder',
}

// 两个 project 用不同的绑定：
//   - default：无 secret（保持 fail-closed 前置，bootstrap.test.ts 依赖它）；
//   - login：注入假 secret，供 login.test.ts 走完整登录/限流/中间件流程。
export default defineConfig({
  plugins: [cloudflareTest(base)],
  test: {
    projects: [
      {
        plugins: [cloudflareTest(base)],
        test: {
          name: 'default',
          include: ['test/**/*.test.ts'],
          exclude: ['test/auth/login.test.ts'],
          globalSetup: ['./test/global-setup.ts'],
        },
      },
      {
        plugins: [cloudflareTest({ ...base, miniflare: { bindings: loginTestBindings } })],
        test: {
          name: 'login',
          include: ['test/auth/login.test.ts'],
          globalSetup: ['./test/global-setup.ts'],
        },
      },
    ],
  },
})