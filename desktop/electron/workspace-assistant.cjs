'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { taskCode, taskMatchesCode } = require('./task-code.cjs')

const assistantId = 'pocket-workspace-agent'
const assistantName = '工作台 Agent'
const assistantTool = 'pocket_workspace'
const object = (value) => value && typeof value === 'object' && !Array.isArray(value)
const pick = (source, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]))
const shared = ['name', 'description', 'hostId', 'directory']
const taskFields = ['title', 'description', 'status', 'priority', 'projectId', 'hostId', 'directory', 'assignee',
  'parentId', 'dependencies', 'acceptance', 'reviewRequired', 'labels', 'dueAt', 'plannedStartAt', 'workerRole',
  'executionSettings', 'continueAgentChat', 'customStageId', 'workflowId', 'isolate', 'allowCanceledDependencies']
const automationFields = ['name', 'description', 'kind', 'enabled', 'schedule', 'triggers', 'action', 'runner', 'execution',
  'projectId', 'agentId', 'squadId', 'repeatEvents', 'webhookFilter']
const stepFields = ['id', 'title', 'prompt', 'dependencies', 'position', 'agentId', 'hostId', 'directory', 'model',
  'handoff', 'deliverables', 'execution']

const commands = {
  tasks: {
    list: 'query 可匹配任务编号、标题或状态', read: 'id 用卡号或 UUID，省略时读取当前任务',
    create: 'data: title, description, status, priority, projectId, hostId, directory, assignee {kind,id}, parentId, dependencies, acceptance, reviewRequired, labels, dueAt, plannedStartAt, workflowId, executionSettings {model,effort,tier}。默认待规划。任务关系可用卡号',
    update: '只传需要修改的字段，同 create。用 queue 派发，不要手动伪造运行状态',
    queue: '入队执行，data 可同时修改负责人和执行设置', stop: '停止运行', withdraw: '撤回待派发任务',
    plan_preview: '查看任务所属整组计划、负责人和依赖', plan_queue: '将整组计划入队。可传预览的 data.revision、assignments 和 executionSettings',
    approve: '通过审核；已入队且具备依赖的下游任务随后自动执行',
    return: 'data.body 说明退回原因，将任务交还执行方', comment: 'data.body 留言',
    archive: '归档', trash: '移入回收站', restore: '恢复', purge: '永久删除回收站中的任务',
    retry: 'data.attemptId 重跑指定尝试，省略时重新入队',
    handoff: 'data.agentId、note、destination {hostId,directory}（跨主机必填），交接并排队',
    binding_options: '列出可绑定的 Codex 会话', bind: 'data.hostId 和 sessionId 绑定执行会话',
    reorder: 'data.ids 为同列任务的新顺序，可用卡号',
    update_many: 'data.ids、patch、addLabels、removeLabels，批量更新任务',
    merge: '以 id 为主卡，data.ids 为要合并的其他卡，executionCardId 指定保留的执行会话',
    edit_comment: 'data.entryId、body、expectedBody，编辑留言', remove_comment: 'data.entryId 和 expectedBody，移除留言',
  },
  automations: {
    list: '查规则和启用状态。data.view 可选 monitors（已登记监视器）或 batches（实验批次）', read: '查看触发条件、动作和近期运行',
    create: 'data: name, description, kind (automation/wake), enabled, projectId, runner (desktop/ssh), execution (run/task), schedule, action。定时类型 manual、interval {minutes}、daily {time,timezone}、weekly {days,time,timezone}、cron {expression,timezone}、once {at:毫秒时间戳}。事件触发可用 work-item-completion {workId,status}、work-field {workId,field,value}、work-due {workId,offsetMinutes}、subtasks-completion {workId}、workflow-completion {workflowId,status}、task-completion {workflowId,taskId,status}。多触发器用 triggers [{schedule,enabled}]。动作可用 codex {hostId,prompt,cwd,sessionId?}、workflow {workflowId,taskId?}、work {workId,prompt?} 或 SSH Python script {hostId,cwd,entry,args}。需要启用时显式 enabled:true',
    update: '只传修改字段；schedule 和 action 作为完整对象提供',
    enable: '启用规则', pause: '暂停规则', run: '运行一次', remove: '移除规则', replay_webhook: '重放上次处理的 Webhook',
    sync_scripts: 'data.hostId 可选，从 SSH 同步已经注册的脚本',
    observe_service: '登记已启动的监视器或调度器。data.hostId 可省略为当前 SSH 主机，data.service 填 name、description、cwd、unit（systemd 用户服务）或 pid + scriptPath（绝对路径），可带 reportPath、heartbeatSeconds、heartbeatField、sessionId（唤醒目标）。自动绑定来源会话，默认唤醒同一会话。不重启原进程',
  },
  workflows: {
    list: '查看工作流', read: '查看步骤、依赖和近期运行',
    create: 'data: name, description, projectId, hostId, directory, concurrency (1–8), tasks。每步有 id、title、prompt、dependencies [步骤 id]，可指定 agentId、hostId、directory、execution (codex/manual)、handoff (none/outputs)',
    update: '只传要修改的字段。传 tasks 时使用 read 返回的完整步骤列表并保留步骤 id',
    run: 'data.taskId 可选；data.workId 可关联到任务卡；data.repeat 可重跑', stop: '停止工作流',
    approve: 'data.taskId 指定当前待审核步骤', retry: 'data.taskId 重跑步骤，可传 workId 和 resumeDownstream', remove: '移除工作流', export: '读取工作流的 Markdown 进度',
  },
  knowledge: {
    list: 'data.projectId 和 location，可按 query 搜索。用 ranges 查看手动纳入的来源。',
    ranges: 'data.projectId, location (library / main / alt:0 / ref:来源 ID)。返回路径规则和手动来源。',
    change_range: 'data.projectId, location, change。纳入或排除用 {type:include/exclude, path, kind:file/directory}；撤销用 type:remove；仅显示纳入路径用 {type:only,value}；移除手动来源用 {type:remove-source}。',
    read: 'data.relative 为 Markdown 相对路径，可指定 data.offset 分页；返回 revision',
    create: 'data.relative 和 text，默认存放在应用资料库', update: 'data.relative, text, revision；先读取当前版本',
    move: 'data.relative, target, revision', delete: 'data.relative, revision；保留版本记录',
    history: 'data.relative 查看历史', version: 'data.relative, id, kind (app/git) 读取指定版本，可指定 offset',
    notes: 'data.relative 查看批注', comment: 'data.relative, revision, text, quote? 添加批注',
    update_note: 'data.relative, id, reply?, resolved?, agentId? 回复、处理或分派批注',
  },
  projects: {
    list: '按名称、分组或目录查询工作区项目', read: '查看项目说明、目标、侧栏分组 folder 和执行目录 directory',
    create: 'data: name, description, goal, folder（可选的侧栏分组名）, hostId, directory（执行环境上的绝对路径）, defaultAgentId, environments [{hostId,directory}]',
    update: '只传要修改的字段。data.folder 为侧栏分组名，传空字符串可取消分组，省略则保留。修改项目路径用 data.directory。',
    remove: '移除项目',
  },
  agents: {
    list: '查询已保存的 Agent', read: '查看角色和配置',
    create: 'data: name, role, description, instructions, hostId, directory, projectId, model, effort, tier',
    update: '只传要修改的字段', archive: '停用 Agent', restore: '恢复 Agent', remove: '移除未被引用的 Agent',
    reorder: 'data.targetId 和可选 after，把 id 移到另一位 Agent 前后',
    launch: 'data.prompt，按 Agent 配置开始一轮。可选 sessionId、directory、hostId',
  },
  squads: {
    list: '查询小队', read: '查看小队和成员', create: 'data: name, description, leadId, agentIds, memberRoles, instructions, directHandoff',
    update: '只传要修改的字段', remove: '移除未被引用的小队',
  },
  environment: { list: '查看本机和 SSH 主机', context: '查看当前项目、任务或工作流',
    create: 'data.name、alias（SSH 配置别名）、cwd（默认绝对目录）',
    update: 'id 为主机 ID，只传要修改的 name、alias、cwd', remove: '移除配置中的 SSH 环境' },
  chats: { list: 'data.hostId、directory、cursor 和 query 搜索会话', read: 'id 为 Codex 会话 ID，data.hostId 和 cursor 可选',
    rename: 'data.name 修改会话名称', archive: '归档会话', restore: '恢复归档', delete: '删除会话', interrupt: '中止这一轮' },
  workspaces: { list: '列出允许管理的工作区', read: 'id 可省略，读取名称、项目背景和编号前缀',
    create: 'data.name、slug、description、context、taskPrefix',
    update: '只传要修改的字段' },
}

