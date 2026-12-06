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

describe('实时分页而非快照', () => {
  async function liveParser() {
    const api = await import('../../src/integrations/cf/pagination')
    expect(api).toHaveProperty('parseLiveOffsetPage')
    return api.parseLiveOffsetPage
  }
  it('筛选元信息总数不能冒充过滤集合总数', async () => {
    const parse = await liveParser()
    expect(parse({ page: 1, per_page: 50, count: 1, total_count: 500, total_pages: 10 }, 1, 50, 1, true))
      .toEqual({ page: 1, pageSize: 50, total: null, nextPage: null, outOfRange: false })
  })
  it('可信超界空页返回重查信息，不扫描全部页', async () => {
    const parse = await liveParser()
    expect(parse({ page: 999999, per_page: 50, count: 0, total_count: 51, total_pages: 2 }, 999999, 50, 0, false))
      .toEqual({ page: 999999, pageSize: 50, total: 51, nextPage: null, outOfRange: true, lastPage: 2 })
  })
  it('无总量时仅用页长继续且空超界页不能伪装完整空集合', async () => {
    const parse = await liveParser()
    expect(parse(undefined, 1, 50, 50, false)).toMatchObject({ total: null, nextPage: 2 })
    expect(parse(undefined, 2, 50, 0, false)).toMatchObject({ total: null, outOfRange: true })
    expect(parse({ total_count: 0 }, 1, 50, 0, false)).toMatchObject({ total: 0, outOfRange: false })
  })
  it.each([{ cursor: 'x' }, { total_count: -1 }, { count: 2 }, { per_page: 0 }, { total_pages: 1.5 }, []])(
    '筛选语义未知也不能忽略畸形元数据 %j', async info => {
      const parse = await liveParser()
      expect(() => parse(info, 1, 50, 1, true)).toThrow()
    })
  it('未过滤响应数量不自洽不得证明完整', async () => {
    const parse = await liveParser()
    expect(() => parse({ total_count: 51, total_pages: 1 }, 1, 50, 50, false)).toThrow()
    expect(() => parse({ total_count: 50 }, 1, 50, 1, false)).toThrow()
  })
})
