import type { CodexRunUsage } from './desktop'

export type TaskStatus =
  | 'backlog'
  | 'ready'
  | 'queued'
  | 'running'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface TaskRun {
  runId?: string
  sessionId?: string
  turnId?: string
  usage?: CodexRunUsage
  executionHostId?: string
  executionDirectory?: string
  environmentRevision?: string
  resultSummary?: string
  finishedAt?: number
  workflowRunId?: string
  awaitingApproval?: boolean
}

export interface WorkflowTask extends TaskRun {
  id: string
  title: string
  prompt: string
  dependencies: string[]
  status: TaskStatus
  position?: { x: number; y: number }
  attempts?: number
  error?: string
  agentId?: string
  hostId?: string
  directory?: string
  model?: string
  handoff?: 'none' | 'outputs'
  deliverables?: string[]
  execution?: 'codex' | 'manual'
}

export interface WorkflowSource {
  sessionId?: string
  hostId: string
  directory: string
}

export interface Workflow {
  id: string
  name: string
  description?: string
  tasks: WorkflowTask[]
  source?: WorkflowSource
  projectId?: string
  template?: boolean
}

interface DraftWorkflowInput {
  text: string
  source?: WorkflowSource
  base: Pick<Workflow, 'id' | 'name' | 'projectId'> & {
    hostId: string
    directory: string
    workspaceId?: string
    concurrency: number
    createdAt: number
  }
}

const draftLimit = 12
const workflowDraftFields = {
  id: { type: 'string' },
  title: { type: 'string' },
  prompt: { type: 'string' },
  dependencies: { type: 'array', items: { type: 'string' } },
  deliverables: { type: 'array', items: { type: 'string' } },
  execution: { type: 'string', enum: ['codex', 'manual'] },
}

export const workflowDraftSchema = {
  type: 'object', required: ['tasks'], additionalProperties: false,
  properties: {
    tasks: {
      type: 'array', minItems: 1, maxItems: draftLimit,
      items: { type: 'object', required: Object.keys(workflowDraftFields), additionalProperties: false, properties: workflowDraftFields },
    },
  },
}

function draftTasksFromJson(text: string, generated = false): WorkflowTask[] | undefined {
  const block = !generated && text.match(/^```(?:json|workflow)[ \t]*\r?\n([\s\S]*?)^\s*```[ \t]*$/m)
  const source = (block ? block[1] : '') || (text.startsWith('{') && text.endsWith('}') ? text : '')
  if (!source) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(source) } catch { return undefined }
  if (!parsed || typeof parsed !== 'object' || !('tasks' in parsed) || !Array.isArray(parsed.tasks)) return undefined
  const limit = generated ? draftLimit : 24
  if (!parsed.tasks.length || parsed.tasks.length > limit) {
    throw new Error((generated ? '工作流草稿' : '导入的工作流') + '应包含 1 到 ' + limit + ' 个任务。')
  }
  const tasks = parsed.tasks.map((entry: Partial<WorkflowTask>): WorkflowTask => {
    if (!entry || typeof entry.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(entry.id) ||
        typeof entry.title !== 'string' || !entry.title.trim() || /[\r\n]/.test(entry.title) ||
        typeof entry.prompt !== 'string' || !entry.prompt.trim() ||
        (entry.dependencies !== undefined && (!Array.isArray(entry.dependencies) ||
          entry.dependencies.some((dependency) => typeof dependency !== 'string')))) {
      throw new Error('每个工作流任务需要 ID、单行标题、指令和有效的依赖列表。')
    }
    if (generated && (!Array.isArray(entry.dependencies) || !Array.isArray(entry.deliverables) ||
      entry.deliverables.length > 20 || entry.deliverables.some((value) => typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) ||
      !['codex', 'manual'].includes(entry.execution || ''))) {
      throw new Error('工作流草稿的执行方式或交付路径无效。')
    }
    const dependencies = [...new Set(entry.dependencies || [])]
    const deliverables = Array.isArray(entry.deliverables) ? entry.deliverables
      .filter((value): value is string => typeof value === 'string' && !!value.trim())
      .map((value) => value.trim().slice(0, 1000)).slice(0, 20) : undefined
    return {
      id: entry.id, title: entry.title.trim().slice(0, 80), prompt: entry.prompt.trim(), dependencies,
      status: dependencies.length ? 'backlog' : 'ready', handoff: 'outputs',
      ...(deliverables?.length ? { deliverables } : {}),
      ...(entry.execution === 'manual' ? { execution: 'manual' as const } : {}),
    }
  })
  const [issue] = validateWorkflow(tasks)
  if (issue) throw new Error(issue.message)
  return tasks
}

