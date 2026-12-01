/**
 * Worker 入口占位。
 *
 * 真正的入口（Hono app、fail-closed 启动校验、路由挂载、Cron）在 Task 3 实现。
 * 这里只保留一个可加载的默认导出，让 `wrangler.toml` 的 `main` 指向的文件存在，
 * 使 Task 2 的 D1 测试能在真实 workerd 里跑起来。
 */

export default {
  async fetch(): Promise<Response> {
    return new Response('cf-hub: 入口尚未实现（见 Task 3）', { status: 501 })
  },
}