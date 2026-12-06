import { describe, expect, it } from 'vitest'

async function parser() {
  const api = await import('../../src/integrations/cf/pagination').catch(() => null)
  expect(api?.parseOffsetPage, '分页证明尚未实现').toBeTypeOf('function')
  if (!api) throw new Error('分页证明尚未实现')
  return api.parseOffsetPage
}

describe('offset 分页证明', () => {
  it.each([
    { page: 1, received: 50, info: { page: 1, count: 50, per_page: 50, total_count: 51, total_pages: 2 }, next: 2, total: 51 },
    { page: 2, received: 1, info: { page: 2, count: 1, per_page: 50, total_count: 51, total_pages: 2 }, next: null, total: 51 },
    { page: 1, received: 0, info: { page: 1, count: 0, total_count: 0, total_pages: 0 }, next: null, total: 0 },
    { page: 1, received: 0, info: { total_count: 0, total_pages: 1 }, next: null, total: 0 },
    { page: 1, received: 20, info: undefined, next: null, total: undefined },
    { page: 1, received: 50, info: undefined, next: 2, total: undefined },
  ])('真实页长和元数据一致时保留证明：%j', async ({ page, received, info, next, total }) => {
    const parse = await parser()
    expect(parse(info, page, 50, received)).toEqual({ received, total, nextPage: next,
      ...(info?.total_pages === undefined ? {} : { totalPages: info.total_pages }) })
  })

  it.each([
    { page: 2, received: 0, info: { page: 2, count: 0, total_pages: 2 } },
    { page: 2, received: 1, info: { page: 2, count: 1, per_page: 50, total_count: 100, total_pages: 2 } },
    { page: 1, received: 1, info: { total_count: 2, total_pages: 2 } },
    { page: 1, received: 1, info: { total_pages: 2 } },
    { page: 1, received: 1, info: { per_page: 0 } },
    { page: 1, received: 1, info: { per_page: 1 } },
    { page: 1, received: 1, info: { count: 0 } },
    { page: 1, received: 1, info: { page: 2 } },
    { page: 1, received: 1, info: { total_count: -1 } },
    { page: 1, received: 1, info: { total_count: 51, total_pages: 1 } },
    { page: 1, received: 1, info: { cursor: 'unexpected-cursor' } },
    { page: 1, received: 1, info: [] },
  ])('不自洽的页不能证明末页：%j', async ({ info, page, received }) => {
    const parse = await parser()
    expect(() => parse(info, page, 50, received)).toThrow()
  })
})
