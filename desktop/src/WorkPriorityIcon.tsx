import type { WorkPriority } from './desktop'
import './WorkPriorityIcon.css'

export const priorities: Record<WorkPriority, string> = {
  none: '无优先级',
  low: '低',
  normal: '普通',
  high: '高',
  urgent: '紧急',
}

const fillLevels = { low: 1, normal: 2, high: 3 }

export function WorkPriorityIcon({ priority, size = 14 }: { priority?: WorkPriority; size?: number }) {
  const value = priority ?? 'none'
  const label = value === 'none' ? priorities.none : priorities[value] + '优先级'

  return <svg className="work-priority" data-priority={value} role="img" aria-label={label}
    width={size} height={size} viewBox="0 0 16 16" fill="currentColor">
    <title>{label}</title>
    {value === 'none' ? <path d="M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      : value === 'urgent' ? <>
        <rect x="2" y="2" width="12" height="12" rx="3" />
        <path d="M8 5v3.6" stroke="var(--background)" strokeWidth="1.7" strokeLinecap="round" />
        <circle cx="8" cy="11" r=".95" fill="var(--background)" />
      </> : [6, 9, 12].map((height, i) => <rect key={height}
        x={2 + i * 4.25} y={14 - height} width="3.5" height={height} rx="1"
        opacity={i < fillLevels[value] ? 1 : .35} />)}
  </svg>
}
