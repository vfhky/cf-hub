import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

// 测试跑在真实 workerd 里（Miniflare 本地模拟），D1/KV 绑定来自 wrangler.toml。
// remoteBindings: false —— 测试完全离线，不建远程绑定代理会话、不需要 CF 凭据。
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      remoteBindings: false,
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['./test/global-setup.ts'],
  },
})