import { describe, expect, it } from 'vitest'
import { liveReadNote } from '../../src/views/components'
import type { LiveResult } from '../../src/services/live-read'

const queriedAt = '2026-12-07T16:00:00.916Z'
describe('实时读取提示的北京时间', () => {
  it.each([
    { status: 'ok', data: 0, source: 'live', queriedAt },
    { status: 'error', error: { kind: 'missing_scope', httpStatus: 403 }, source: 'live', queriedAt },
  ] satisfies LiveResult<unknown>[])('$status提示使用北京时间，不改变查询结果', result => {
    const html = liveReadNote(result)
    expect(html).toContain('查询时间：2026-12-08 00:00:00')
    expect(html).not.toContain(queriedAt)
    expect(result.queriedAt).toBe(queriedAt)
    expect(html).toContain(result.status === 'ok' ? '本次查询成功' : '读取失败')
  })
  it.each(['', 'invalid-time', '<img src=x onerror=alert(1)>'])('无效查询时间%s保留状态并显示占位符', queriedAt => {
    const html = liveReadNote({ status: 'ok', data: 1, source: 'live', queriedAt })
    expect(html).toContain('本次查询成功')
    expect(html).toContain('查询时间：—')
    expect(html).not.toContain('<img')
  })
})
