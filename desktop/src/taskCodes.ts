export function taskCode(item: { number?: number; taskCode?: string }, prefix = '#') {
  if (item.taskCode) return item.taskCode
  if (item.number == null) return ''
  return prefix === '#' ? '#' + item.number : prefix + '-' + item.number
}
