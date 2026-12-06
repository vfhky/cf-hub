import { describe, expect, it } from 'vitest'
import { APP_CSS } from '../../src/views/styles'

function luminance(hex: string): number {
  const rgb = hex.slice(1).match(/../g)!.map(value => Number.parseInt(value, 16) / 255)
  return rgb.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index]!, 0)
}
function primitive(name: string): string {
  const match = new RegExp(`--${name}:(#[a-f0-9]{6});`).exec(APP_CSS)
  expect(match, `${name}必须有实际颜色定义`).not.toBeNull()
  return match![1]!
}
describe('真实样式token对比度', () => {
  it('浅色次级文字在表头和中性标签背景达到WCAG普通文本4.5', () => {
    expect(APP_CSS).toContain('--text-2:var(--p-neutral-500)')
    expect(APP_CSS).toContain('--card-2:var(--p-neutral-100)')
    const foreground = luminance(primitive('p-neutral-500'))
    const background = luminance(primitive('p-neutral-100'))
    expect((Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)).toBeGreaterThanOrEqual(4.5)
  })
})