export function readSuggestedWorkflow(text: string) {
  const tasks = draftTasksFromJson(text.trim(), true)
  if (!tasks) throw new Error('Codex 没有返回有效的工作流草稿。')
  return tasks
}

export function draftWorkflowFromChat({ text, source, base }: DraftWorkflowInput) {
  const prompt = text.trim()
  if (!prompt) throw new Error('请输入要整理成工作流的内容。')
  const imported = draftTasksFromJson(prompt)
  if (imported) return { ...base, source, tasks: imported }

  const steps = [...prompt.matchAll(/^[ \t]*\d+[.、)][ \t]*(\S[^\r\n]*)$/gm)]
  const tasks: WorkflowTask[] = steps.length >= 2 && steps.length <= 24
    ? steps.map((match, index) => {
      const title = match[1].trim()
      const continuation = prompt.slice((match.index ?? 0) + match[0].length, steps[index + 1]?.index).trim()
      return {
        id: 'step-' + (index + 1),
        title: title.slice(0, 80),
        prompt: [title, continuation].filter(Boolean).join('\n\n'),
        dependencies: index ? ['step-' + index] : [],
        status: index ? 'backlog' : 'ready',
        handoff: 'outputs',
      }
    })
    : [{ id: 'step-1', title: '执行会话中的安排', prompt, dependencies: [], status: 'ready', handoff: 'outputs' }]
  return {
    ...base,
    source,
    description: steps.length >= 2 && steps.length <= 24 ? prompt.slice(0, steps[0].index).trim() || undefined : undefined,
    tasks,
  }
}

export function resetWorkflowTask(task: WorkflowTask): WorkflowTask {
  return {
    ...task, status: task.dependencies.length ? 'backlog' : 'ready',
    error: undefined, runId: undefined, sessionId: undefined, attempts: undefined,
    resultSummary: undefined, finishedAt: undefined, workflowRunId: undefined,
    executionHostId: undefined, executionDirectory: undefined, environmentRevision: undefined, awaitingApproval: undefined,
    turnId: undefined, usage: undefined,
  }
}

export function copyWorkflowFromTemplate<T extends Workflow>(
  flow: T,
  options: Partial<Pick<T, 'id' | 'name' | 'template'>> & Partial<DraftWorkflowInput['base']>,
): T {
  return {
    ...flow, template: undefined, projectId: undefined, source: undefined,
    ...options, tasks: flow.tasks.map(resetWorkflowTask),
  }
}

export function workflowTargets(tasks: readonly WorkflowTask[], taskId?: string, resumeDownstream?: boolean) {
  if (!taskId) return tasks
  const selected = new Set([taskId])
  if (resumeDownstream) {
    let count: number
    do {
      count = selected.size
      for (const task of tasks) {
        if (task.dependencies.some((dependency) => selected.has(dependency))) selected.add(task.id)
      }
    } while (count !== selected.size)
  }
  return tasks.filter((task) => selected.has(task.id))
}

export function workflowUpstream(tasks: readonly WorkflowTask[], taskId: string) {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const selected = new Set<string>()
  function visit(id: string) {
    if (selected.has(id)) return
    selected.add(id)
    byId.get(id)?.dependencies.forEach(visit)
  }
  byId.get(taskId)?.dependencies.forEach(visit)
  return selected
}

export function workflowExecutionScope(tasks: readonly WorkflowTask[], targets: readonly WorkflowTask[]) {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const waiting = new Set<string>()
  const reused = new Set<string>()
  function visit(task: WorkflowTask) {
    if (task.status === 'completed') { reused.add(task.id); return }
    if (waiting.has(task.id)) return
    waiting.add(task.id)
    for (const id of task.dependencies) {
      const input = byId.get(id)
      if (!input) throw new Error('找不到要运行的前置任务。')
      visit(input)
    }
  }
  targets.forEach(visit)
  return { waiting, reused }
}

