import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

// 测试跑在真实 workerd 里（Miniflare 本地模拟），D1/KV 绑定来自 wrangler.toml。
// remoteBindings: false —— 测试完全离线，不建远程绑定代理会话、不需要 CF 凭据。
const base = {
  wrangler: { configPath: './wrangler.toml' },
  remoteBindings: false,
} as const

// 登录流程测试需要 `TOKEN_PASSPHRASE` 才能通过 fail-closed 启动校验。这是**确定性
// 假值**（非真实密钥），只存在于测试配置里；管理员凭据、会话密钥、加密盐/校验值由
// 测试在运行时播种进 meta（见 test/helpers/seed.ts），此处仅提供口令。
const loginTestBindings = {
  TOKEN_PASSPHRASE: 'test-passphrase-for-cf-hub-vitest-suite',
}

// 两个 project 用不同的绑定：
//   - default：无 secret（保持 fail-closed 前置，bootstrap.test.ts 依赖它）；
//   - login：注入假 secret，供 login.test.ts 走完整登录/限流/中间件流程。
export default defineConfig({
  plugins: [cloudflareTest(base)],
  test: {
    projects: [
      {
        test: {
          name: 'node',
          environment: 'node',
          sequence: { groupOrder: 1 },
          include: ['test/scripts/**/*.node.test.ts'],
        },
      },
      {
        plugins: [cloudflareTest({ ...base, miniflare: { d1Databases: ['DB', 'MODULE_TEST_DB'] } })],
        test: {
          name: 'default',
          include: ['test/**/*.test.ts'],
          exclude: ['test/auth/login.test.ts', 'test/scripts/**/*.node.test.ts'],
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