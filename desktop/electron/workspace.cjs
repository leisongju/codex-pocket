const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { createMarkdownWorkflowStore } = require('./markdown-store.cjs')
const { normalizeWorkExecutionSettings } = require('./work-items.cjs')
const { resetWorkflowTask, runWorkflow, validateWorkflow, workflowExecutionScope, workflowRetryTargets, workflowTargets } = require('../dist/workflow-engine.cjs')

function sampleWorkflow(directory) {
  return {
    id: 'delivery-check',
    name: '交付检查',
    description: '先摸清项目，再并行检查实现和测试，最后汇总交付结论。',
    hostId: 'local',
    directory,
    concurrency: 2,
    createdAt: Date.now(),
    tasks: [
      { id: 'scan', title: '了解项目', prompt: '阅读 README 和目录结构，说明项目用途、入口和检查范围。', dependencies: [], position: { x: 34, y: 178 }, status: 'ready' },
      { id: 'review', title: '检查实现', prompt: '检查主要实现，列出问题、文件位置和判断依据。', dependencies: ['scan'], position: { x: 302, y: 76 }, status: 'backlog' },
      { id: 'tests', title: '核对测试', prompt: '检查测试和构建入口，指出覆盖范围及遗漏。', dependencies: ['scan'], position: { x: 302, y: 280 }, status: 'backlog' },
      { id: 'report', title: '汇总交付结论', prompt: '根据项目资料整理交付清单、验证项和验证命令。', dependencies: ['review', 'tests'], position: { x: 570, y: 178 }, status: 'backlog' },
    ],
  }
}

function interrupt(tasks) {
  return tasks.map((task) => ['running', 'queued'].includes(task.status)
    ? { ...task, status: 'cancelled', awaitingApproval: undefined, error: '上次运行随应用退出而中断。' }
    : task)
}

const statuses = {
  ready: '待执行', backlog: '等待依赖', queued: '排队中', running: '运行中',
  completed: '已完成', blocked: '已阻塞', failed: '失败', cancelled: '已取消',
}