export function workflowRetryTargets(tasks: readonly WorkflowTask[], ids: readonly string[]) {
  const selected = new Set(ids)
  for (const id of selected) {
    if (!tasks.some(task => task.id === id && ['failed', 'cancelled', 'blocked'].includes(task.status))) {
      throw new Error('所选节点的运行状态已变化。')
    }
  }
  const scope = new Set([...selected].flatMap(id => workflowTargets(tasks, id, true).map(task => task.id)))
  const byId = new Map(tasks.map(task => [task.id, task]))
  const checked = new Map<string, boolean>()
  function canRun(id: string): boolean {
    const cached = checked.get(id)
    if (cached !== undefined) return cached
    const task = byId.get(id)
    if (!task) return false
    if (task.status === 'completed') return true
    const allowed = scope.has(id) && task.dependencies.every(canRun)
    checked.set(id, allowed)
    return allowed
  }
  const affected = tasks.filter(({ id }) => scope.has(id))
  return { targets: affected.filter(({ id }) => canRun(id)), deferred: affected.filter(({ id }) => !canRun(id)) }
}

export interface WorkflowIssue {
  type: 'duplicate-task' | 'missing-dependency' | 'self-dependency' | 'cycle'
  taskId: string
  message: string
}

export function validateWorkflow(tasks: readonly WorkflowTask[]): WorkflowIssue[] {
  const issues: WorkflowIssue[] = []
  const byId = new Map<string, WorkflowTask>()

  for (const task of tasks) {
    if (byId.has(task.id)) {
      issues.push({
        type: 'duplicate-task',
        taskId: task.id,
        message: `任务「${task.title}」的 ID 重复。`,
      })
    }
    byId.set(task.id, task)
  }

  const visiting = new Set<string>()
  const visited = new Set<string>()
  const route: WorkflowTask[] = []
  function visit(task: WorkflowTask) {
    visiting.add(task.id)
    route.push(task)

    for (const dependencyId of new Set(task.dependencies)) {
      const dependency = byId.get(dependencyId)
      if (!dependency) {
        issues.push({
          type: 'missing-dependency',
          taskId: task.id,
          message: `任务「${task.title}」引用了不存在的前置任务。`,
        })
      } else if (dependencyId === task.id) {
        issues.push({
          type: 'self-dependency',
          taskId: task.id,
          message: `任务「${task.title}」不能依赖自身。`,
        })
      } else if (visiting.has(dependencyId)) {
        const cycle = route.slice(route.findIndex(({ id }) => id === dependencyId))
        issues.push({
          type: 'cycle',
          taskId: task.id,
          message: `检测到循环依赖：${[...cycle, dependency].map(({ title }) => title).join(' → ')}。`,
        })
      } else if (!visited.has(dependencyId)) {
        visit(dependency)
      }
    }

    route.pop()
    visiting.delete(task.id)
    visited.add(task.id)
  }

  for (const task of byId.values()) {
    if (!visited.has(task.id)) visit(task)
  }
  return issues
}

export function connectTasks(
  tasks: readonly WorkflowTask[],
  sourceId: string,
  targetId: string,
): WorkflowTask[] {
  if (!tasks.some(({ id }) => id === sourceId) || !tasks.some(({ id }) => id === targetId)) {
    throw new Error('找不到要连接的任务。')
  }

  const updated = tasks.map((task) => {
    if (task.id !== targetId || task.dependencies.includes(sourceId)) return task
    return { ...task, dependencies: [...task.dependencies, sourceId] }
  })
  const [issue] = validateWorkflow(updated)
  if (issue) throw new Error(issue.message)
  return updated
}

export function disconnectTasks(
  tasks: readonly WorkflowTask[],
  sourceId: string,
  targetId: string,
): WorkflowTask[] {
  return tasks.map((task) => {
    if (task.id !== targetId || !task.dependencies.includes(sourceId)) return task
    return { ...task, dependencies: task.dependencies.filter((id) => id !== sourceId) }
  })
}

export function getTaskReadiness(task: WorkflowTask, tasks: readonly WorkflowTask[]) {
  const byId = new Map(tasks.map((entry) => [entry.id, entry]))
  return getReadiness(task, byId)
}

function getReadiness(task: WorkflowTask, byId: ReadonlyMap<string, WorkflowTask>) {
  const pending: WorkflowTask[] = []
  const blocking: WorkflowTask[] = []
  const missing: string[] = []
  for (const id of new Set(task.dependencies)) {
    const dependency = byId.get(id)
    if (!dependency) {
      missing.push(id)
    } else if (dependency.status === 'failed' || dependency.status === 'cancelled' || dependency.status === 'blocked') {
      blocking.push(dependency)
    } else if (dependency.status !== 'completed') {
      pending.push(dependency)
    }
  }
  return { ready: !pending.length && !blocking.length && !missing.length, pending, blocking, missing }
}

