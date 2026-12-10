import { taskCode } from './taskCodes.ts'
import type { BoardDisplay } from './WorkViews'
import type { LocalProject, WorkItem, WorkPriority, WorkStatus } from './desktop'

export const projectStates = { planned: '计划中', in_progress: '进行中', paused: '已暂停', completed: '已完成', canceled: '已取消' }

export type ProjectState = keyof typeof projectStates
export interface WorkFilters {
  view: string
  format: 'board' | 'list' | 'table' | 'gantt'
  display?: BoardDisplay
  field?: string
  query: string
  priority: string
  assignee: string
  status: string
  label: string
  due: string
  sort: 'manual' | 'recent' | 'priority' | 'due'
}
export interface SavedWorkView extends WorkFilters { id: string; name: string }

export const defaultWorkFilters: WorkFilters = {
  view: 'all', format: 'board', query: '', priority: '', assignee: '', status: '', label: '', due: '', sort: 'manual',
}

export function loadLocalWork<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback }
  catch { return fallback }
}

export function saveLocalWork<T>(key: string, value: T) {
  try { localStorage.setItem(key, JSON.stringify(value)) }
  catch { /* The workspace remains usable with an in-memory preference. */ }
}

function normalizedText(value: string) { return value.normalize('NFKC').toLocaleLowerCase() }

export function prepareWorkSearch(query: string) {
  const terms = normalizedText(query).trim().split(/\s+/).filter(Boolean)
  if (!terms.length) return () => 0
  return (fields: readonly string[]) => {
    const normalized: string[] = []
    let score = 0
    for (const term of terms) {
      let matched = false
      for (let index = 0; index < fields.length; index++) {
        const value = normalized[index] ??= normalizedText(fields[index])
        if (!value.includes(term)) continue
        score += (fields.length - index) * 10 + (value === term ? 7 : value.startsWith(term) ? 4 : 1)
        matched = true
        break
      }
      if (!matched) return -1
    }
    return score
  }
}

export function workSearchScore(query: string, fields: readonly string[]) {
  return prepareWorkSearch(query)(fields)
}

function searchSnippet(value: string, query: string) {
  const compact = value.replace(/\s+/g, ' ').trim()
  const normalized = normalizedText(compact)
  const term = normalizedText(query).trim().split(/\s+/).find((entry) => normalized.includes(entry))
  const start = term ? Math.max(0, normalized.indexOf(term) - 22) : 0
  return (start ? '…' : '') + compact.slice(start, start + 100) + (compact.length > start + 100 ? '…' : '')
}

export function searchWorkItems(items: readonly WorkItem[], prefix: string, query: string, options: {
  projects?: readonly LocalProject[]; names?: ReadonlyMap<string, string>; limit?: number; recentIds?: readonly string[]
} = {}) {
  const projects = new Map(options.projects?.map((project) => [project.id, project.name]))
  const rank = new Map(options.recentIds?.map((id, index) => [id, index]))
  const hasQuery = Boolean(query.trim())
  const normalized = normalizedText(query).trim()
  const search = prepareWorkSearch(query)
  return items.flatMap((item) => {
    const label = taskCode(item, prefix)
    const project = projects.get(item.projectId || '') || ''
    const assignee = options.names?.get(item.assignee?.id || '') || ''
    const body = [
      { section: 'description', text: item.description || '' },
      { section: 'acceptance', text: item.acceptance || '' },
      { section: 'summary', text: item.summary || '' },
    ] as const
    const score = hasQuery ? Math.max(search([label, item.title, project, item.labels.join(' '), assignee, ...body.map(field => field.text)]), item.legacyTaskCode ? search([item.legacyTaskCode]) : -1) : 0
    const exact = hasQuery && [label, item.legacyTaskCode || ''].some(code => normalizedText(code) === normalized)
    if (score < 0) return []
    const terms = hasQuery ? normalized.split(/\s+/) : []
    const match = !exact && body.find(field => terms.some(term => normalizedText(field.text).includes(term)))
    return [{ item, label, score, project, exact, bodyMatch: match || undefined }]
  }).sort((a, b) => Number(b.exact) - Number(a.exact) || (rank.get(a.item.id) ?? 99) - (rank.get(b.item.id) ?? 99) ||
      b.score - a.score || b.item.updatedAt - a.item.updatedAt || b.item.number - a.item.number)
    .slice(0, options.limit)
    .map(({ bodyMatch, ...match }) => ({ ...match, section: bodyMatch?.section,
      snippet: searchSnippet(bodyMatch?.text || match.item.description || match.item.summary || '', query) }))
}

export function workBoardLane(item: WorkItem, blocked?: boolean): WorkStatus {
  if (item.tracking === 'unverified') return 'blocked'
  if (item.status === 'failed' || (blocked && (item.status === 'queued' || item.status === 'claimed'))) return 'blocked'
  return item.status === 'claimed' ? 'queued' : item.status
}

export function unresolvedWorkDependencies(item: WorkItem, itemsById: ReadonlyMap<string, WorkItem>) {
  return (item.dependencies || []).filter((id) => {
    const status = itemsById.get(id)?.status
    return status !== 'done' && !(item.allowCanceledDependencies && status === 'canceled')
  })
}

const priorityRank: Record<WorkPriority, number> = { urgent: 4, high: 3, normal: 2, low: 1, none: 0 }

export function sortWorkItems(items: readonly WorkItem[], sort: WorkFilters['sort']) {
  const recent = (a: WorkItem, b: WorkItem) => b.updatedAt - a.updatedAt || b.number - a.number
  return [...items].sort((a, b) => {
    if (sort === 'priority') return priorityRank[b.priority] - priorityRank[a.priority] || recent(a, b)
    if (sort === 'due') return (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || recent(a, b)
    if (sort === 'manual') return (a.position ?? Infinity) - (b.position ?? Infinity) || recent(a, b)
    return recent(a, b)
  })
}

export function reorderWorkLane(ids: readonly string[], id: string, target?: string, after = false) {
  if (!ids.includes(id) || id === target || (target && !ids.includes(target))) return
  const order = ids.filter((entry) => entry !== id)
  const index = target ? order.indexOf(target) + Number(after) : order.length
  order.splice(index, 0, id)
  return order.some((entry, at) => entry !== ids[at]) ? order : undefined
}

export function dueFilterMatches(item: WorkItem, filter: string, now = Date.now()) {
  if (filter === 'none') return !item.dueAt
  if (filter === 'overdue') return !!item.dueAt && item.dueAt < now && item.status !== 'done' && item.status !== 'canceled'
  if (filter === 'week') return !!item.dueAt && item.dueAt >= now && item.dueAt <= now + 7 * 86400000
  return true
}