const schema = {
  type: 'object',
  properties: {
    area: { type: 'string' },
    action: { type: 'string' },
    id: { type: 'string' },
    query: { type: 'string' },
    data: { type: 'object', additionalProperties: true },
  },
  additionalProperties: false,
}
const assistantDescription = '按用户授权操作 Codex Pocket。空调用查看区域，按需用 area + action=describe 查参数。' +
  '通过工作台创建任务时由 Pocket 自动命名会话。仅在用户要求时改名。' +
  '启动后台监视器或调度器时，用 automations.observe_service 登记并绑定当前会话。'

function clipped(value, offset = 0) {
  const start = Number.isSafeInteger(offset) ? Math.max(0, offset) : 0
  const end = start + 24000
  return { text: value.slice(start, end), ...(end < value.length && { nextOffset: end }) }
}

function createWorkspaceAssistant({ team, workspace, work, execution, automations, knowledge, codex, startWorkflow, onKnowledgeChanged = () => {} }) {
  function forChat({ workspaceId, location = {}, home, internal = false, dedicated = false }) {
    const scope = team.load().workspaces.find(row => row.id === workspaceId)
    if (!scope) throw new Error('找不到当前工作区。')
    const belongs = row => (row.workspaceId || 'personal') === scope.id
    const rows = (kind) => team.load()[kind].filter(belongs)
    const flows = () => workspace.load().workflows.filter(belongs)
    const rules = () => automations.load().automations.filter(belongs)
    const cards = () => work.allItems().filter(belongs)
    const host = (id) => {
      const entry = workspace.load().hosts.find(row => row.id === id)
      if (!entry) throw new Error('找不到所选执行环境。')
      return entry
    }
    const get = (entries, id, name) => {
      const entry = entries.find(row => row.id === id)
      if (!entry) throw new Error('当前工作区找不到' + name + '，请先搜索。')
      return entry
    }
    const project = (id) => id ? get(rows('projects'), id, '项目') : undefined
    function card(id, hidden = false) {
      const found = cards().find(item => item.id === id || id && taskMatchesCode(item, id, scope.taskPrefix))
      if (!found || !hidden && (found.archivedAt || found.trashedAt)) throw new Error('当前工作区找不到该任务，请先搜索。')
      return found
    }
    const flow = (id) => get(flows(), id, '工作流')
    const rule = (id) => get(rules(), id, '自动化')
    const context = {
      task: cards().find(({ id }) => id === location.taskId),
      flow: flows().find(({ id }) => id === location.workflowId),
      rule: rules().find(({ id }) => id === location.automationId),
    }
    if (context.task?.trashedAt || context.task?.archivedAt) delete context.task
    const contextProject = rows('projects').find(({ id }) =>
      id === (location.projectId || context.task?.projectId || context.flow?.projectId || context.rule?.projectId))
    const defaultHost = workspace.load().hosts.find(row => row.id === location.hostId) || home
    const available = internal ? commands : {
      ...Object.fromEntries(Object.entries(commands).filter(([area]) => area !== 'chats')),
      environment: pick(commands.environment, ['list', 'context']),
      workspaces: pick(commands.workspaces, ['list', 'read', 'update']),
    }
    function executionPlace(data, current) {
      const configured = project(Object.hasOwn(data, 'projectId') ? data.projectId : current ? current.projectId : contextProject?.id)
      const environment = host(data.hostId ?? current?.hostId ?? configured?.hostId ?? defaultHost.id)
      const projectDirectory = [configured, ...(configured?.environments || [])].find(item => item?.hostId === environment.id)?.directory
      const directory = data.directory ?? (data.hostId && data.hostId !== current?.hostId ? undefined : current?.directory) ??
        projectDirectory ?? environment.cwd
      if (directory && !(environment.alias ? path.posix : path).isAbsolute(directory)) throw new Error('请输入执行环境上的绝对路径。')
      return { hostId: environment.id, directory: directory || '', projectId: configured?.id }
    }
    function search(entries, query, fields) {
      const terms = String(query || '').normalize('NFKC').toLowerCase().trim().split(/\s+/).filter(Boolean)
      const matches = entries.filter(row => {
        const value = fields(row).filter(Boolean).join(' ').normalize('NFKC').toLowerCase()
        return terms.every(term => value.includes(term))
      })
      return { total: matches.length, matches: matches.slice(0, 40) }
    }
    const taskLabel = (item) => ({ id: item.id, code: taskCode(item, scope.taskPrefix), title: item.title, status: item.status,
      priority: item.priority, projectId: item.projectId, hostId: item.hostId, assignee: item.assignee,
      ...(item.archivedAt && { archived: true }), ...(item.trashedAt && { trashed: true }) })
    const taskDetail = (item) => ({ ...taskLabel(item), ...pick(item, taskFields.filter(key => key !== 'dependencies')),
      description: item.description?.slice(0, 24000), dependencies: (item.dependencies || []).map(id => {
        try { return taskLabel(card(id, true)) } catch { return { id } }
      }), summary: item.summary?.slice(0, 10000), comments: item.comments?.slice(-8).map(comment => ({
        ...pick(comment, ['id', 'kind', 'author', 'at', 'replyTo']), body: comment.body.slice(0, 12000),
      })), attempts: item.attempts?.slice(-8).map(attempt => pick(attempt, ['id', 'status', 'startedAt', 'finishedAt', 'sessionId', 'hostId', 'error'])),
      queueReason: item.queueReason, planId: item.planRequest?.id })
    const flowLabel = ({ id, name, projectId, hostId, tasks, template }) => ({ id, name, projectId, hostId, steps: tasks.length, template })
    const ruleLabel = ({ id, name, kind, enabled, nextRunAt, runner, observer, schedule }) => ({ id, name, kind, enabled, nextRunAt, runner, observer, schedule })
    const recordLabel = ({ id, name, description, role, hostId, directory, folder, projectId, archivedAt }) =>
      ({ id, name, description: description?.slice(0, 300), role, hostId, directory, folder, projectId, archived: !!archivedAt })

    function taskPatch(data, current) {
      const patch = pick(data, taskFields)
      if (['running', 'claimed'].includes(patch.status)) throw new Error('请用 queue 请求真实执行。')
      if (patch.projectId) project(patch.projectId)
      if (patch.hostId) host(patch.hostId)
      if (patch.workflowId) flow(patch.workflowId)
      if (patch.assignee?.kind === 'agent') get(rows('agents'), patch.assignee.id, 'Agent')
      if (patch.assignee?.kind === 'squad') get(rows('squads'), patch.assignee.id, '小队')
      if (patch.parentId) patch.parentId = card(patch.parentId).id
      if (Object.hasOwn(patch, 'dependencies')) {
        if (!Array.isArray(patch.dependencies)) throw new Error('请用列表填写前置任务。')
        patch.dependencies = patch.dependencies.map(id => card(id).id)
      }
      if (current && patch.executionSettings && object(patch.executionSettings)) {
        patch.executionSettings = { ...current.executionSettings, ...patch.executionSettings }
      }
      if (current && ['hostId', 'directory'].some(key => Object.hasOwn(patch, key))) {
        Object.assign(patch, pick(executionPlace(patch, current), ['hostId', 'directory']))
      }
      return patch
    }
    function taskOperation(action, id, query, data) {
      if (action === 'list') {
        const results = search(cards(), query, item => [taskCode(item, scope.taskPrefix), item.legacyTaskCode, item.title, item.status, item.id])
        return { ...results, matches: results.matches.map(taskLabel) }
      }
      if (action === 'create') {
        if (typeof data.title !== 'string' || !data.title.trim()) throw new Error('请输入任务标题。')
        const patch = taskPatch(data)
        return taskLabel(work.save({ status: 'backlog', ...patch, ...executionPlace(patch), workspaceId }))
      }
      if (['reorder', 'update_many'].includes(action)) {
        if (!Array.isArray(data.ids)) throw new Error('请提供任务列表。')
        const ids = data.ids.map(value => card(value).id)
        if (action === 'reorder') work.reorder({ ids })
        else work.updateMany({ workspaceId, ids, patch: taskPatch(data.patch || {}), addLabels: data.addLabels, removeLabels: data.removeLabels })
        return { items: ids.map(value => taskLabel(card(value))) }
      }
      const item = card(id || context.task?.id, true)
      if (action === 'read') return taskDetail(item)
      if (action === 'plan_preview' || action === 'plan_queue') {
        if (!item.planRequest?.id) throw new Error('此任务没有关联整组计划。')
        const args = { workspaceId, requestId: item.planRequest.id }
        return action === 'plan_preview' ? execution.previewWorkPlan(args)
          : execution.executeWorkPlan({ ...args, ...pick(data, ['revision', 'assignments', 'executionSettings']) })
      }
      if (['archive', 'trash', 'restore'].includes(action)) {
        work.manage({ workspaceId, ids: [item.id], action })
        return taskLabel(card(item.id, true))
      }
      if (action === 'purge') {
        work.manage({ workspaceId, ids: [item.id], action })
        return { id: item.id, removed: true }
      }
      if (action === 'binding_options') return execution.workBindingOptions(item.id)
      if (action === 'bind') return execution.bindWorkChat({ id: item.id, ...pick(data, ['hostId', 'sessionId']) }).then(taskLabel)
      if (action === 'handoff') {
        get(rows('agents'), data.agentId, 'Agent')
        return taskLabel(execution.handoffWork({ id: item.id, ...pick(data, ['agentId', 'note', 'destination']) }))
      }
      if (action === 'retry') return taskLabel(data.attemptId
        ? execution.retryAttempt({ id: item.id, attemptId: data.attemptId }) : execution.enqueueWork({ id: item.id }))
      if (action === 'merge') {
        if (!Array.isArray(data.ids)) throw new Error('请提供要合并的任务。')
        work.organize({ workspaceId, primaryId: item.id, mergeIds: data.ids.map(value => card(value).id),
          executionCardId: data.executionCardId && card(data.executionCardId).id })
        return taskLabel(card(item.id))
      }
      if (action === 'edit_comment' || action === 'remove_comment') {
        work.discuss({ id: item.id, workspaceId, action: action === 'edit_comment' ? 'edit' : 'remove',
          ...pick(data, ['entryId', 'body', 'expectedBody']) })
        return { id: item.id, saved: true }
      }
      if (action === 'queue') {
        if (item.status === 'running') throw new Error('此任务正在执行。')
        return taskLabel(execution.enqueueWork({ ...taskPatch(data, item), id: item.id, workspaceId }))
      }
      if (action === 'update') {
        const patch = taskPatch(data, item)
        if (patch.status && item.status === 'running') throw new Error('请先停止当前执行，再更改任务状态。')
        return taskLabel(work.save({ ...patch, id: item.id, workspaceId }))
      }
      if (action === 'withdraw') return taskLabel(work.withdraw(item.id))
      if (action === 'stop') return Promise.resolve(execution.stopWork(item.id)).then(() => taskLabel(card(item.id)))
      if (action === 'approve') {
        if (item.status !== 'review') throw new Error('任务不在待验收状态。')
        const saved = work.save({ id: item.id, status: item.stageHandoff?.next || 'done', confirmStageDispatch: true })
        return { ...taskLabel(saved), waiting: cards().filter(row => row.dispatchRequestedAt && row.dependencies?.includes(item.id)).map(taskLabel) }
      }
      if (action === 'return' && item.status !== 'review') throw new Error('任务不在待验收状态。')
      work.discuss({ workspaceId, id: item.id, entryId: randomUUID(), action: action === 'return' ? 'changes_requested' : 'comment', body: data.body })
      return { ...taskLabel(card(item.id)), saved: true }
    }

    function automateReferences(value) {
      if (!object(value)) throw new Error('请提供有效触发条件和执行动作。')
      const related = value.workflowId && flow(value.workflowId)
      if (value.taskId && !related?.tasks.some(({ id }) => id === value.taskId)) throw new Error('工作流中找不到该步骤。')
      if (value.hostId) host(value.hostId)
      if (value.projectId) project(value.projectId)
      return value.workId ? { ...value, workId: card(value.workId).id } : value
    }
    async function automationOperation(action, id, query, data, event) {
      const originHost = event && workspace.load().hosts.find(entry => (entry.alias || '') === (event.host || ''))
      const source = originHost && typeof event?.sessionId === 'string' && {
        sessionId: event.sessionId, hostId: originHost.id, directory: event.cwd || originHost.cwd,
      }
      if (action === 'list') {
        const matching = rules().filter(row => data.view === 'batches' ? row.observer === 'nnpd' :
          row.observer !== 'nnpd' && (data.view !== 'monitors' || row.action.type === 'script' &&
            (row.observer === 'systemd' || row.observer === 'process' || row.action.wakeSessionId)))
        const results = search(matching, query, row => [row.id, row.name, row.description])
        return { ...results, matches: results.matches.map(ruleLabel) }
      }
      if (action === 'sync_scripts' || action === 'observe_service') {
        const hostId = data.hostId || (action === 'observe_service' ? originHost?.id || defaultHost.id : undefined)
        const hosts = (hostId ? [host(hostId)] : workspace.load().hosts).filter(entry => entry.alias)
        if (data.hostId && !hosts.length) throw new Error('请选择 SSH 环境。')
        if (action === 'observe_service') {
          if (!hosts[0] || !object(data.service)) throw new Error('请提供 SSH 主机和已运行的服务或进程。')
          const service = { ...data.service, cwd: data.service.cwd || (source?.hostId === hosts[0].id && source.directory) || hosts[0].cwd,
            sessionId: data.service.sessionId ?? (source?.hostId === hosts[0].id ? source.sessionId : undefined) }
          const result = await automations.observeService({ workspaceId, host: hosts[0], service, source })
          const observed = result.automations.find(entry => entry.workspaceId === workspaceId && entry.action?.hostId === hosts[0].id &&
            (service.pid === undefined ? entry.observer === 'systemd' && entry.action.entry === service.unit
              : entry.observer === 'process' && entry.pid === service.pid && entry.action.entry === service.scriptPath))
          if (!observed) throw new Error('服务尚未出现在自动化看板。')
          return { ...ruleLabel(observed), source: observed.source, wakeSessionId: observed.action.wakeSessionId }
        }
        await automations.syncScripts({ workspaceId, hosts, refresh: !!hostId })
        return rules().filter(entry => entry.observer).slice(0, 40).map(ruleLabel)
      }
      const current = action === 'create' ? undefined : rule(id || context.rule?.id)
      if (action === 'read') return { ...ruleLabel(current), ...pick(current, [...automationFields, 'source', 'heartbeatSeconds', 'heartbeatAt', 'pauseUntil']),
        runs: automations.load().runs.filter(run => run.automationId === current.id).slice(0, 5).map(run =>
          pick(run, ['id', 'status', 'startedAt', 'finishedAt', 'error', 'summary'])) }
      if (action === 'remove') {
        await automations.remove(current.id)
        return { id: current.id, removed: true }
      }
      if (action === 'run') return automations.runNow(current.id)
      if (action === 'replay_webhook') return automations.replayWebhook(current.id)
      const patch = pick(data, automationFields)
      const clean = { ...current, ...patch, ...(action === 'enable' && { enabled: true }), ...(action === 'pause' && { enabled: false }) }
      const draft = { ...clean, id: current?.id || randomUUID(), workspaceId, enabled: clean.enabled === true,
        projectId: Object.hasOwn(clean, 'projectId') ? clean.projectId : contextProject?.id }
      if (draft.projectId) project(draft.projectId)
      if (draft.agentId) get(rows('agents'), draft.agentId, 'Agent')
      if (draft.squadId) get(rows('squads'), draft.squadId, '小队')
      draft.schedule = automateReferences(draft.schedule)
      if (draft.triggers) {
        if (!Array.isArray(draft.triggers)) throw new Error('请用列表填写触发器。')
        draft.triggers = draft.triggers.map(trigger => ({ ...trigger, schedule: automateReferences(trigger.schedule) }))
      }
      draft.action = automateReferences(draft.action?.type === 'codex' && !draft.action.hostId
        ? { ...draft.action, hostId: executionPlace(draft).hostId } : draft.action)
      await automations.save(draft, source)
      return ruleLabel(rule(draft.id))
    }
    async function workflowOperation(action, id, query, data) {
      if (action === 'list') {
        const results = search(flows(), query, row => [row.id, row.name, row.description])
        return { ...results, matches: results.matches.map(flowLabel) }
      }
      const current = action === 'create' ? undefined : flow(id || context.flow?.id)
      if (action === 'read') return { ...flowLabel(current), ...pick(current, ['description', 'directory', 'concurrency']),
        tasks: current.tasks.map(task => pick(task, [...stepFields, 'status', 'awaitingApproval'])),
        runs: workspace.load().runs.filter(run => run.workflowId === current.id).slice(0, 4).map(run =>
          ({ id: run.id, status: run.status, startedAt: run.startedAt })) }
      if (action === 'remove') {
        workspace.removeWorkflow(current.id)
        return { id: current.id, removed: true }
      }
      if (action === 'stop') return { id: current.id, stopped: !!workspace.stop(current.id) }
      if (action === 'approve') return { id: current.id, approved: !!workspace.approve({ id: current.id, taskId: data.taskId }) }
      if (action === 'export') return workspace.markdownExport(current.id)
      if (action === 'run' || action === 'retry') {
        const run = startWorkflow({ id: current.id, taskId: data.taskId, workId: data.workId ? card(data.workId).id : undefined,
          repeat: data.repeat === true, retry: action === 'retry', resumeDownstream: data.resumeDownstream === true })
        return { id: current.id, runId: run.id, status: run.status }
      }
      const patch = pick(data, ['name', 'description', 'concurrency', 'template'])
      let tasks = current?.tasks
      if (Object.hasOwn(data, 'tasks')) {
        if (!Array.isArray(data.tasks) || data.tasks.length > 60) throw new Error('请提供有效的步骤列表。')
        tasks = data.tasks.map(step => {
          if (!object(step)) throw new Error('工作流步骤格式无效。')
          const previous = current?.tasks.find(existing => existing.id === step.id)
          const entry = { status: step.dependencies?.length ? 'backlog' : 'ready', ...previous, ...pick(step, stepFields) }
          if (!Array.isArray(entry.dependencies)) entry.dependencies = []
          if (entry.agentId) get(rows('agents'), entry.agentId, 'Agent')
          return entry
        })
      }
      const draft = { id: randomUUID(), concurrency: 1, ...current, ...patch, ...executionPlace(data, current), workspaceId, tasks }
      workspace.saveWorkflow(draft)
      return flowLabel(flow(draft.id))
    }

    async function knowledgeOperation(action, query, data) {
      const configured = project(data.projectId || contextProject?.id)
      if (!configured) throw new Error('请选择资料所属的项目；可先查询 projects。')
      const selected = location.document?.projectId === configured.id ? location.document : undefined
      const storage = data.location || (action === 'create' ? 'library' : selected?.location) || 'library'
      const args = { projectId: configured.id, location: storage,
        relative: data.relative ?? (action !== 'create' && selected?.location === storage ? selected.relative : undefined) }
      if (action === 'ranges') return knowledge.ranges({ projectId: configured.id, location: storage })
      if (action === 'change_range') {
        if (!object(data.change)) throw new Error('请提供资料范围变更。')
        const result = await knowledge.ranges({ projectId: configured.id, location: storage, change: data.change })
        onKnowledgeChanged({ projectId: configured.id, location: storage })
        return result
      }
      if (action === 'list') {
        const result = await knowledge.list({ ...args, query })
        return { files: result.files.slice(0, 60), truncated: result.truncated || result.files.length > 60 }
      }
      if (action === 'read') {
        const doc = await knowledge.read(args)
        return { ...doc, ...clipped(doc.text, data.offset) }
      }
      if (action === 'version') return clipped(await knowledge.version({ ...args, ...pick(data, ['id', 'kind']) }), data.offset)
      if (action === 'history') return (await knowledge.history(args)).slice(0, 25)
      if (action === 'notes') return (await knowledge.notes(args)).slice(-15)
      if (action === 'comment') {
        const note = await knowledge.addNote({ ...args, ...pick(data, ['text', 'quote', 'revision']) })
        onKnowledgeChanged(args)
        return note
      }
      if (action === 'update_note') {
        if (data.agentId) get(rows('agents'), data.agentId, 'Agent')
        const note = await knowledge.updateNote({ ...args, ...pick(data, ['id', 'agentId', 'reply', 'resolved']) })
        onKnowledgeChanged(args)
        return note
      }
      if (action === 'move' || action === 'delete') {
        if (!args.relative || !/^[a-f0-9]{64}$/.test(data.revision || '')) throw new Error('请先读取当前资料的版本。')
        const target = action === 'move' ? data.target : undefined
        const result = await knowledge.manage({ ...args, action, target, revision: data.revision })
        onKnowledgeChanged({ ...args, target })
        return { ...args, target, ...result }
      }
      if (action === 'update' && !/^[a-f0-9]{64}$/.test(data.revision || '')) throw new Error('请先读取当前资料的版本。')
      const doc = await knowledge.save({ ...args, text: data.text, revision: action === 'create' ? null : data.revision })
      onKnowledgeChanged(args)
      return pick(doc, ['relative', 'revision', 'hostId', 'directory', 'absolute'])
    }

    async function teamOperation(area, action, id, query, data) {
      const kind = { projects: 'project', agents: 'agent', squads: 'squad' }[area]
      if (action === 'list') {
        const results = search(rows(area), query, row => [row.id, row.name, row.description, row.role,
          ...(kind === 'project' ? [row.folder, row.directory] : [])])
        return { ...results, matches: results.matches.map(recordLabel) }
      }
      const fields = kind === 'project' ? [...shared, 'folder', 'goal', 'defaultAgentId', 'environments', 'maxConcurrent', 'serializeDirectory', 'color']
        : kind === 'agent' ? [...shared, 'role', 'instructions', 'projectId', 'model', 'effort', 'tier', 'starters', 'icon']
          : ['name', 'description', 'leadId', 'agentIds', 'memberRoles', 'directHandoff', 'instructions']
      const current = action === 'create' ? undefined : get(rows(area), id || (kind === 'project' && contextProject?.id), kind === 'project' ? '项目' : '团队记录')
      if (action === 'read') return { ...recordLabel(current), ...pick(current, fields) }
      if (action === 'archive' || action === 'restore') {
        team.archiveAgent({ id: current.id, archived: action === 'archive' })
        return recordLabel(get(rows(area), current.id, 'Agent'))
      }
      if (action === 'remove') {
        team.remove({ kind, id: current.id })
        return { id: current.id, removed: true }
      }
      if (action === 'reorder') {
        const target = get(rows('agents'), data.targetId, 'Agent')
        team.reorderAgents({ workspaceId, sourceId: current.id, targetId: target.id, after: data.after })
        return rows('agents').map(recordLabel)
      }
      if (action === 'launch') {
        if (typeof data.prompt !== 'string' || !data.prompt.trim()) throw new Error('请输入交给 Agent 的内容。')
        if (data.hostId) host(data.hostId)
        const result = await execution.launchAgent({ agentId: current.id, ...pick(data, ['prompt', 'directory', 'hostId', 'sessionId']) }).opened
        if (result.error) throw new Error(result.error)
        return result
      }
      const patch = pick(data, fields)
      const place = kind === 'squad' ? {} : executionPlace(patch, current)
      if (kind === 'project') delete place.projectId
      const record = { id: randomUUID(), ...current, ...patch, ...place, workspaceId }
      team.save({ kind, record })
      return recordLabel(get(rows(area), record.id, '团队记录'))
    }

    async function chatOperation(action, id, query, data) {
      const selected = host(data.hostId || defaultHost.id)
      const args = { id, host: selected.alias || undefined }
      if (action === 'list') return codex.listThreads({ ...args, cwd: data.directory, query, cursor: data.cursor, archived: data.archived, limit: 25 })
      if (action === 'read') return codex.readThread({ ...args, cursor: data.cursor, limit: 20 })
      if (action === 'rename') return codex.renameThread({ ...args, name: data.name })
      const method = { archive: 'archiveThread', restore: 'unarchiveThread', delete: 'deleteThread', interrupt: 'cancelThread' }[action]
      return codex[method](args)
    }

    function environmentOperation(action, id, data) {
      const fields = ['id', 'name', 'alias', 'cwd']
      if (action === 'list') return workspace.load().hosts.map(row => pick(row, fields))
      if (action === 'context') return { workspaceId, projectId: contextProject?.id, task: context.task && taskLabel(context.task),
        workflowId: context.flow?.id, automationId: context.rule?.id, hostId: defaultHost.id,
        document: location.document?.projectId === contextProject?.id ? location.document : undefined }
      const current = action !== 'create' && host(id)
      if (action === 'remove') { workspace.removeHost(current.id); return { id: current.id, removed: true } }
      const record = { id: randomUUID(), alias: '', ...current, ...pick(data, fields.filter(key => key !== 'id')) }
      workspace.saveHost(record)
      return pick(host(record.id), fields)
    }

    function workspaceOperation(action, id, data) {
      const scopes = internal ? team.load().workspaces : [scope]
      const fields = ['name', 'slug', 'description', 'context', 'taskPrefix']
      if (action === 'list') return scopes.map(row => ({ id: row.id, name: row.name, taskPrefix: row.taskPrefix }))
      const current = action === 'create' ? undefined : get(scopes, id || workspaceId, '工作区')
      if (action === 'read') return { id: current.id, ...pick(current, fields) }
      const record = { id: randomUUID(), ...current, ...pick(data, fields) }
      team.save({ kind: 'workspace', record })
      const saved = get(team.load().workspaces, record.id, '工作区')
      return { id: saved.id, ...pick(saved, fields) }
    }

    return {
      toolName: assistantTool, workspaceId, schema, description: assistantDescription, fallback: false, requireNativeTool: dedicated,
      requiredToolFields: ['area', 'action'],
      handle({ area, action = 'describe', id, query, data = {} } = {}, event) {
        if (!area && action === 'describe') return { areas: Object.keys(available), context: { workspaceId, hostId: defaultHost.id },
          ...(internal && { workspace: '传 data.workspaceId 可选择其他工作区' }) }
        if (!Object.hasOwn(available, area) || !object(data)) throw new Error('请选择有效的工作台区域。')
        if (action === 'describe') {
          if (!data.operation) return available[area]
          if (!Object.hasOwn(available[area], data.operation)) throw new Error('该区域没有此操作。')
          return { [data.operation]: available[area][data.operation] }
        }
        if (!Object.hasOwn(available[area], action)) throw new Error('该区域没有此操作，请先调用 describe。')
        if (internal && data.workspaceId && data.workspaceId !== workspaceId) {
          const { workspaceId: target, ...args } = data
          return forChat({ workspaceId: target, home, internal }).handle({ area, action, id, query, data: args }, event)
        }
        switch (area) {
          case 'tasks': return taskOperation(action, id, query, data)
          case 'automations': return automationOperation(action, id, query, data, event)
          case 'workflows': return workflowOperation(action, id, query, data)
          case 'knowledge': return knowledgeOperation(action, query, data)
          case 'environment': return environmentOperation(action, id, data)
          case 'chats': return chatOperation(action, id, query, data)
          case 'workspaces': return workspaceOperation(action, id, data)
          default: return teamOperation(area, action, id, query, data)
        }
      },
    }
  }
  return { forChat }
}

