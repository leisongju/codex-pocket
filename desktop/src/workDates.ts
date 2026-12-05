const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' })
const dateTimeFormat = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

export function workDate(timestamp: number, withTime = false) {
  return (withTime ? dateTimeFormat : dateFormat).format(timestamp)
}

export function dateInputValue(timestamp?: number) {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((value) => String(value).padStart(2, '0')).join('-')
}

export function taskDueAt(input: string) {
  return input ? new Date(input + 'T23:59:59').getTime() : undefined
}
