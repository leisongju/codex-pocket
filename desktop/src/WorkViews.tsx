import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { LocalProject, WorkAssignee, WorkDraft, WorkItem, WorkStatus } from './desktop'
import { dateInputValue, taskDueAt, workDate } from './workDates'
import { loadLocalWork, saveLocalWork } from './workFeatures'

export const workStatusLabels: Record<WorkStatus, string> = {
  backlog: '待规划', queued: '待办', claimed: '已领取', running: '进行中', review: '审核中', blocked: '已阻塞',
  done: '已完成', failed: '失败', canceled: '已取消',
}

export const cardFields = { assignee: '执行者', due: '截止日期', project: '项目', priority: '优先级', labels: '标签' }
export type BoardDisplay = { group?: 'agent' | 'parent'; hidden?: string[]; fields?: (keyof typeof cardFields)[]; includeChildren?: boolean }

export function WorkLaneScroll({ storageKey, children }: { storageKey: string; children: ReactNode }) {
  const scroll = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const panel = scroll.current
    if (!panel) return
    const wanted = loadLocalWork(storageKey, 0)
    panel.scrollTop = wanted
    const observer = new ResizeObserver(() => {
      if (panel.scrollTop < wanted && panel.scrollHeight > panel.clientHeight) panel.scrollTop = wanted
    })
    const content = panel.firstElementChild
    if (content) observer.observe(content)
    const cancel = () => observer.disconnect()
    panel.addEventListener('wheel', cancel, { once: true })
    panel.addEventListener('pointerdown', cancel, { once: true })
    panel.addEventListener('keydown', cancel, { once: true })
    return () => {
      observer.disconnect()
      panel.removeEventListener('wheel', cancel)
      panel.removeEventListener('pointerdown', cancel)
      panel.removeEventListener('keydown', cancel)
    }
  }, [storageKey])
  return <div className="work-column-rows" ref={scroll} onScroll={(event) => saveLocalWork(storageKey, event.currentTarget.scrollTop)}><div className="work-column-stack">{children}</div></div>
}