interface RunWorkflowOptions {
  execute: (
    task: WorkflowTask,
    signal: AbortSignal,
    report: (run: TaskRun) => void,
  ) => Promise<TaskRun | void>
  onUpdate: (tasks: WorkflowTask[]) => void
  signal?: AbortSignal
  taskId?: string
  concurrency?: number
  workflowRunId?: string
  resumeDownstream?: boolean
  retryTaskIds?: string[]
}

/**
 * Run unfinished tasks in dependency order. A targeted run also includes unfinished prerequisites.
 * Retrying keeps completed prerequisites and only releases dependents after their prerequisites succeed.
 */
export async function runWorkflow(
  tasks: readonly WorkflowTask[],
  { execute, onUpdate, signal = new AbortController().signal, taskId, concurrency, workflowRunId, resumeDownstream, retryTaskIds }: RunWorkflowOptions,
): Promise<WorkflowTask[]> {
  const [issue] = validateWorkflow(tasks)
  if (issue) throw new Error(issue.message)

  const byId = new Map(tasks.map((task) => [task.id, task]))
  if (taskId !== undefined && !byId.has(taskId)) throw new Error('找不到要运行的任务。')
  const targets = retryTaskIds ? workflowRetryTargets(tasks, retryTaskIds).targets : workflowTargets(tasks, taskId, resumeDownstream)
  const waiting = taskId !== undefined || retryTaskIds
    ? workflowExecutionScope(tasks, targets).waiting
    : new Set(tasks.filter(task => task.status !== 'completed').map(task => task.id))

  const active = new Map<string, Promise<void>>()
  const limit = concurrency === undefined || !Number.isFinite(concurrency)
    ? Infinity
    : Math.max(1, Math.floor(concurrency))
  const snapshot = () => [...byId.values()]
  const patch = (id: string, fields: Partial<WorkflowTask>) => {
    const updated = { ...byId.get(id)!, ...fields }
    byId.set(id, updated)
    return updated
  }

  if (waiting.size) {
    for (const id of waiting) patch(id, { status: 'queued', error: undefined, finishedAt: undefined, workflowRunId })
    onUpdate(snapshot())
  }

  async function startTask(id: string) {
    const task = byId.get(id)!
    const running = patch(id, {
      status: 'running',
      attempts: (task.attempts ?? 0) + 1,
      runId: undefined,
      turnId: undefined,
      usage: undefined,
      resultSummary: undefined,
      finishedAt: undefined,
      awaitingApproval: undefined,
    })
    onUpdate(snapshot())
    try {
      const run = await execute(running, signal, (update) => {
        if (byId.get(id)?.status !== 'running') return
        patch(id, update)
        onUpdate(snapshot())
      })
      patch(id, { ...run, status: signal.aborted ? 'cancelled' : 'completed', finishedAt: Date.now(), awaitingApproval: undefined })
    } catch (error) {
      patch(id, signal.aborted
        ? { status: 'cancelled', finishedAt: Date.now(), awaitingApproval: undefined }
        : { status: 'failed', error: error instanceof Error ? error.message : String(error), finishedAt: Date.now(), awaitingApproval: undefined })
    }
    onUpdate(snapshot())
  }

  while (waiting.size || active.size) {
    let changed = false
    if (signal.aborted) {
      for (const id of waiting) patch(id, { status: 'cancelled', finishedAt: Date.now() })
      changed = waiting.size > 0
      waiting.clear()
    }

    for (const id of waiting) {
      if (signal.aborted) break
      const task = byId.get(id)!
      const readiness = getReadiness(task, byId)
      if (readiness.blocking.length) {
        const names = readiness.blocking.map(({ title }) => title).join('、')
        patch(id, { status: 'blocked', error: `等待前置任务「${names}」成功。`, finishedAt: Date.now() })
        waiting.delete(id)
        changed = true
        continue
      }
      if (!readiness.ready || active.size >= limit) continue
      waiting.delete(id)
      if (!task.prompt.trim()) {
        patch(id, { status: 'failed', error: '请先填写 Codex 任务指令。', finishedAt: Date.now() })
        changed = true
        continue
      }
      const execution = startTask(id).finally(() => active.delete(id))
      active.set(id, execution)
    }

    if (changed) onUpdate(snapshot())
    if (active.size) await Promise.race(active.values())
  }
  return snapshot()
}
