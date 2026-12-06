import { describe, expect, it } from 'vitest'
import { readSyncCursor } from '../../src/sync/cursor'

describe('可恢复的快照游标', () => {
  const v2 = { version: 2, accounts: ['a', 'b'], accountIndex: 1, page: 2, hadFailures: true, snapshot: { received: 50, total: 51, version: 0 } }
  it('v2 保留失败、累计数量与缓存版本', () => {
    expect(readSyncCursor(JSON.stringify(v2))).toEqual(v2)
  })
  it.each([
    { ...v2, hadFailures: undefined },
    { ...v2, snapshot: { received: -1 } },
    { ...v2, snapshot: { received: 50, total: 49 } },
    { ...v2, snapshot: { received: 50, version: -1 } },
    { ...v2, accounts: ['a', 'a'] },
  ])('矛盾或无效 v2 不能恢复：%j', value => {
    expect(readSyncCursor(JSON.stringify(value))).toBeNull()
  })
})