export function WorkInspectorTable({ rows, assignees, number, change, open, action, stage }: {
  rows: WorkItem[]
  assignees: { id: string; name: string; kind: WorkAssignee['kind'] }[]
  number: (item: WorkItem) => string
  change: (item: WorkItem, patch: Partial<WorkDraft>) => Promise<unknown>
  open: (id: string) => void
  action: (item: WorkItem) => ReactNode
  stage: (item: WorkItem) => ReactNode
}) {
  const [pending, setPending] = useState<Set<string>>(new Set())
  async function update(item: WorkItem, patch: Partial<WorkDraft>) {
    setPending((previous) => new Set([...previous, item.id]))
    try { await change(item, patch) }
    finally { setPending((previous) => new Set([...previous].filter((id) => id !== item.id))) }
  }
  return <div className="work-data-scroll"><table className="work-data-table"><thead><tr>
    <th scope="col">编号</th><th scope="col">标题</th><th scope="col">阶段</th><th scope="col">执行者</th><th scope="col">计划开始</th><th scope="col">截止日期</th><th scope="col">操作</th>
  </tr></thead><tbody>{rows.map((item) => <tr key={item.id}>
    <td><button className="button secondary compact" onClick={() => open(item.id)}>{number(item)}</button></td>
    <td><InlineTitle key={item.title} item={item} disabled={pending.has(item.id)} update={update} /></td>
    <td>{stage(item)}</td>
    <td><select aria-label={number(item) + ' 执行者'} value={item.assignee?.id || ''} disabled={pending.has(item.id)} onChange={(event) => {
      const owner = assignees.find(({ id }) => id === event.target.value)
      void update(item, { assignee: owner && { kind: owner.kind, id: owner.id } })
    }}><option value="">默认 Codex</option>{assignees.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select></td>
    <td><input type="date" aria-label={number(item) + ' 计划开始'} value={dateInputValue(item.plannedStartAt)} disabled={pending.has(item.id)} onChange={(event) =>
      void update(item, { plannedStartAt: event.target.value ? new Date(event.target.value + 'T00:00:00').getTime() : undefined })} /></td>
    <td><input type="date" aria-label={number(item) + ' 截止日期'} value={dateInputValue(item.dueAt)} disabled={pending.has(item.id)} onChange={(event) =>
      void update(item, { dueAt: taskDueAt(event.target.value) })} /></td>
    <td>{action(item)}</td>
  </tr>)}</tbody></table>{!rows.length && <p>暂无匹配的任务。</p>}</div>
}

function InlineTitle({ item, disabled, update }: { item: WorkItem; disabled: boolean; update: (item: WorkItem, patch: Partial<WorkDraft>) => Promise<void> }) {
  const [title, setTitle] = useState(item.title)
  const canceled = useRef(false)
  return <input aria-label="任务标题" maxLength={180} value={title} disabled={disabled} onChange={(event) => setTitle(event.target.value)}
    onKeyDown={(event) => {
      if (event.key === 'Escape') { canceled.current = true; setTitle(item.title); event.currentTarget.blur() }
      if (event.key === 'Enter') event.currentTarget.blur()
    }} onBlur={async () => {
      if (canceled.current) { canceled.current = false; return }
      if (title.trim() && title.trim() !== item.title) await update(item, { title: title.trim() })
      setTitle(item.title)
    }} />
}

export function WorkGantt({ rows, open }: { rows: WorkItem[]; open: (id: string) => void }) {
  const day = 86400000
  const date = (time: number) => Math.floor(Date.UTC(new Date(time).getFullYear(), new Date(time).getMonth(), new Date(time).getDate()) / day)
  const planned = rows.flatMap((item) => {
    const start = item.plannedStartAt ?? item.dueAt
    return start ? [{ item, first: date(start), last: date(item.dueAt ?? start) }] : []
  })
  if (!planned.length) return <div className="center-state moderate"><h2>暂无计划日期</h2><p>在任务表格或编辑窗口填写计划开始和截止日期。</p></div>
  const earliest = Math.min(...planned.map(({ first }) => first))
  const latest = Math.max(...planned.map(({ last }) => last))
  const days = latest - earliest + 1
  const bins = Math.min(days, 14)
  return <div className="work-data-scroll work-gantt">
    <div className="work-gantt-row"><span>任务</span><div className="work-gantt-axis">{Array.from({ length: bins }, (_, index) => {
      const stamp = (earliest + Math.floor(index * days / bins)) * day
      return <time key={stamp}>{new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', timeZone: 'UTC' }).format(stamp)}</time>
    })}</div></div>
    {planned.map(({ item, first, last }) => <div className="work-gantt-row" key={item.id}>
      <button type="button" title={item.title} onClick={() => open(item.id)}>{item.title}</button>
      <div className="work-gantt-track"><button type="button" title={`${item.title} · ${workDate(item.plannedStartAt || item.dueAt!)} – ${workDate(item.dueAt || item.plannedStartAt!)}`}
        style={{ left: `${(first - earliest) / days * 100}%`, width: `${Math.max(1, last - first + 1) / days * 100}%` }}
        onClick={() => open(item.id)}>{item.title}</button></div>
    </div>)}
    {rows.length > planned.length && <p>{rows.length - planned.length} 张任务未设置计划日期。</p>}
  </div>
}

export function groupedProjects(projects: LocalProject[]) {
  const groups = new Map<string, LocalProject[]>()
  for (const project of [...projects].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || a.name.localeCompare(b.name, 'zh-CN'))) {
    const group = project.archivedAt ? '已归档' : project.pinned ? '已置顶' : project.folder || '未分组'
    groups.set(group, [...(groups.get(group) || []), project])
  }
  return [...groups]
}

export function ProjectActivity({ items, projectId, open, statuses }: {
  items: WorkItem[]; projectId: string; open: (id: string) => void; statuses: Record<WorkStatus, string>
}) {
  const entries = items.flatMap((item) => {
    let activeProjectId = item.projectId
    return [...(item.events || [])].reverse().flatMap((event) => {
      const move = event.kind === 'project'
      const include = activeProjectId === projectId || (move && (event.fromProjectId === projectId || event.toProjectId === projectId))
      if (move) activeProjectId = event.fromProjectId
      return include ? [{ item, event }] : []
    })
  }).sort((a, b) => b.event.at - a.event.at)
  return <section className="work-project-activity"><h2>项目活动</h2>
    {entries.length ? <ol>{entries.map(({ item, event }) => <li key={event.id}><time>{workDate(event.at, true)}</time>
      <button className="button compact secondary" onClick={() => open(item.id)}>{item.title}</button>
      <span>{event.text || [event.fromStatus && statuses[event.fromStatus], event.toStatus && statuses[event.toStatus]].filter(Boolean).join(' → ') || event.kind}</span>
    </li>)}</ol> : <p>暂无活动。</p>}
  </section>
}