function signature(workflow, task, hosts) {
  const host = hosts.find(({ id }) => id === (task.hostId || workflow.hostId))
  const fields = [
    workflow.hostId, host?.alias, workflow.directory || host?.cwd, task.prompt, [...task.dependencies].sort(),
  ]
  if (task.agentId || task.hostId || task.directory || task.model || task.handoff === 'outputs' || task.deliverables?.length) {
    fields.push(task.agentId, task.hostId, task.directory, task.model, task.handoff, task.deliverables)
  }
  if (task.execution === 'manual') fields.push(task.execution)
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

function executionState(workflows, hosts) {
  return Object.fromEntries(workflows.map((workflow) => [
    workflow.id,
    Object.fromEntries(workflow.tasks.map((task) => [
      task.id, {
        signature: signature(workflow, task, hosts), status: task.status, attempts: task.attempts,
        runId: task.runId, sessionId: task.sessionId, error: task.error,
        executionHostId: task.executionHostId, executionDirectory: task.executionDirectory, environmentRevision: task.environmentRevision,
        turnId: task.turnId, usage: task.usage,
        resultSummary: task.resultSummary, finishedAt: task.finishedAt, workflowRunId: task.workflowRunId,
      },
    ])),
  ]))
}

function overlayExecution(workflow, hosts, state = {}) {
  const invalid = new Set(workflow.tasks.filter((task) => state[task.id]?.signature !== signature(workflow, task, hosts)).map(({ id }) => id))
  let count
  do {
    count = invalid.size
    for (const task of workflow.tasks) {
      if (task.dependencies.some((dependency) => invalid.has(dependency))) invalid.add(task.id)
    }
  } while (count !== invalid.size)
  return {
    ...workflow,
    tasks: workflow.tasks.map((task) => {
      if (invalid.has(task.id) || !state[task.id]) return task
      const { signature: _signature, ...execution } = state[task.id]
      return { ...task, ...execution }
    }),
  }
}

function progressMarkdown(workflow, run) {
  const titles = new Map(workflow.tasks.map((task) => [task.id, task.title]))
  const completed = workflow.tasks.filter((task) => task.status === 'completed').length
  const lines = ['# ' + workflow.name + ' · 进度', '', workflow.description || '', '',
    `完成 ${completed} / ${workflow.tasks.length} 个任务`, '',
    '[工作流定义](../' + workflow.id + '.md)', '', '## 任务', '']
  for (const task of workflow.tasks) {
    lines.push(`- [${task.status === 'completed' ? 'x' : ' '}] **${task.title}** · ${task.awaitingApproval ? '待人工验收' : statuses[task.status] || task.status}`)
    if (task.dependencies.length) lines.push('  - 前置任务：' + task.dependencies.map((id) => titles.get(id) || id).join('、'))
    if (task.deliverables?.length) lines.push('  - 交付路径：' + task.deliverables.join('、'))
    if (task.error) lines.push('  - 说明：' + task.error.trim().split(/\r?\n/).join(' '))
  }
  const recent = run?.tasks.filter((task) => run.activity[task.id]?.some((entry) => entry.type === 'message')) || []
  if (recent.length) {
    lines.push('', '## 最近执行结果', '')
    for (const task of recent) {
      const outcome = run.activity[task.id].filter((entry) => entry.type === 'message').at(-1).text
      lines.push('### ' + task.title, '', outcome, '')
    }
  }
  return lines.join('\n') + '\n'
}

function atomicWrite(filename, contents) {
  const temporary = filename + '.tmp'
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
  fs.writeFileSync(temporary, contents, { mode: 0o600 })
  fs.renameSync(temporary, filename)
}

function createWorkspace({ directory, filename, codex, events, contextFor = () => '', resolveAgent = () => undefined,
  resolveProject = () => undefined, remoteOwnsHost = () => false, workspaceAccess }) {
  const active = new Map()
  const completions = new Map()
  const confirmations = new Map()
  let timer
  let changeTimer
  const markdown = createMarkdownWorkflowStore(path.join(path.dirname(filename), 'workflows'))
  let workspace
  let stored
  try {
    stored = JSON.parse(fs.readFileSync(filename, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  let loaded = markdown.load()
  if (!loaded.hasFiles && (!stored || stored.workflows?.length)) {
    for (const workflow of stored?.workflows || [sampleWorkflow(directory)]) markdown.save(workflow)
    loaded = markdown.load()
  }
  const hosts = stored?.hosts || [{ id: 'local', name: '本机', alias: '', cwd: directory }]
  const savedExecution = stored?.workflowState || executionState(stored?.workflows || [], hosts)
  workspace = {
    hosts,
    workflows: loaded.workflows.map((workflow) => overlayExecution(workflow, hosts, savedExecution[workflow.id])),
    runs: stored?.runs || [],
    markdownErrors: loaded.errors,
  }
  for (const run of workspace.runs.filter(({ status, runner }) => status === 'running' && runner !== 'ssh')) {
    run.status = 'interrupted'
    run.finishedAt = Date.now()
    run.tasks = interrupt(run.tasks)
    const workflow = workspace.workflows.find(({ id }) => id === run.workflowId)
    if (workflow) workflow.tasks = interrupt(workflow.tasks)
  }
  persist()

  function progressPath(id) {
    return path.join(markdown.directory, '进度', path.basename(markdown.filePath(id)))
  }

  function writeProgress() {
    for (const workflow of workspace.workflows) {
      const result = progressMarkdown(workflow, workspace.runs.find((entry) => entry.workflowId === workflow.id))
      const destination = progressPath(workflow.id)
      try {
        if (!fs.existsSync(destination) || fs.readFileSync(destination, 'utf8') !== result) {
          atomicWrite(destination, result)
        }
      } catch (error) {
        console.warn('Could not save Markdown progress:', error.message)
      }
    }
  }

  function persist() {
    clearTimeout(timer)
    timer = undefined
    atomicWrite(filename, JSON.stringify({
      hosts: workspace.hosts,
      runs: workspace.runs,
      workflowState: executionState(workspace.workflows, workspace.hosts),
    }, null, 2))
    writeProgress()
  }

  function publish() {
    persist()
    events(workspace)
  }

  function reload() {
    const definition = markdown.load()
    const before = JSON.stringify([workspace.workflows, workspace.markdownErrors])
    const previous = workspace.workflows
    const state = executionState(previous, workspace.hosts)
    const edited = definition.workflows.map((workflow) => active.has(workflow.id)
      ? previous.find((entry) => entry.id === workflow.id)
      : overlayExecution(workflow, workspace.hosts, state[workflow.id]))
    for (const workflow of previous) {
      if (active.has(workflow.id) && !edited.some((entry) => entry.id === workflow.id)) edited.push(workflow)
    }
    workspace.workflows = edited
    workspace.markdownErrors = definition.errors
    if (JSON.stringify([edited, definition.errors]) !== before) publish()
  }

  const watcher = fs.watch(markdown.directory, (_event, name) => {
    if (typeof name !== 'string' || !name.endsWith('.md')) return
    clearTimeout(changeTimer)
    changeTimer = setTimeout(() => {
      try { reload() } catch (error) { console.warn('Could not reload Markdown:', error.message) }
    }, 160)
  })
  watcher.unref()

  function flushSoon() {
    if (timer) return
    timer = setTimeout(publish, 300)
  }

  function taskTarget(workflow, task, retainArchived = false) {
    const agent = task.agentId && resolveAgent(task.agentId)
    if (task.agentId && (!agent || agent.workspaceId !== (workflow.workspaceId || 'personal'))) {
      throw new Error('任务「' + task.title + '」的智能体已移除或不属于当前工作区。')
    }
    if (agent?.archivedAt && !retainArchived) throw new Error('任务「' + task.title + '」的智能体已归档，请选择可用的智能体。')
    const host = workspace.hosts.find(({ id }) => id === (task.hostId || agent?.hostId || workflow.hostId))
    if (!host) throw new Error('任务「' + task.title + '」的执行环境已移除。')
    const cwd = (task.directory || (agent?.hostId === host.id && agent.directory) ||
      (host.id === workflow.hostId && workflow.directory) || host.cwd)?.trim()
    if (!cwd) throw new Error('请为任务「' + task.title + '」设置执行目录。')
    return { host, cwd, agent }
  }

  function requireWorkflowHost(hostId) {
    if (remoteOwnsHost(hostId)) throw new Error('执行环境由 SSH 看板队列接管，请等待批次结束或撤回后再运行工作流。')
  }

  function pendingWorkflowHosts(workflow, tasks, targets) {
    const { waiting } = workflowExecutionScope(tasks, targets)
    return [...new Set(tasks.filter(task => waiting.has(task.id) && task.execution !== 'manual').map(task =>
      task.hostId || (task.agentId && resolveAgent(task.agentId)?.hostId) || workflow.hostId))]
  }

  function buildRetryPlan(workflow, ids) {
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string')) throw new Error('请选择失败节点。')
    const [issue] = validateWorkflow(workflow.tasks)
    if (issue) throw new Error(issue.message)
    const { targets, deferred } = workflowRetryTargets(workflow.tasks, ids)
    const { waiting, reused } = workflowExecutionScope(workflow.tasks, targets)
    const context = contextFor(workflow.workspaceId || 'personal')
    const project = workflow.projectId && resolveProject(workflow.projectId)
    const destinations = new Map()
    const inputs = workflow.tasks.filter(({ id }) => waiting.has(id)).map(task => {
      const destination = task.execution === 'manual' ? undefined : taskTarget(workflow, task)
      if (destination) {
        requireWorkflowHost(destination.host.id)
        destinations.set(task.id, destination)
      }
      return { id: task.id, title: task.title, prompt: task.prompt, dependencies: task.dependencies,
        handoff: task.handoff, execution: task.execution, deliverables: task.deliverables,
        host: destination?.host.name, directory: destination?.cwd,
        model: task.model || destination?.agent?.model,
        environmentRevision: destination?.agent?.environmentRevision,
        sessionId: task.sessionId && (!task.executionHostId || task.executionHostId === destination?.host.id) &&
          (!task.executionDirectory || task.executionDirectory === destination?.cwd) ? task.sessionId : undefined };
    })
    const existing = workflow.tasks.filter(({ id }) => reused.has(id))
    const token = createHash('sha256').update(JSON.stringify([
      workflow.id, context, project?.description, inputs,
      [...destinations.values()].map(({ host, cwd, agent }) => [host.id, host.alias, cwd, agent?.instructions, agent?.environmentRevision, agent?.effort, agent?.tier]),
      existing, targets.map(task => [task.id, task.status]), deferred.map(task => [task.id, task.status]),
    ])).digest('hex')
    return { preview: { token, inputs, reused: existing, deferred: deferred.map(({ id, title }) => ({ id, title })) }, targets, destinations, context, project }
  }

  function remotePlan(id, taskId, workspaceId = 'personal') {
    reload()
    const workflow = workspace.workflows.find((item) => item.id === id && !item.template)
    if (!workflow || (workflow.workspaceId || 'personal') !== workspaceId) throw new Error('请选择当前工作区的工作流。')
    const [issue] = validateWorkflow(workflow.tasks)
    if (issue) throw new Error(issue.message)
    const byId = new Map(workflow.tasks.map((task) => [task.id, task]))
    const targets = new Set()
    const pending = taskId ? [taskId] : [...byId.keys()]
    while (pending.length) {
      const key = pending.pop()
      if (targets.has(key)) continue
      const task = byId.get(key)
      if (!task) throw new Error('找不到要运行的工作流节点。')
      targets.add(key)
      pending.push(...task.dependencies)
    }
    if (!targets.size || targets.size > 20) throw new Error('SSH 常驻工作流需要 1 到 20 个节点。')
    const context = contextFor(workspaceId)
    const project = workflow.projectId && resolveProject(workflow.projectId)
    let hostId
    let hostAlias
    const tasks = workflow.tasks.filter(({ id: key }) => targets.has(key)).map((task) => {
      if (task.execution === 'manual') throw new Error('SSH 常驻工作流不能包含人工验收节点。')
      const { host, cwd, agent } = taskTarget(workflow, task)
      requireWorkflowHost(host.id)
      if (!host.alias || (hostId && host.id !== hostId)) throw new Error('SSH 常驻工作流的节点必须在同一台 SSH 主机上。')
      if (!cwd.startsWith('/')) throw new Error('SSH 工作流节点应使用远端绝对路径。')
      if (!task.prompt?.trim()) throw new Error('请填写节点「' + task.title + '」的 Codex 指令。')
      if (agent?.environment?.length || (agent?.tier && agent.tier !== 'default')) {
        throw new Error('节点「' + task.title + '」配置了只能由桌面工作流调用的环境变量或服务档。')
      }
      hostId = host.id
      hostAlias = host.alias
      const prompt = [context && '工作区背景：\n' + context, project?.description && '项目背景：\n' + project.description,
        agent?.instructions && '智能体指令：\n' + agent.instructions, task.prompt].filter(Boolean).join('\n\n')
      return { id: task.id, title: task.title, prompt, dependencies: task.dependencies, cwd, model: task.model || agent?.model, effort: agent?.effort,
        handoff: task.handoff, deliverables: task.deliverables }
    })
    return { workflowId: id, taskId, title: workflow.name, workspaceId, hostId, hostAlias, directory: tasks[0].cwd,
      concurrency: workflow.concurrency, tasks }
  }

  function importRemoteRun(record) {
    if (!record || record.runner !== 'ssh' || !record.id || !record.workflowId) return
    const index = workspace.runs.findIndex(({ id }) => id === record.id)
    if (index !== -1 && JSON.stringify(workspace.runs[index]) === JSON.stringify(record)) return
    if (index === -1) workspace.runs.push(record)
    else workspace.runs[index] = record
    workspace.runs.sort((a, b) => b.startedAt - a.startedAt)
    workspace.runs = workspace.runs.filter((item, position) => position < 60 || item.status === 'running')
    publish()
  }

  function saveWorkflow(workflow) {
    if (!workflow || typeof workflow.id !== 'string' || !workflow.name?.trim() || !Array.isArray(workflow.tasks)) {
      throw new Error('请填写有效的工作流名称。')
    }
    if (active.has(workflow.id)) throw new Error('运行结束后可以编辑工作流。')
    if (!workspace.hosts.some(({ id }) => id === workflow.hostId)) throw new Error('请选择一个执行环境。')
    if (!Number.isInteger(workflow.concurrency) || workflow.concurrency < 1 || workflow.concurrency > 8) {
      throw new Error('并行数应在 1 到 8 之间。')
    }
    const [issue] = validateWorkflow(workflow.tasks)
    if (issue) throw new Error(issue.message)
    if (workflow.projectId) {
      const project = resolveProject(workflow.projectId)
      if (!project || project.workspaceId !== (workflow.workspaceId || 'personal')) {
        throw new Error('工作流关联的项目已移除或不属于当前工作区。')
      }
    }
    const previous = workspace.workflows.find(({ id }) => id === workflow.id)
    for (const task of workflow.tasks) {
      if (!task.hostId && !task.agentId) continue
      const previousTask = previous?.tasks.find(({ id }) => id === task.id)
      const retainArchived = Boolean(previousTask && (previous.workspaceId || 'personal') === (workflow.workspaceId || 'personal') &&
        previousTask.agentId === task.agentId && previousTask.hostId === task.hostId && previousTask.directory === task.directory)
      taskTarget(workflow, task, retainArchived)
    }
    workflow = { ...workflow, createdAt: Number.isFinite(workflow.createdAt) ? workflow.createdAt : Date.now() }
    markdown.save(workflow)
    const index = workspace.workflows.findIndex(({ id }) => id === workflow.id)
    if (index < 0) workspace.workflows.push(workflow)
    else workspace.workflows[index] = workflow
    publish()
    return workspace
  }

  function removeWorkflow(id) {
    if (active.has(id)) throw new Error('请先停止此工作流。')
    markdown.remove(id)
    fs.rmSync(progressPath(id), { force: true })
    workspace.workflows = workspace.workflows.filter((workflow) => workflow.id !== id)
    publish()
    return workspace
  }

  function saveHost(host) {
    if (!host || typeof host.id !== 'string' || !host.name?.trim() || typeof host.cwd !== 'string') {
      throw new Error('请填写环境名称与目录。')
    }
    host = { ...host, name: host.name.trim(), alias: host.alias.trim(), cwd: host.cwd.trim() }
    if (host.id !== 'local' && !/^[A-Za-z0-9][A-Za-z0-9._@:-]*$/.test(host.alias)) {
      throw new Error('请输入有效的 OpenSSH 主机名或别名。')
    }
    if (host.id === 'local') host.alias = ''
    if (host.alias === 'pocket-demo') throw new Error('请选择其他 SSH 主机别名。')
    const index = workspace.hosts.findIndex(({ id }) => id === host.id)
    const former = workspace.hosts[index]
    const defaults = Object.hasOwn(host, 'workExecutionDefaults') ? host.workExecutionDefaults : former?.workExecutionDefaults
    host.workExecutionDefaults = normalizeWorkExecutionSettings(defaults)
    if (!host.workExecutionDefaults) delete host.workExecutionDefaults
    const changed = former && (former.alias !== host.alias || former.cwd !== host.cwd)
    if (changed && remoteOwnsHost(host.id)) throw new Error('此环境由 SSH 看板队列接管，请等待批次结束后再修改。')
    if (changed && workspace.workflows.some((workflow) => workflow.hostId === host.id && active.has(workflow.id))) {
      throw new Error('此环境有工作流正在运行，请在运行结束后修改。')
    }
    const execution = changed ? executionState(workspace.workflows, workspace.hosts) : {}
    if (index < 0) workspace.hosts.push(host)
    else workspace.hosts[index] = host
    if (changed) {
      workspace.workflows = workspace.workflows.map((workflow) => {
        if (workflow.hostId !== host.id) return workflow
        const definition = workflow.tasks.map((task) => ({
          ...task, status: task.dependencies.length ? 'backlog' : 'ready',
          attempts: undefined, runId: undefined, sessionId: undefined, error: undefined,
        }))
        return overlayExecution({ ...workflow, tasks: definition }, workspace.hosts, execution[workflow.id])
      })
    }
    publish()
    return workspace
  }

  function removeHost(id) {
    if (id === 'local') throw new Error('本机环境为内置环境。')
    if (remoteOwnsHost(id)) throw new Error('此环境由 SSH 看板队列接管，请等待批次结束后再移除。')
    if (workspace.workflows.some((workflow) => workflow.hostId === id || workflow.tasks.some((task) => task.hostId === id))) {
      throw new Error('请先为使用此环境的工作流切换执行环境。')
    }
    workspace.hosts = workspace.hosts.filter((host) => host.id !== id)
    publish()
    return workspace
  }

  function start({ id, taskId, repeat = false, automationId, automationChain, workId, titleTaskCode, retry, resumeDownstream, triggerContext, retryBranch }) {
    reload()
    const workflow = workspace.workflows.find((item) => item.id === id)
    if (!workflow) throw new Error('找不到工作流。')
    if (workflow.template) throw new Error('请先从模板创建工作流。')
    if (active.has(id)) throw new Error('此工作流正在运行。')
    const host = workspace.hosts.find((item) => item.id === workflow.hostId)
    if (!host) throw new Error('找不到执行环境。')
    const cwd = workflow.directory?.trim() || host.cwd?.trim()
    if (!cwd) throw new Error('请先设置执行目录。')
    const [issue] = validateWorkflow(workflow.tasks)
    if (issue) throw new Error(issue.message)
    const branch = retryBranch && buildRetryPlan(workflow, retryBranch.ids)
    if (branch && branch.preview.token !== retryBranch.token) throw new Error('分支的指令或输入已经变化，请重新预览。')
    const tasks = !branch && (repeat || retry === 'fresh')
      ? workflow.tasks.map(task => taskId && task.id !== taskId ? task : resetWorkflowTask(task)) : workflow.tasks
    const pending = branch ? branch.targets : workflowTargets(tasks, taskId, resumeDownstream)
    if (!pending.some((task) => task.status !== 'completed')) throw new Error('没有待运行的任务。')
    const executionHostIds = pendingWorkflowHosts(workflow, tasks, pending)
    executionHostIds.forEach(requireWorkflowHost)
    workflow.tasks = tasks

    const run = {
      id: randomUUID(),
      workflowId: id,
      workspaceId: workflow.workspaceId || 'personal',
      automationId,
      automationChain,
      workId,
      taskId,
      ...(branch && { retryTaskIds: retryBranch.ids }),
      title: workflow.name,
      hostId: host.id,
      hostAlias: host.alias || undefined,
      executionHostIds,
      directory: cwd,
      startedAt: Date.now(),
      status: 'running',
      tasks: workflow.tasks,
      activity: {},
    }
    const controller = new AbortController()
    active.set(id, controller)
    workspace.runs.unshift(run)
    workspace.runs = workspace.runs.filter((entry, index) => index < 60 || entry.status === 'running')
    publish()

    function onUpdate(tasks) {
      workflow.tasks = tasks
      run.tasks = tasks
      publish()
    }

    const context = branch ? branch.context : contextFor(workflow.workspaceId || 'personal')
    const project = branch ? branch.project : workflow.projectId && resolveProject(workflow.projectId)
    async function execute(task, signal, report) {
      const handoffs = task.handoff === 'outputs' || task.execution === 'manual'
        ? workflow.tasks.filter((input) => task.dependencies.includes(input.id))
          .flatMap((input) => {
            if (!input.resultSummary && !input.deliverables?.length) return []
            const sourceHost = workspace.hosts.find(({ id }) => id === input.executionHostId)
            const origin = [sourceHost?.name, input.executionDirectory].filter(Boolean).join(' · ')
            const summary = input.resultSummary
            const clipped = summary && summary.length > 4000 ? summary.slice(0, 2700) + '\n…\n' + summary.slice(-1300) : summary
            return [[origin ? input.title + '（' + origin + '）' : input.title, clipped,
              input.deliverables?.length && '交付路径（相对路径以该任务执行目录为准）：\n' + input.deliverables.join('\n'),
            ].filter(Boolean).join('\n')]
          }).join('\n\n').slice(0, 18000) : ''
      if (task.execution === 'manual') {
        const result = await new Promise((resolve, reject) => {
          const key = id + ':' + task.id
          const finish = (error) => {
            confirmations.delete(key)
            signal.removeEventListener('abort', cancel)
            if (error) reject(error)
            else resolve({ resultSummary: ['已人工验收。', handoffs].filter(Boolean).join('\n\n').slice(0, 10000) })
          }
          const cancel = () => finish(new Error('已取消人工验收。'))
          confirmations.set(key, () => finish())
          signal.addEventListener('abort', cancel, { once: true })
          report({ awaitingApproval: true })
          if (signal.aborted) cancel()
        })
        run.activity[task.id] = [{ type: 'manual', time: Date.now(), text: '已人工验收。' }]
        return result
      }
      const { host: target, cwd: targetDirectory, agent } = branch?.destinations.get(task.id) ?? taskTarget(workflow, task)
      requireWorkflowHost(target.id)
      const onSameTarget = (!task.executionHostId || task.executionHostId === target.id) &&
        (!task.executionDirectory || task.executionDirectory === targetDirectory)
      const prompt = [
        context && '工作区背景：\n' + context,
        project?.description && '项目背景：\n' + project.description,
        task.prompt,
        triggerContext && String(triggerContext).slice(0, 16000),
        handoffs && '前置任务交付（来源主机可能与当前主机不同）：\n' + handoffs,
        task.deliverables?.length && '本任务预期交付路径：\n' + task.deliverables.join('\n'),
      ].filter(Boolean).join('\n\n')
      const workDelegation = workspaceAccess?.({ workspaceId: workflow.workspaceId || 'personal', home: target,
        location: { workflowId: workflow.id, projectId: workflow.projectId, taskId: workId, hostId: target.id } })
      const instance = codex.startRun({
        cwd: targetDirectory,
        host: target.alias || undefined,
        prompt,
        instructions: agent?.instructions,
        ...(workDelegation && { workDelegation }),
        titleText: task.title, titleTaskCode,
        sessionId: onSameTarget ? task.sessionId : undefined,
        model: task.model || agent?.model,
        effort: agent?.effort,
        tier: agent?.tier,
        environment: agent?.environment,
        forkEnvironment: Boolean(onSameTarget && task.sessionId && agent && task.environmentRevision !== agent.environmentRevision),
      }, (event) => {
        if (event.turnId && event.type === 'status' && event.status === 'running') report({ turnId: event.turnId })
        if (event.sessionId && event.sessionId !== task.sessionId && event.type === 'thread') {
          report({ runId: event.runId, sessionId: event.sessionId })
        }
        let detail
        if (event.type === 'message' && event.final) detail = event.text || event.output
        if (event.type === 'activity' && event.final) {
          const item = event.item || {}
          detail = [item.label, item.text || item.detail || item.kind].filter(Boolean).join(' · ')
        }
        if (event.type === 'request') detail = 'Codex 等待确认，请在会话中处理。'
        if (event.type === 'status' && event.error) detail = event.error
        if (!detail) return
        const activity = run.activity[task.id] ??= []
        activity.push({ type: event.type, time: Date.now(), text: String(detail).slice(0, 10000) })
        if (activity.length > 45) activity.shift()
        flushSoon()
      })
      report({ runId: instance.id, executionHostId: target.id, executionDirectory: targetDirectory, environmentRevision: agent?.environmentRevision,
        ...(onSameTarget ? {} : { sessionId: undefined }) })
      const cancel = () => void Promise.resolve(codex.cancelRun(instance.id)).catch(() => {})
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
      try {
        const result = await instance.completion
        const links = {
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          ...(result.turnId ? { turnId: result.turnId } : {}),
          ...(result.usage ? { usage: result.usage } : {}),
        }
        if (Object.keys(links).length) report(links)
        const resultSummary = result.output || run.activity[task.id]?.findLast((entry) => entry.type === 'message')?.text
        if (result.status !== 'succeeded') {
          if (resultSummary) report({ resultSummary: String(resultSummary).slice(0, 10000) })
          throw new Error(result.error || 'Codex 会话未完成。')
        }
        return { runId: instance.id, ...links,
          ...(resultSummary ? { resultSummary: String(resultSummary).slice(0, 10000) } : {}) }
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    }

    const completion = runWorkflow(workflow.tasks, {
      execute, onUpdate, signal: controller.signal, taskId, concurrency: workflow.concurrency, workflowRunId: run.id,
      resumeDownstream, retryTaskIds: retryBranch?.ids,
    })
      .then((tasks) => {
        const branchIds = branch && new Set(branch.targets.map(({ id }) => id))
        const targets = branchIds ? tasks.filter(({ id }) => branchIds.has(id)) : workflowTargets(tasks, taskId, resumeDownstream)
        run.status = controller.signal.aborted ? 'canceled'
          : targets.every((task) => task.status === 'completed') ? 'succeeded' : 'failed'
      })
      .catch((error) => {
        run.status = 'failed'
        run.error = error.message
      })
      .finally(() => {
        run.finishedAt = Date.now()
        active.delete(id)
        completions.delete(run.id)
        reload()
        publish()
      }).then(() => run)
    completions.set(run.id, completion)
    return { id: run.id }
  }

  return {
    load: () => workspace,
    remotePlan,
    importRemoteRun,
    waitRun: (id) => completions.get(id) || Promise.resolve(workspace.runs.find((entry) => entry.id === id)),
    markdownPath: (id) => progressPath(id),
    markdownExport(id) {
      const workflow = workspace.workflows.find((item) => item.id === id)
      if (!workflow) throw new Error('找不到工作流。')
      const current = workspace.runs.find((item) => item.workflowId === id)
      const progress = progressMarkdown(workflow, current).replace(/\[工作流定义\]\(\.\.\/[^\n]+\)\n\n/, '')
      const taskBriefs = workflow.tasks.map((task) => '### ' + task.title + '\n\n' + task.prompt).join('\n\n')
      return {
        name: workflow.name,
        text: progress + (taskBriefs ? '\n## 任务指令\n\n' + taskBriefs + '\n' : ''),
      }
    },
    saveWorkflow,
    removeWorkflow,
    saveHost,
    removeHost,
    start,
    previewRetryBranch({ id, ids }) {
      reload()
      const workflow = workspace.workflows.find(item => item.id === id && !item.template)
      if (!workflow || active.has(id)) throw new Error('请选择当前可运行的工作流。')
      return buildRetryPlan(workflow, ids).preview
    },
    approve({ id, taskId }) {
      const confirm = confirmations.get(id + ':' + taskId)
      if (!confirm) return false
      confirm()
      return true
    },
    stop(id) {
      const controller = active.get(id)
      if (controller) controller.abort()
      return Boolean(controller)
    },
    running: () => active.size > 0,
    runningOnHost: (id) => workspace.runs.some(run => run.status === 'running' &&
      (run.executionHostIds ? run.executionHostIds.includes(id) : run.hostId === id || run.tasks.some(task => task.executionHostId === id))),
    shutdown() {
      watcher.close()
      clearTimeout(changeTimer)
      for (const controller of active.values()) controller.abort()
      if (timer) persist()
    },
  }
}

module.exports = { createWorkspace }