function withWorkspaceTool(board, access) {
  if (!access || !board) return board || access
  if (board.toolName === assistantTool || board.additionalTools?.some(tool => tool.toolName === assistantTool)) return board
  const actions = board.schema?.properties?.action?.enum
  const carrier = actions && !actions.includes('people') ? 'list' : 'people'
  const workspaceTool = { ...access, handle(request, event) {
    if (!request.area && (request.action == null || request.action === 'describe')) {
      const result = access.handle(request, event)
      return { ...result, areas: [...result.areas, 'board'] }
    }
    if (request.area === 'board' && (request.action == null || request.action === 'describe')) {
      const available = board.schema.properties.action.enum || []
      const operation = request.data?.operation
      if (!operation) return available
      if (!available.includes(operation)) throw new Error('该区域没有此操作。')
      const fields = { ...board.schema.properties }
      delete fields.action
      if (operation !== 'create') { delete fields.plan; delete fields.dispatch }
      if (operation !== 'submit_report') delete fields.report
      if (operation !== 'propose') delete fields.proposal
      if (operation !== 'deliver') delete fields.file
      return { action: operation, call: '将字段放在 data 中', fields }
    }
    return access.handle(request, event)
  } }
  return { ...board, workspaceId: access.workspaceId, additionalTools: [...(board.additionalTools || []), workspaceTool], singleWorkspaceTool: true,
    handle(request, event) {
      if (request.action === carrier && typeof request.query === 'string' && request.query.startsWith('pocket-workspace:')) {
        return access.handle(JSON.parse(request.query.slice('pocket-workspace:'.length)), event)
      }
      return board.handle(request, event)
    } }
}

function assistantChats(filename) {
  function read() {
    try { return JSON.parse(fs.readFileSync(filename, 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error }
  }
  return {
    get(workspaceId) { const records = read(); return Object.hasOwn(records, workspaceId) ? records[workspaceId] : undefined },
    find(hostId, sessionId) { return Object.entries(read()).find(([, chat]) => chat.hostId === hostId && chat.sessionId === sessionId)?.[0] },
    save(workspaceId, chat) {
      const records = { ...read(), [workspaceId]: chat }
      const temporary = filename + '.' + randomUUID() + '.tmp'
      try {
        fs.writeFileSync(temporary, JSON.stringify(records, null, 2), { mode: 0o600, flag: 'wx' })
        fs.renameSync(temporary, filename)
      } finally { fs.rmSync(temporary, { force: true }) }
      return chat
    },
  }
}

module.exports = { assistantId, assistantName, assistantTool, assistantSchema: schema, assistantDescription, assistantChats, createWorkspaceAssistant, withWorkspaceTool }
