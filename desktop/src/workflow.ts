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
}

export interface Workflow {
  id: string
  name: string
  description?: string
  tasks: WorkflowTask[]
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
}

/**
 * Run unfinished tasks in dependency order. A targeted run also includes unfinished prerequisites.
 * Retrying keeps completed prerequisites and only releases dependents after their prerequisites succeed.
 */
export async function runWorkflow(
  tasks: readonly WorkflowTask[],
  { execute, onUpdate, signal = new AbortController().signal, taskId, concurrency }: RunWorkflowOptions,
): Promise<WorkflowTask[]> {
  const [issue] = validateWorkflow(tasks)
  if (issue) throw new Error(issue.message)

  const byId = new Map(tasks.map((task) => [task.id, task]))
  const waiting = new Set<string>()
  const addPrerequisites = (id: string) => {
    const task = byId.get(id)
    if (!task) throw new Error('找不到要运行的任务。')
    if (task.status === 'completed' || waiting.has(id)) return
    waiting.add(id)
    task.dependencies.forEach(addPrerequisites)
  }
  if (taskId === undefined) {
    for (const task of tasks) {
      if (task.status !== 'completed') waiting.add(task.id)
    }
  } else {
    addPrerequisites(taskId)
  }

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
    for (const id of waiting) patch(id, { status: 'queued', error: undefined })
    onUpdate(snapshot())
  }

  async function startTask(id: string) {
    const task = byId.get(id)!
    const running = patch(id, {
      status: 'running',
      attempts: (task.attempts ?? 0) + 1,
      runId: undefined,
    })
    onUpdate(snapshot())
    try {
      const run = await execute(running, signal, (update) => {
        if (byId.get(id)?.status !== 'running') return
        patch(id, update)
        onUpdate(snapshot())
      })
      patch(id, { ...run, status: signal.aborted ? 'cancelled' : 'completed' })
    } catch (error) {
      patch(id, signal.aborted
        ? { status: 'cancelled' }
        : { status: 'failed', error: error instanceof Error ? error.message : String(error) })
    }
    onUpdate(snapshot())
  }

  while (waiting.size || active.size) {
    let changed = false
    if (signal.aborted) {
      for (const id of waiting) patch(id, { status: 'cancelled' })
      changed = waiting.size > 0
      waiting.clear()
    }

    for (const id of waiting) {
      if (signal.aborted) break
      const task = byId.get(id)!
      const readiness = getReadiness(task, byId)
      if (readiness.blocking.length) {
        const names = readiness.blocking.map(({ title }) => title).join('、')
        patch(id, { status: 'blocked', error: `等待前置任务「${names}」成功。` })
        waiting.delete(id)
        changed = true
        continue
      }
      if (!readiness.ready || active.size >= limit) continue
      waiting.delete(id)
      if (!task.prompt.trim()) {
        patch(id, { status: 'failed', error: '请先填写 Codex 任务指令。' })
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
