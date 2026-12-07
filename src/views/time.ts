/** 工厂不依赖外部变量，供 SSR 和同源浏览器脚本复用同一份格式规则。 */
export function createShanghaiTimeFormatter(): (value: string) => string {
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  })
  return (value: string): string => {
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) return '—'
    const parts = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]))
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`
  }
}

/** 将原始时间格式化为上海时区的 YYYY-MM-DD HH:mm:ss；无效时间显示占位符。 */
export const formatShanghaiTime = createShanghaiTimeFormatter()
