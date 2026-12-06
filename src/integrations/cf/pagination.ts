/** offset 请求的页长与可选元数据共同提供结束证明；不能混用 cursor 模式。 */
export interface PaginationProof {
  received: number
  total?: number
  totalPages?: number
  nextPage: number | null
}
export class PaginationError extends Error {
  constructor() { super('分页响应不完整或不一致') }
}

export function parseOffsetPage(info: unknown, page: number, pageSize: number, received: number): PaginationProof {
  if (![page, pageSize, received].every(Number.isSafeInteger) || page < 1 || pageSize < 1
    || received < 0 || received > pageSize) throw new PaginationError()
  let total: number | undefined
  let pages: number | undefined
  if (info !== undefined) {
    if (typeof info !== 'object' || info === null || Array.isArray(info)) throw new PaginationError()
    const fields = info as Record<string, unknown>
    for (const key of ['page', 'per_page', 'count', 'total_count', 'total_pages']) {
      if (fields[key] !== undefined && (!Number.isSafeInteger(fields[key]) || Number(fields[key]) < 0)) throw new PaginationError()
    }
    if ((fields.page !== undefined && fields.page !== page)
      || (fields.per_page !== undefined && fields.per_page !== pageSize)
      || (fields.count !== undefined && fields.count !== received)
      || fields.cursor !== undefined || fields.prev_cursor !== undefined) throw new PaginationError()
    total = fields.total_count as number | undefined
    pages = fields.total_pages as number | undefined
    if (total !== undefined) {
      const offset = (page - 1) * pageSize
      if (!Number.isSafeInteger(offset) || offset > total || received !== Math.min(pageSize, total - offset)) throw new PaginationError()
      if (pages !== undefined && (total === 0 ? pages > 1 : pages !== Math.ceil(total / pageSize))) throw new PaginationError()
    }
    if (pages !== undefined && (pages === 0 ? page !== 1 || received !== 0
      : page > pages || (page < pages && received !== pageSize) || (page > 1 && page === pages && received === 0))) throw new PaginationError()
  }
  const nextPage = total !== undefined ? ((page - 1) * pageSize + received < total ? page + 1 : null)
    : pages !== undefined ? (page < pages ? page + 1 : null)
    : received === pageSize ? page + 1 : null
  return { received, total, ...(pages === undefined ? {} : { totalPages: pages }), nextPage }
}
