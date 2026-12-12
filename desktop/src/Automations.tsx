import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import {
  ArrowDownRight, ArrowUpRight, BellRing, CalendarDays, CircleAlert, CircleCheck, Clock3, Copy,
  GitBranch, History, LoaderCircle, Pencil, Play, Plus, Search, Terminal, Trash2, Webhook,
} from 'lucide-react'
import { pocket } from './desktop'
import type {
  AutomationAction, AutomationDefinition, AutomationDelivery, AutomationDraft, AutomationRun, AutomationSchedule, AutomationState,
  CodexThread, TeamData, WorkData, Workspace,
} from './desktop'
import { Dialog, errorText } from './components'
import { WakeQueue } from './WakeQueue'
import './Automations.css'

interface AutomationProps {
  workspace: Workspace
  workspaceId: string
  team: TeamData
  work: WorkData
  tab?: 'all' | 'wakes'
  initialWorkId?: string
  initialRunId?: string
  initialRuleId?: string
  notify: (message: string) => void
  onOpenThread?: (id: string, hostId: string, directory: string, messageId?: string) => void
  onOpenWorkflow?: (id: string, taskId?: string, runId?: string) => void
  onOpenWork?: (id: string) => void
  onOpenReport?: (path: string, hostId: string, directory: string) => void
  onSelection?: (id?: string) => void
}

type Inputs = Pick<AutomationProps, 'workspace' | 'workspaceId' | 'team' | 'work'>
type AutomationKind = 'automation' | 'wake'

const emptyState: AutomationState = { automations: [], runs: [] }
const days = ['日', '一', '二', '三', '四', '五', '六']
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const timedTriggers = new Set<AutomationSchedule['type']>(['interval', 'cron', 'hourly', 'daily', 'weekly', 'once'])
const triggerNames: Record<AutomationSchedule['type'], string> = {
  manual: '手动',
  interval: '固定间隔',
  cron: 'Cron',
  hourly: '每小时',
  daily: '每天',
  weekly: '每周',
  once: '指定时间',
  webhook: 'Webhook',
  'workflow-completion': '工作流结束',
  'task-completion': '工作流任务结束',
  'work-item-completion': '工作台任务结束',
  'work-field': '任务字段变为',
  'subtasks-completion': '所有子任务关闭',
  'work-due': '任务到期提醒',
}
const triggerGroups = {
  schedule: { label: '定时', types: ['interval', 'cron', 'hourly', 'daily', 'weekly', 'once'] },
  webhook: { label: 'Webhook', types: ['webhook'] },
  event: { label: '任务或工作流事件', types: ['workflow-completion', 'task-completion', 'work-item-completion', 'work-field', 'subtasks-completion', 'work-due'] },
  manual: { label: '手动', types: ['manual'] },
} satisfies Record<string, { label: string; types: AutomationSchedule['type'][] }>
const fields = { status: '状态', priority: '优先级', assignee: '负责人' } as const
const fieldStatuses = { backlog: '待规划', queued: '待办', running: '进行中', review: '审核中', blocked: '已阻塞', done: '已完成', failed: '失败', canceled: '已取消' }
const fieldPriorities = { none: '无优先级', low: '低', normal: '普通', high: '高', urgent: '紧急' }
const receiptStatus = { accepted: '已接收', ignored: '已忽略', duplicate: '重复' } as const
const runStatus = {
  queued: '等待执行', running: '运行中', succeeded: '已完成', failed: '失败',
  interrupted: '已中断', canceled: '已取消', skipped: '已跳过',
} as const
const outcomeNames: Record<string, string> = {
  succeeded: '成功', completed: '成功', done: '成功', failed: '失败',
  canceled: '取消', cancelled: '取消', interrupted: '中断', closed: '关闭', blocked: '阻塞',
}

function date(value?: number | null) {
  return value && Number.isFinite(value) ? dateFormat.format(value) : '—'
}

function localDateInput(value: number) {
  const time = new Date(value)
  return new Date(value - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

function monitorStatus(rule: AutomationDefinition, now: number) {
  if (!rule.enabled) return '已暂停'
  if (!rule.heartbeatSeconds) return rule.observer ? '按事件观察' : '等待调度'
  if (rule.heartbeatAt && now - rule.heartbeatAt <= 2 * rule.heartbeatSeconds * 1000) return '正常等待'
  if (now - (rule.heartbeatAt || rule.updatedAt || now) > 2 * rule.heartbeatSeconds * 1000) return '心跳超时'
  return '等待首个心跳'
}

function isMonitor(rule: AutomationDefinition) {
  return rule.action.type === 'script' && rule.observer !== 'nnpd' &&
    (rule.observer === 'systemd' || rule.observer === 'process' || !!rule.action.wakeSessionId)
}

function ruleView(rule: AutomationDefinition) {
  return rule.kind === 'wake' ? 'wakes' : rule.observer === 'nnpd' ? 'batches' : 'all'
}

function pythonMonitorReceiver(rule: AutomationDefinition, rules: AutomationDefinition[]) {
  const action = rule.action
  if (action.type !== 'script' || !action.wakeSessionId) return undefined
  return rules.find(item => item.workspaceId === rule.workspaceId && item.publicWebhook && item.action.type === 'codex' &&
    item.action.hostId === action.hostId && item.action.sessionId === action.wakeSessionId)
}

function pythonMonitorExample(rule: AutomationDefinition, rules: AutomationDefinition[]) {
  if (rule.action.type !== 'script') return ''
  const { cwd, entry, args } = rule.action
  const config = {
    id: rule.id, name: rule.name, cwd, entry, args: args.map((_arg, index) => 'ARG_' + (index + 1)), schedule: rule.schedule, enabled: rule.enabled,
    ...(rule.observer && { observer: rule.observer }), heartbeatSeconds: rule.heartbeatSeconds || 60,
    ...(rule.action.python && { python: rule.action.python }),
    sourceSessionId: 'SOURCE_SESSION_ID', ...(rule.action.wakeSessionId && { wakeSessionId: 'WAKE_SESSION_ID' }),
  }
  const wake = pythonMonitorReceiver(rule, rules)
  const filterValue = wake?.webhookFilter?.equals
  let filterPayload: unknown = { result: 'EXAMPLE_RESULT' }
  if (wake?.webhookFilter?.jsonPath && filterValue !== undefined) {
    let value: unknown = filterValue
    try { value = JSON.parse(filterValue) } catch { /* A bare expected value is matched as text. */ }
    filterPayload = wake.webhookFilter.jsonPath.split('.').reduceRight((nested, key) => ({ [key]: nested }), value)
  }
  return [
    'import hashlib, hmac, json, os, subprocess, tempfile, urllib.request',
    'from pathlib import Path',
    '',
    'cli = Path.home() / ".local/state/codex-pocket/automation.py"',
    '# 将示例中的占位值替换成会话 ID、实际参数和事件数据。',
    'config = json.loads(' + JSON.stringify(JSON.stringify(config, null, 2)) + ')',
    '# 登记一次。后台循环中每隔 heartbeatSeconds 秒上报心跳。',
    'with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8") as config_file:',
    '    json.dump(config, config_file)',
    '    config_file.flush()',
    '    subprocess.run(["python3", str(cli), "register", config_file.name], check=True)',
    'subprocess.run(["python3", str(cli), "heartbeat", config["id"]], check=True)',
    '',
    wake ? '# 接收规则：' + wake.name.replace(/[\r\n]+/g, ' ') : '# 在自动化中配置唤醒会话的外部 Webhook，使用其地址和 HMAC 密钥。',
    '# 同一事件重发时沿用 event_id。可在规则的投递和运行记录查看结果。',
    'def send_event(event_id, event, action, payload):',
    '    data = json.dumps(payload).encode()',
    '    secret = os.environ["POCKET_WEBHOOK_SECRET"].encode()',
    '    sig = hmac.new(secret, data, hashlib.sha256).hexdigest()',
    '    request = urllib.request.Request(os.environ["POCKET_WEBHOOK_URL"], data=data, headers={',
    '        "Content-Type": "application/json", "X-Hub-Signature-256": "sha256=" + sig,',
    '        "Idempotency-Key": event_id,',
    '        "X-Pocket-Event": event, "X-Pocket-Action": action,',
    '    })',
    '    with urllib.request.urlopen(request, timeout=15) as response:',
    '        return json.load(response)',
    '',
    'send_event("STABLE_EVENT_ID", ' + JSON.stringify(wake?.webhookFilter?.event || 'EVENT_NAME') + ', ' +
      JSON.stringify(wake?.webhookFilter?.action || 'ACTION_NAME') + ', json.loads(' + JSON.stringify(JSON.stringify(filterPayload)) + '))',
  ].join('\n')
}

function CallbackPreview({ rule, inputs, onClose }: { rule: AutomationDefinition; inputs: Inputs; onClose: () => void }) {
  const [payload, setPayload] = useState('{}')
  const [eventName, setEventName] = useState('')
  const [actionName, setActionName] = useState('')
  const [result, setResult] = useState<Awaited<ReturnType<typeof pocket.previewAutomationWebhook>>>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function preview(event: FormEvent) {
    event.preventDefault()
    setResult(undefined)
    setError('')
    setBusy(true)
    try { setResult(await pocket.previewAutomationWebhook({ id: rule.id, payload: JSON.parse(payload), event: eventName, action: actionName })) }
    catch (error) { setError(error instanceof SyntaxError ? '请输入有效的 JSON。' : errorText(error)) }
    finally { setBusy(false) }
  }
  const action = rule.action
  const item = action.type === 'work' ? inputs.work.items.find(item => item.id === action.workId) : undefined
  return <Dialog title="模拟 Python 回调" onClose={onClose}>
    <form className="form-stack" onSubmit={preview}>
      <label>示例回调 JSON<textarea autoFocus rows={6} spellCheck={false} disabled={busy} value={payload} maxLength={65_536}
        onChange={event => { setPayload(event.target.value); setResult(undefined); setError('') }} /></label>
      <details><summary>请求头</summary><div className="automation-form-row">
        <label>X-Pocket-Event<input disabled={busy} value={eventName} onChange={event => { setEventName(event.target.value); setResult(undefined) }} /></label>
        <label>X-Pocket-Action<input disabled={busy} value={actionName} onChange={event => { setActionName(event.target.value); setResult(undefined) }} /></label>
      </div></details>
      <p className="quiet">模拟只计算条件和交接内容。</p>
      {error && <p className="automation-error" role="alert">{error}</p>}
      {result && <div role="status" className="form-stack">
        <strong>模拟结果 · {result.matches ? result.enabled ? '匹配并触发' : '匹配，规则已暂停' : '条件不匹配'}</strong>
        <span>目标 · {actionText(action, inputs)}{action.type === 'codex' ? ' · ' + (action.sessionId || '新建会话')
          : item?.sessionId ? ' · ' + item.sessionId : ''}</span>
        {result.matches && <pre className="automation-delivery-payload">{result.prompt}</pre>}
      </div>}
      <div className="form-actions"><button type="button" className="button secondary" onClick={onClose}>关闭</button>
        <button className="button primary" disabled={busy}>模拟</button></div>
    </form>
  </Dialog>
}

function PauseDialog({ rule, now, close, save }: {
  rule: AutomationDefinition; now: number; close: () => void;
  save: (until: number | null, wholeProject: boolean) => Promise<{ name: string; error: string }[]>;
}) {
  const [until, setUntil] = useState(() => localDateInput(Math.max(rule.pauseUntil || 0, Date.now() + 3600_000)))
  const [wholeProject, setWholeProject] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(at: number | null) {
    setBusy(true)
    setError('')
    try {
      const failures = await save(at, wholeProject)
      if (failures.length) setError(failures.map(({ name, error }) => name + ' · ' + error).join('\n'))
      else close()
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }
  return <Dialog title="暂停到指定时间" onClose={close}>
    <form className="form-stack" onSubmit={event => { event.preventDefault(); void submit(Date.parse(until)) }}>
      {rule.projectId && <label>范围<select value={wholeProject ? 'project' : 'rule'} onChange={event => setWholeProject(event.target.value === 'project')}>
        <option value="rule">此规则</option><option value="project">该项目下现有的桌面与 SSH 调度规则</option>
      </select></label>}
      <label>恢复时间<input required type="datetime-local" value={until} onChange={event => setUntil(event.target.value)} /></label>
      <p className="quiet">到期恢复触发。暂停期间的新事件与定时触发会跳过，已进入队列的运行继续处理。</p>
      {error && <p className="automation-error" role="alert">{error}</p>}
      <div className="form-actions">
        {Number(rule.pauseUntil) > now && <button className="button secondary" type="button" disabled={busy} onClick={() => void submit(null)}>立即结束限时暂停</button>}
        <button className="button secondary" type="button" onClick={close}>取消</button>
        <button className="button primary" type="submit" disabled={busy}>保存</button>
      </div>
    </form>
  </Dialog>
}

function workflowName(id: string, workspace: Workspace) {
  return workspace.workflows.find((item) => item.id === id)?.name || '已移除的工作流'
}

function workName(id: string, work: WorkData) {
  return work.items.find((item) => item.id === id)?.title || '已移除的任务'
}

function scheduleText(schedule: AutomationSchedule, inputs: Inputs) {
  switch (schedule.type) {
    case 'interval': return '每隔 ' + schedule.minutes + ' 分钟'
    case 'cron': return schedule.expression + ' · ' + schedule.timezone
    case 'manual': return '手动运行'
    case 'hourly': return '每小时第 ' + schedule.minute + ' 分钟'
    case 'daily': return '每天 ' + schedule.time
    case 'weekly': return '周' + schedule.days.map((day) => days[day]).join('、') + ' ' + schedule.time
    case 'once': return date(schedule.at)
    case 'webhook': return 'Webhook'
    case 'workflow-completion':
      return workflowName(schedule.workflowId, inputs.workspace) + ' · ' + outcomeNames[schedule.status || 'succeeded']
    case 'task-completion': {
      const task = inputs.workspace.workflows.find((flow) => flow.id === schedule.workflowId)?.tasks.find((item) => item.id === schedule.taskId)
      return (task?.title || '已移除的任务') + ' · ' + outcomeNames[schedule.status || 'completed']
    }
    case 'work-item-completion':
      return workName(schedule.workId, inputs.work) + ' · ' + outcomeNames[schedule.status || 'done']
    case 'work-field': {
      const value = schedule.field === 'assignee'
        ? [...inputs.team.agents, ...inputs.team.members, ...inputs.team.squads].find(({ id }) => id === schedule.value)?.name || (schedule.value === 'none' ? '未分配' : schedule.value)
        : Object.entries(schedule.field === 'status' ? fieldStatuses : fieldPriorities).find(([id]) => id === schedule.value)?.[1] || schedule.value
      return workName(schedule.workId, inputs.work) + ' · ' + fields[schedule.field] + ' → ' + value
    }
    case 'subtasks-completion': return workName(schedule.workId, inputs.work) + ' · 所有子任务关闭'
    case 'work-due': return workName(schedule.workId, inputs.work) + ' · ' + (schedule.offsetMinutes ? '提前 ' + schedule.offsetMinutes + ' 分钟' : '截止时')
  }
}

function actionText(action: AutomationAction, inputs: Inputs) {
  if (action.type === 'work') return workName(action.workId, inputs.work)
  if (action.type === 'script') return (inputs.workspace.hosts.find(host => host.id === action.hostId)?.name || 'SSH') + ' · Python'
  if (action.type === 'codex') {
    const host = inputs.workspace.hosts.find((item) => item.id === action.hostId)?.name || '执行环境'
    return host + ' · ' + (action.sessionId ? '已有 Codex 会话' : '新 Codex 会话')
  }
  const flow = inputs.workspace.workflows.find((item) => item.id === action.workflowId)
  const task = flow?.tasks.find((item) => item.id === action.taskId)
  return task ? (flow?.name + ' / ' + task.title) : flow?.name || '已移除的工作流'
}

function TriggerIcon({ schedule }: { schedule: AutomationSchedule }) {
  if (schedule.type === 'manual') return <Play size={16} />
  if (schedule.type === 'webhook') return <Webhook size={16} />
  if (schedule.type.endsWith('-completion')) return <GitBranch size={16} />
  return <CalendarDays size={16} />
}

function Status({ status }: { status: AutomationRun['status'] }) {
  return <span className={'automation-status ' + status}>
    {status === 'running' ? <LoaderCircle size={13} className="automation-spinner" /> :
      status === 'succeeded' ? <CircleCheck size={13} /> :
        status === 'failed' || status === 'interrupted' ? <CircleAlert size={13} /> : <Clock3 size={13} />}
    {runStatus[status] || status}
  </span>
}

export function Automations({ tab = 'all', initialWorkId, initialRunId, initialRuleId, notify, onOpenThread, onOpenWorkflow, onOpenWork, onOpenReport, onSelection, ...inputs }: AutomationProps) {
  const [mode, setMode] = useState<'all' | 'wakes' | 'monitors' | 'batches'>(tab)
  const kind: AutomationKind = mode === 'wakes' ? 'wake' : 'automation'
  const [state, setState] = useState<AutomationState>(emptyState)
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState('')
  const [screen, setScreen] = useState<'definitions' | 'runs' | 'deliveries' | 'pending'>('definitions')
  const [selectedRun, setSelectedRun] = useState<string>()
  const [selectedId, setSelectedId] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [triggerFilter, setTriggerFilter] = useState<keyof typeof triggerGroups | ''>('')
  const [runFilter, setRunFilter] = useState('all')
  const [runRule, setRunRule] = useState('')
  const [runHost, setRunHost] = useState('')
  const [runSince, setRunSince] = useState('')
  const [runUntil, setRunUntil] = useState('')
  const [deliveryRule, setDeliveryRule] = useState('')
  const [previewRule, setPreviewRule] = useState<AutomationDefinition>()
  const [pauseRule, setPauseRule] = useState<AutomationDefinition>()
  const [now, setNow] = useState(Date.now)
  const [busy, setBusy] = useState(false)
  const [editor, setEditor] = useState<{ definition?: AutomationDefinition; workId?: string; duplicate?: boolean } | null>(null)
  const [removing, setRemoving] = useState<AutomationDefinition>()
  const [scriptSetup, setScriptSetup] = useState(false)
  const initialWork = useRef<string | undefined>(undefined)
  const routedRun = useRef<string | undefined>(undefined)
  const routedRule = useRef<string | undefined>(undefined)

  useEffect(() => { setMode(tab) }, [tab])

  useEffect(() => {
    let mounted = true
    let received = false
    const stop = pocket.onAutomations((data) => {
      if (!mounted) return
      received = true
      setState(data)
      setFailure('')
      setLoading(false)
    })
    void pocket.listAutomations().then((data) => {
      if (mounted && !received) setState(data)
    }).catch((error) => {
      if (mounted && !received) setFailure(errorText(error))
    }).finally(() => {
      if (mounted) setLoading(false)
    })
    return () => { mounted = false; stop() }
  }, [])

  useEffect(() => {
    setScreen('definitions')
    setQuery('')
    setFilter('all')
    setTriggerFilter('')
    setRunFilter('all')
    setRunRule('')
    setRunHost('')
    setRunSince('')
    setRunUntil('')
    setDeliveryRule('')
    setSelectedId('')
  }, [inputs.workspaceId])

  useEffect(() => {
    const sync = () => { if (!document.hidden) void pocket.syncScriptAutomations({ workspaceId: inputs.workspaceId }).catch(() => {}) }
    sync()
    const handle = window.setInterval(sync, 60_000)
    return () => window.clearInterval(handle)
  }, [inputs.workspaceId])

  const routedDefinition = state.automations.find(({ id, workspaceId }) => id === initialRuleId && (workspaceId || 'personal') === inputs.workspaceId)
  useEffect(() => {
    if (!initialRuleId) routedRule.current = undefined
    if (!routedDefinition || routedRule.current === routedDefinition.id) return
    const nextMode = ruleView(routedDefinition)
    if (nextMode !== mode) { setMode(nextMode); return }
    routedRule.current = routedDefinition.id
    setScreen('definitions')
    setFilter('all')
    setTriggerFilter('')
    setQuery('')
    setSelectedId(routedDefinition.id)
  }, [initialRuleId, mode, routedDefinition])

  const routedRunRow = state.runs.find(({ id, workspaceId }) => id === initialRunId && (workspaceId || 'personal') === inputs.workspaceId)
  const routedRunRule = state.automations.find(rule => rule.id === routedRunRow?.automationId)
  const routedRunMode = routedRunRule ? ruleView(routedRunRule) : routedRunRow?.kind === 'wake' ? 'wakes' : 'all'
  useEffect(() => {
    if (!initialRunId || !routedRunRow || routedRun.current === initialRunId) return
    if (routedRunMode !== mode) {
      setMode(routedRunMode)
      return
    }
    routedRun.current = initialRunId
    setSelectedRun(initialRunId)
    setScreen('runs')
    setQuery('')
    setRunFilter('all')
  }, [initialRunId, mode, routedRunRow, routedRunMode])

  useEffect(() => {
    if (kind !== 'wake' || !initialWorkId || initialWork.current === initialWorkId) return
    initialWork.current = initialWorkId
    setEditor({ workId: initialWorkId })
  }, [kind, initialWorkId])

  const workspaceRules = useMemo(() => state.automations.filter(entry => (entry.workspaceId || 'personal') === inputs.workspaceId),
    [state.automations, inputs.workspaceId])
  const monitors = useMemo(() => workspaceRules.filter(isMonitor), [workspaceRules])
  const batchIds = useMemo(() => new Set(workspaceRules.filter(rule => rule.observer === 'nnpd').map(rule => rule.id)), [workspaceRules])
  const definitions = useMemo(() => mode === 'monitors' ? monitors : workspaceRules.filter(entry => ruleView(entry) === mode),
    [workspaceRules, mode, monitors])
  const ruleNames = useMemo(() => new Map(definitions.map((rule) => [rule.id, rule.name])), [definitions])
  const runs = useMemo(() => state.runs.filter((run) => ruleNames.has(run.automationId) ||
    ((mode === 'all' || mode === 'wakes') && !batchIds.has(run.automationId) && run.workspaceId === inputs.workspaceId && run.kind === kind)),
    [state.runs, ruleNames, batchIds, inputs.workspaceId, kind, mode])
  const clockNeeded = !!pauseRule || (screen === 'definitions' && definitions.some(rule =>
    rule.pauseUntil || (rule.action.type === 'script' && rule.enabled && rule.heartbeatSeconds)))
  useEffect(() => {
    if (!clockNeeded) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 5_000)
    return () => window.clearInterval(timer)
  }, [clockNeeded])
  const term = query.trim().toLocaleLowerCase()
  const triggerTypes: AutomationSchedule['type'][] | undefined = triggerFilter ? triggerGroups[triggerFilter].types : undefined
  const visible = definitions.filter((rule) => {
    if (filter !== 'all' && (filter === 'enabled') !== (rule.enabled && !(rule.pauseUntil && rule.pauseUntil > now))) return false
    const schedules = rule.triggers?.length ? rule.triggers.map(({ schedule }) => schedule) : [rule.schedule]
    if (triggerTypes && !schedules.some(({ type }) => triggerTypes.includes(type))) return false
    return !term || [rule.name, ...schedules.map((schedule) => scheduleText(schedule, inputs)), actionText(rule.action, inputs)]
      .some((value) => value.toLocaleLowerCase().includes(term))
  })
  const runSinceTime = runSince ? Date.parse(runSince + 'T00:00:00') : undefined
  const runUntilTime = runUntil ? Date.parse(runUntil + 'T23:59:59.999') : undefined
  const visibleRuns = screen === 'runs' ? runs.map((run) => ({ ...run, name: run.name ||
    ruleNames.get(run.automationId) || '已移除的规则' }))
    .filter((run) => (!runRule || run.automationId === runRule) && (runFilter === 'all' || run.status === runFilter) &&
      (!runHost || (run.hostId || 'unknown') === runHost) &&
      (runSinceTime === undefined || (run.startedAt || run.scheduledAt || 0) >= runSinceTime) &&
      (runUntilTime === undefined || (run.startedAt || run.scheduledAt || 0) <= runUntilTime) &&
      (!term || [run.name, run.triggerDetail || ''].some((value) => value.toLocaleLowerCase().includes(term)))) : []
  const activeRules = new Map<string, number>()
  for (const run of runs) {
    if (run.status === 'running') activeRules.set(run.automationId, (activeRules.get(run.automationId) || 0) + 1)
  }
  const runRules = new Map(ruleNames)
  for (const entry of runs) {
    if (!runRules.has(entry.automationId)) runRules.set(entry.automationId, entry.name || '已移除的规则')
  }
  const ruleNameCounts = new Map<string, number>()
  for (const name of runRules.values()) ruleNameCounts.set(name, (ruleNameCounts.get(name) || 0) + 1)
  const selected = visible.find((rule) => rule.id === selectedId) ?? visible[0]
  const monitorReceiver = selected && pythonMonitorReceiver(selected, state.automations)
  const paused = Boolean(selected?.pauseUntil && selected.pauseUntil > now)
  useEffect(() => { onSelection?.(screen === 'definitions' ? selected?.id : undefined) }, [onSelection, screen, selected?.id])
  const [forwardHost, setForwardHost] = useState('')
  const sshHosts = inputs.workspace.hosts.filter(host => host.alias)
  const selectedSsh = sshHosts.find(host => host.id === forwardHost)
    || sshHosts.find(host => selected?.action.type === 'codex' && host.id === selected.action.hostId) || sshHosts[0]
  const webhookAddress = selected?.externalWebhookUrl ? new URL(selected.externalWebhookUrl) : undefined
  const forwardCommand = selectedSsh?.alias && webhookAddress
    ? 'ssh -NT -o ExitOnForwardFailure=yes -R 127.0.0.1:' + webhookAddress.port + ':127.0.0.1:' + webhookAddress.port + ' -- ' + "'" + selectedSsh.alias.replaceAll("'", "'\\''") + "'"
    : ''
  const latest = selected ? runs.filter((run) => run.automationId === selected.id).slice(0, 4) : []
  const observedRun = selected && isMonitor(selected) ? latest[0] : undefined
  const [selectedDelivery, setSelectedDelivery] = useState<string>()
  const deliveries = (state.deliveries || []).filter(({ workspaceId, event, action, automationId }) =>
    workspaceId === inputs.workspaceId && (!deliveryRule || deliveryRule === automationId) && (!term || [event, action, state.automations.find(({ id }) => id === automationId)?.name]
      .some((value) => value?.toLocaleLowerCase().includes(term))))
  const createLabel = kind === 'wake' ? '新建唤醒' : '新建自动化'

  async function perform(action: () => Promise<void>) {
    setBusy(true)
    try { await action() }
    catch (error) { notify(errorText(error)) }
    finally { setBusy(false) }
  }

  function run(definition: AutomationDefinition) {
    void perform(async () => {
      await pocket.runAutomation(definition.id)
    })
  }

  function openRun(id: string) {
    const row = state.runs.find(entry => entry.id === id)
    const runRule = state.automations.find(rule => rule.id === row?.automationId)
    const destination = runRule ? ruleView(runRule) : row?.kind === 'wake' ? 'wakes' : 'all'
    if (row && destination !== mode && !ruleNames.has(row.automationId)) {
      setMode(destination)
      // Set the destination after the tab reset on mode change.
      requestAnimationFrame(() => setScreen('runs'))
    } else setScreen('runs')
    setQuery('')
    setRunFilter('all')
    setRunRule('')
    setRunHost('')
    setRunSince('')
    setRunUntil('')
    setSelectedRun(id)
  }

  async function save(value: Parameters<typeof pocket.saveAutomation>[0]) {
    const result = await pocket.saveAutomation(value)
    setState(result)
    if (value.id) setSelectedId(value.id)
    setEditor(null)
  }

  return <div className="automation-page">
    <header className="automation-heading">
      <h1>自动化</h1>
      <div className="automation-actions">
        {!!sshHosts.length && <button type="button" className="button secondary" onClick={() => setScriptSetup(true)}><Terminal size={15} />接入脚本</button>}
        <button type="button" className="button primary" onClick={() => setEditor({})}><Plus size={16} />{createLabel}</button>
      </div>
    </header>
    <div className="automation-toolbar">
      <nav className="automation-tabs" aria-label="自动化视图">
        <button type="button" className={screen === 'definitions' && mode === 'all' ? 'active' : ''} aria-pressed={screen === 'definitions' && mode === 'all'}
          onClick={() => { setMode('all'); setScreen('definitions') }}>全部自动化</button>
        <button type="button" className={screen === 'definitions' && mode === 'monitors' ? 'active' : ''} aria-pressed={screen === 'definitions' && mode === 'monitors'}
          onClick={() => { setMode('monitors'); setScreen('definitions') }}>后台监视器{monitors.length > 0 && ' ' + monitors.length}</button>
        {batchIds.size > 0 && <button type="button" className={screen === 'definitions' && mode === 'batches' ? 'active' : ''} aria-pressed={screen === 'definitions' && mode === 'batches'}
          onClick={() => { setMode('batches'); setScreen('definitions') }}>实验批次</button>}
        <button type="button" className={screen === 'definitions' && mode === 'wakes' ? 'active' : ''} aria-pressed={screen === 'definitions' && mode === 'wakes'}
          onClick={() => { setMode('wakes'); setScreen('definitions') }}>任务唤醒</button>
        <button type="button" className={screen === 'pending' ? 'active' : ''} onClick={() => setScreen('pending')}>待唤醒与接力</button>
        <button type="button" className={screen === 'runs' ? 'active' : ''} aria-pressed={screen === 'runs'}
          onClick={() => setScreen('runs')}><History size={14} />运行记录</button>
        <button type="button" className={screen === 'deliveries' ? 'active' : ''} aria-pressed={screen === 'deliveries'}
          onClick={() => { setDeliveryRule(''); setScreen('deliveries') }}><Webhook size={14} />Webhook 投递</button>
      </nav>
      <div className="automation-filters">
        <label className="automation-search"><Search size={14} /><input type="search" aria-label="搜索自动化" value={query}
          onChange={(event) => setQuery(event.target.value)} placeholder="搜索名称" /></label>
        {screen === 'definitions' && <>
          <select aria-label="按状态筛选" value={filter} onChange={(event) => setFilter(event.target.value)}>
            <option value="all">所有状态</option><option value="enabled">已启用</option><option value="paused">已暂停</option>
          </select>
          <select aria-label="按触发方式筛选" value={triggerFilter} onChange={(event) => setTriggerFilter(event.target.value as typeof triggerFilter)}>
            <option value="">所有触发方式</option>
            {Object.entries(triggerGroups).map(([id, group]) => <option key={id} value={id}>{group.label}</option>)}
          </select>
        </>}
        {screen === 'runs' && <>
          <select aria-label="按规则筛选运行记录" value={runRule} onChange={(event) => setRunRule(event.target.value)}>
            <option value="">所有规则</option>
            {[...runRules].map(([id, name]) => <option key={id} value={id}>{name}{(ruleNameCounts.get(name) || 0) > 1 ? ' · ' + id.slice(0, 8) : ''}</option>)}
          </select>
          <select aria-label="筛选运行结果" value={runFilter} onChange={(event) => setRunFilter(event.target.value)}>
          <option value="all">所有运行结果</option>
          {Object.entries(runStatus).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></>}
        {screen === 'runs' && <>
          <select aria-label="按主机筛选运行记录" value={runHost} onChange={event => setRunHost(event.target.value)}>
            <option value="">所有主机</option>
            {[...new Set(runs.map(({ hostId }) => hostId || 'unknown'))].map(id => <option key={id} value={id}>
              {id === 'unknown' ? '未报告主机' : inputs.workspace.hosts.find(host => host.id === id)?.name || id}
            </option>)}
          </select>
          <label className="automation-date-filter">起始日期 <input type="date" value={runSince} max={runUntil || undefined} onChange={event => setRunSince(event.target.value)} /></label>
          <label className="automation-date-filter">结束日期 <input type="date" value={runUntil} min={runSince || undefined} onChange={event => setRunUntil(event.target.value)} /></label>
        </>}
      </div>
    </div>
    {failure && <p className="automation-error" role="alert"><CircleAlert size={15} />{failure}</p>}
    {loading ? <div className="center-state"><LoaderCircle size={23} className="automation-spinner" /><p>正在读取自动化</p></div> :
      screen === 'runs' ? <RunHistory runs={visibleRuns} selectedRun={selectedRun} hosts={inputs.workspace.hosts}
        onOpenThread={onOpenThread} onOpenWorkflow={onOpenWorkflow} onOpenWork={onOpenWork} onOpenReport={onOpenReport}
        onOpenDelivery={(id) => { setSelectedDelivery(id); setDeliveryRule(''); setQuery(''); setScreen('deliveries') }} /> :
      screen === 'pending' ? <WakeQueue {...inputs} rules={state.automations} openCard={onOpenWork} edit={definition => setEditor({ definition })} notify={notify} /> :
      screen === 'deliveries' ? <DeliveryHistory deliveries={deliveries} rules={state.automations} runs={state.runs} selectedId={selectedDelivery}
        onOpenRun={openRun} busy={busy} onReplay={(id) => void perform(async () => {
          const result = await pocket.replayAutomationDelivery(id)
          openRun(result.runId)
        })} /> :
        visible.length === 0 ? <div className="center-state">
          {kind === 'wake' ? <BellRing size={24} /> : <CalendarDays size={24} />}
          <h2>{definitions.length ? '没有匹配的规则' : kind === 'wake' ? '还没有唤醒规则' : '还没有自动化'}</h2>
          {!!definitions.length && <button type="button" className="button secondary compact"
            onClick={() => { setQuery(''); setFilter('all'); setTriggerFilter('') }}>清除筛选</button>}
          {!definitions.length && <p>{kind === 'wake' ? '在指定时间或任务完成后继续现有工作。' : '创建规则，或接入 SSH 上已有的自动化。'}</p>}
          {!definitions.length && <button type="button" className="button secondary" onClick={() => setEditor({})}><Plus size={14} />{createLabel}</button>}
        </div> : <div className="automation-workbench">
          <div className="automation-list">
            <div className="automation-row automation-columns"><span>名称</span><span>触发</span><span>下次运行</span><span>状态</span></div>
            {visible.map((rule) => <button className={'automation-row' + (selected?.id === rule.id ? ' selected' : '')} type="button"
              key={rule.id} aria-pressed={selected?.id === rule.id} onClick={() => setSelectedId(rule.id)}>
              <span className="automation-name">{rule.action.type === 'script' ? <Terminal size={16} /> : <TriggerIcon schedule={rule.schedule} />}<strong title={rule.name}>{rule.name}</strong></span>
              <span title={rule.observer ? '由原脚本触发' : scheduleText(rule.schedule, inputs)}>{rule.observer === 'nnpd' ? '实验队列' : rule.observer ? '外部调度' : rule.triggers ? rule.triggers.filter(t => t.enabled).length + ' 个触发器' : triggerNames[rule.schedule.type]}</span>
              <span>{date(rule.nextRunAt ?? rule.nextAt)}</span>
              <span className={rule.remoteError || !rule.enabled || Number(rule.pauseUntil) > now ? 'automation-paused' : 'automation-enabled'}><i />
                {rule.serviceMissing ? '未找到服务' : rule.remoteError ? '待同步' : activeRules.has(rule.id) ? isMonitor(rule) ? '运行中' : '运行中 · ' + activeRules.get(rule.id) :
                  Number(rule.pauseUntil) > now ? '限时暂停' : rule.action.type === 'script' ? monitorStatus(rule, now) : rule.enabled ? '已启用' : '已暂停'}</span>
            </button>)}
          </div>
          {selected && <aside className="automation-inspector" aria-label="规则详情">
            <div className="automation-detail-title"><h2>{selected.name}</h2>{!selected.observer && <button type="button" className="icon-button" aria-label="编辑规则"
              title="编辑规则" onClick={() => setEditor({ definition: selected })}><Pencil size={15} /></button>}</div>
            {selected.description && <p>{selected.description}</p>}
            <dl className="automation-details">
              <div><dt>触发方式</dt><dd>{selected.observer === 'systemd' ? '原 systemd 用户服务' : selected.observer === 'process' ? '现有后台进程' : selected.observer ? '由原脚本触发' : selected.triggers?.map((t, i) => <div key={i}>{scheduleText(t.schedule, inputs)}{!t.enabled && ' · 已暂停'}</div>) ?? scheduleText(selected.schedule, inputs)}</dd></div>
              {'timezone' in selected.schedule && selected.schedule.timezone && <div><dt>时区</dt><dd>{selected.schedule.timezone}</dd></div>}
              {isRepeatable(selected.schedule.type) && <div><dt>重复</dt><dd>{(selected.repeatEvents ?? selected.kind !== 'wake') ? '每次状态变化均触发' : '首次匹配后关闭规则'}</dd></div>}
              <div><dt>执行目标</dt><dd>{actionText(selected.action, inputs)}</dd></div>
              <div><dt>调度位置</dt><dd>{selected.observer ? 'SSH 主机 · 只读观察' : selected.runner === 'ssh' ? 'SSH 主机 · 常驻' : '桌面应用'}</dd></div>
              {selected.action.type === 'script' && <>
                <div><dt>{selected.observer === 'systemd' ? '服务' : '入口'}</dt><dd><code>{selected.action.entry}</code></dd></div>
                {selected.observer === 'systemd' && selected.scriptPath && <div><dt>脚本</dt><dd><code>{selected.scriptPath}</code></dd></div>}
                {selected.pid && <div><dt>进程 PID</dt><dd><code>{selected.pid}</code></dd></div>}
                <div><dt>目录</dt><dd><code>{selected.action.cwd}</code></dd></div>
                {!!selected.action.args.length && <div><dt>参数</dt><dd><code>{JSON.stringify(selected.action.args)}</code></dd></div>}
                <div><dt>监控状态</dt><dd>{monitorStatus(selected, now)}{selected.heartbeatAt ? ' · 最后心跳 ' + date(selected.heartbeatAt) :
                  latest[0] ? ' · 最近事件 ' + date(latest[0].startedAt || latest[0].scheduledAt) : ' · 暂无已接收事件'}</dd></div>
                {selected.heartbeatSeconds && <div><dt>检查间隔</dt><dd>{selected.heartbeatSeconds} 秒</dd></div>}
                {selected.action.wakeSessionId && <div><dt>唤醒会话</dt><dd>{onOpenThread
                  ? <button type="button" className="button secondary compact" onClick={() => {
                    if (selected.action.type === 'script' && selected.action.wakeSessionId) onOpenThread(selected.action.wakeSessionId, selected.action.hostId, selected.action.cwd)
                  }}>打开唤醒目标<ArrowUpRight size={13} /></button> : <code>{selected.action.wakeSessionId}</code>}</dd></div>}
              </>}
              {selected.source && <div><dt>登记来源</dt><dd><button type="button" className="button secondary compact" disabled={!onOpenThread} onClick={() => {
                const source = selected.source!
                onOpenThread?.(source.sessionId, source.hostId, source.directory, source.messageId)
              }}>{selected.source.messageId ? '打开来源消息' : '打开来源会话'}<ArrowUpRight size={13} /></button></dd></div>}
              {paused && <div><dt>限时暂停</dt><dd>恢复于 {date(selected.pauseUntil)}。暂停期间的新事件与定时触发会跳过，已进入队列的运行继续处理。</dd></div>}
              {selected.execution === 'task' && <div><dt>执行方式</dt><dd>创建任务后执行</dd></div>}
              {selected.projectId && <div><dt>项目</dt><dd>{inputs.team.projects.find((project) => project.id === selected.projectId)?.name || '已移除'}</dd></div>}
              {selected.webhookUrl && <div><dt>Webhook</dt><dd className="automation-url">
                <code title={selected.webhookUrl}>{selected.webhookUrl}</code><button className="icon-button" type="button" aria-label="复制 Webhook 地址"
                  onClick={() => void pocket.copyText(selected.webhookUrl!).catch((error) => notify(errorText(error)))}><Copy size={13} /></button>
              </dd></div>}
              {selected.externalWebhookUrl && <div><dt>外部接收地址</dt><dd><code>{selected.externalWebhookUrl}</code>
                <button className="button secondary compact" onClick={() => void pocket.copyText(selected.externalWebhookUrl!).catch((error) => notify(errorText(error)))}>复制地址</button>
                <button className="button secondary compact" onClick={() => void pocket.copyText(selected.webhookUrl?.split('/').at(-1) || '').catch((error) => notify(errorText(error)))}>复制 HMAC 密钥</button>
                <small>X-Hub-Signature-256 = sha256= 加上原始请求体的 HMAC-SHA256 十六进制摘要</small>
                {forwardCommand && webhookAddress && <details><summary>通过 SSH 接收</summary>
                  <label>远端主机<select aria-label="Webhook 转发主机" value={selectedSsh?.id} onChange={e => setForwardHost(e.target.value)}>
                    {sshHosts.map(host => <option key={host.id} value={host.id}>{host.name}</option>)}</select></label>
                  <p>在桌面终端保持此转发，远端服务即可向下方地址发送签名请求。</p>
                  <code>{forwardCommand}</code>
                  <button className="button secondary compact" onClick={() => void pocket.copyText(forwardCommand).catch(e => notify(errorText(e)))}>复制转发命令</button>
                  <code>{'http://127.0.0.1:' + webhookAddress.port + webhookAddress.pathname}</code>
                </details>}
              </dd></div>}
            </dl>
            {selected.remoteError && <p className="automation-error" role="status">{selected.remoteError}</p>}
            <div className="automation-actions">
              {observedRun?.hostId && observedRun.reportPath && onOpenReport && <button type="button" className="button secondary compact"
                onClick={() => onOpenReport(observedRun.reportPath!, observedRun.hostId!, observedRun.directory || '')}>查看状态文件</button>}
              {observedRun?.hostId && observedRun.sessionId && onOpenThread && selected.action.type === 'script' && !selected.action.wakeSessionId &&
                <button type="button" className="button secondary compact" onClick={() => onOpenThread(observedRun.sessionId!, observedRun.hostId!, observedRun.directory || '')}>
                  打开运行会话<ArrowUpRight size={13} />
                </button>}
              {!selected.observer && <>
              <button type="button" className="button secondary compact" disabled={busy}
                onClick={() => setEditor({ definition: selected, duplicate: true })}><Copy size={13} />复制规则</button>
              <button type="button" className="button primary compact" disabled={busy || paused || Boolean(selected.remoteError) || latest.some(({ status }) => status === 'running' || status === 'queued')}
                onClick={() => run(selected)}><Play size={13} />立即运行</button>
              <button type="button" className="button secondary compact" disabled={busy} onClick={() => void perform(async () => {
                setState(await pocket.saveAutomation({ ...selected, enabled: !selected.enabled }))
              })}>{selected.enabled ? '暂停' : '启用'}</button>
              <button type="button" className="button secondary compact" disabled={busy || !selected.enabled && !paused}
                onClick={() => setPauseRule(selected)}>{paused ? '调整恢复时间' : '暂停到指定时间'}</button>
              </>}
              {(selected.schedule.type === 'webhook' || selected.triggers?.some(trigger => trigger.schedule.type === 'webhook')) && <>
                <button type="button" className="button secondary compact" onClick={() => setPreviewRule(selected)}>模拟回调</button>
                <button type="button" className="button secondary compact" onClick={() => {
                  setDeliveryRule(selected.id); setSelectedDelivery(undefined); setQuery(''); setScreen('deliveries')
                }}>查看此规则的投递</button>
              </>}
              {selected.action.type === 'script' && !selected.observer && <button type="button" className="button secondary compact"
                onClick={() => void pocket.copyText(pythonMonitorExample(selected, state.automations)).then(() => notify('已复制 Python 监控接入示例'), error => notify(errorText(error)))}>
                <Copy size={13} />复制 Python 接入示例</button>}
              {monitorReceiver && <button type="button" className="button secondary compact" onClick={() => {
                setDeliveryRule(monitorReceiver.id); setSelectedDelivery(undefined); setQuery(''); setScreen('deliveries')
              }}>查看监控回调投递<ArrowUpRight size={13} /></button>}
              <button type="button" className="icon-button automation-delete" disabled={busy} title="移除规则" aria-label="移除规则"
                onClick={() => setRemoving(selected)}><Trash2 size={15} /></button>
            </div>
            <div className="automation-recent">
              <h3>最近运行</h3>
              {!!latest.length && <button type="button" className="button secondary compact" onClick={() => {
                setScreen('runs')
                setQuery('')
                setRunFilter('all')
                setRunRule(selected.id)
                setRunHost('')
                setRunSince('')
                setRunUntil('')
                setSelectedRun(latest[0].id)
              }}>查看此规则的全部运行</button>}
              {latest.length ? latest.map((item) => <button type="button" className="automation-recent-run" key={item.id} onClick={() => openRun(item.id)}><Status status={item.status} /><span>{item.triggerDetail || date(item.startedAt || item.scheduledAt)}</span><ArrowUpRight size={13} /></button>) :
                <p>尚无运行记录</p>}
            </div>
          </aside>}
        </div>}

    {editor && <Dialog title={editor.duplicate ? '复制规则' : editor.definition ? (editor.definition.kind === 'wake' ? '编辑唤醒规则' : '编辑自动化') : createLabel}
      onClose={() => setEditor(null)}>
      <AutomationEditor kind={editor.definition?.kind || kind} definition={editor.definition} workId={editor.workId} duplicate={editor.duplicate} inputs={inputs}
        save={save} cancel={() => setEditor(null)} />
    </Dialog>}
    {previewRule && <CallbackPreview rule={previewRule} inputs={inputs} onClose={() => setPreviewRule(undefined)} />}
    {pauseRule && <PauseDialog rule={pauseRule} now={now} close={() => setPauseRule(undefined)} save={async (until, wholeProject) => {
      const result = await pocket.pauseAutomationUntil({ until, ...(wholeProject ? { workspaceId: inputs.workspaceId, projectId: pauseRule.projectId } : { id: pauseRule.id }) })
      setState(result.state)
      setNow(Date.now())
      return result.failures
    }} />}
    {scriptSetup && <ScriptSetup hosts={sshHosts} workspaceId={inputs.workspaceId} onClose={() => setScriptSetup(false)}
      onObserved={(data, id) => {
        setState(data)
        setMode('monitors')
        setScreen('definitions')
        setQuery('')
        setFilter('all')
        setTriggerFilter('')
        setSelectedId(id)
        setScriptSetup(false)
      }} />}
    {removing && <Dialog title="移除此规则？" onClose={() => setRemoving(undefined)}>
      <div className="form-stack"><p>{removing.observer ? '这条观察记录会从看板移除。原脚本继续按原方式运行。' : `「${removing.name}」将停止触发新的运行。`}</p><div className="form-actions">
        <button type="button" className="button secondary" onClick={() => setRemoving(undefined)}>取消</button>
        <button type="button" className="button danger" disabled={busy} onClick={() => void perform(async () => {
          setState(await pocket.removeAutomation(removing.id))
          setRemoving(undefined)
        })}>移除</button>
      </div></div>
    </Dialog>}
  </div>
}

function ScriptSetup({ hosts, workspaceId, onClose, onObserved }: {
  hosts: Workspace['hosts']; workspaceId: string; onClose: () => void
  onObserved: (data: AutomationState, id: string) => void
}) {
  const [hostId, setHostId] = useState(hosts[0]?.id || '')
  const [target, setTarget] = useState<'service' | 'process'>('service')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [failure, setFailure] = useState('')

  async function run(install: boolean) {
    setBusy(true)
    setStatus('')
    setFailure('')
    try {
      if (install) await pocket.installScriptAutomationCLI({ hostId })
      const data = await pocket.syncScriptAutomations({ workspaceId, hostId })
      if (data.scriptSyncErrors?.length) throw new Error(data.scriptSyncErrors[0].error)
      const count = data.automations.filter(rule => rule.workspaceId === workspaceId && rule.action.type === 'script' && rule.action.hostId === hostId).length
      setStatus((install ? '接入工具已安装。' : '') + `已同步 ${count} 条脚本规则。`)
    } catch (error) { setFailure(errorText(error)) }
    finally { setBusy(false) }
  }

  async function observe(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const value = (field: string) => String(form.get(field) || '').trim()
    const unit = value('unit')
    const scriptPath = value('scriptPath')
    const pid = target === 'process' ? Number(value('pid')) : undefined
    setBusy(true)
    setStatus('')
    setFailure('')
    try {
      const data = await pocket.observeAutomationService({ workspaceId, hostId, service: {
        name: value('name'), cwd: value('cwd'), sessionId: value('sessionId') || undefined,
        ...(target === 'service' ? { unit } : { pid, scriptPath }),
        reportPath: value('reportPath') || undefined,
        description: value('description') || undefined,
      } })
      const rule = data.automations.find(rule => rule.workspaceId === workspaceId && rule.action.type === 'script' &&
        rule.action.hostId === hostId && (target === 'service' ? rule.observer === 'systemd' && rule.action.entry === unit
          : rule.observer === 'process' && rule.pid === pid && rule.action.entry === scriptPath))
      if (!rule) throw new Error('服务已登记，当前工作区尚未同步。')
      onObserved(data, rule.id)
    } catch (error) { setFailure(errorText(error)) }
    finally { setBusy(false) }
  }

  return <Dialog title="接入 Python 自动化" onClose={onClose}>
    <div className="form-stack">
      <label>SSH 主机<select value={hostId} onChange={event => { setHostId(event.target.value); setStatus(''); setFailure('') }}>
        {hosts.map(host => <option key={host.id} value={host.id}>{host.name}</option>)}
      </select></label>
      <details className="automation-observe-service"><summary>登记正在运行的监视器或调度器</summary>
        <form className="form-stack" onSubmit={event => void observe(event)}>
          <label>运行方式<select value={target} onChange={event => setTarget(event.target.value === 'process' ? 'process' : 'service')}>
            <option value="service">systemd 用户服务</option><option value="process">Python 后台进程</option>
          </select></label>
          <label>显示名称<input name="name" required maxLength={200} placeholder="Blender 生产监控" /></label>
          {target === 'service' ? <label>服务名<input name="unit" required maxLength={248} placeholder="blender-monitor.service" /></label> : <>
            <label>进程 PID<input name="pid" required type="number" min={1} max={2147483647} /></label>
            <label>脚本绝对路径<input name="scriptPath" required placeholder="/path/to/monitor.py" /></label>
          </>}
          <label>用途（可选）<input name="description" maxLength={1000} /></label>
          <label>项目目录<input name="cwd" required placeholder="/path/to/project" /></label>
          <label>关联会话 ID（可选）<input name="sessionId" maxLength={128} /></label>
          <label>远端状态文件（可选）<input name="reportPath" placeholder="/path/to/status.json" /></label>
          <button type="submit" className="button primary" disabled={busy || !hostId}>登记到看板</button>
        </form>
      </details>
      <p>Agent 可以用下面的命令登记调度，或将已运行的服务作为只读观察登记到同一列表。</p>
      <code>python3 ~/.local/state/codex-pocket/automation.py register rule.json</code>
      <details><summary>规则文件示例</summary><pre>{JSON.stringify({
        id: 'training-watch', name: '训练巡检', cwd: '/path/to/project', entry: 'monitor.py', args: [],
        schedule: { type: 'interval', minutes: 3 }, sourceSessionId: 'SOURCE_SESSION_ID',
        wakeSessionId: 'WAKE_SESSION_ID', heartbeatSeconds: 60,
      }, null, 2)}</pre></details>
      {status && <p role="status">{status}</p>}
      {failure && <p role="alert" className="automation-error">{failure}</p>}
      <div className="form-actions">
        <button type="button" className="button secondary" disabled={busy || !hostId} onClick={() => void run(false)}>同步规则</button>
        <button type="button" className="button primary" disabled={busy || !hostId} onClick={() => void run(true)}>安装接入工具</button>
      </div>
    </div>
  </Dialog>
}

function AutomationHistoryEntry({ selection, summary, children }: {
  selection?: string; summary: ReactNode; children: () => ReactNode
}) {
  const detail = useRef<HTMLDetailsElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!selection || !detail.current) return
    detail.current.open = true
    detail.current.scrollIntoView({ block: 'nearest' })
    setOpen(true)
  }, [selection])
  return <details className="automation-run" ref={detail} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{summary}</summary>
    {open && children()}
  </details>
}

function RunHistory({ runs, selectedRun, hosts, onOpenThread, onOpenWorkflow, onOpenWork, onOpenDelivery, onOpenReport }: {
  runs: AutomationRun[]; selectedRun?: string; hosts: Workspace['hosts']; onOpenThread?: AutomationProps['onOpenThread'];
  onOpenWorkflow?: AutomationProps['onOpenWorkflow']; onOpenWork?: AutomationProps['onOpenWork']; onOpenDelivery: (id: string) => void;
  onOpenReport?: AutomationProps['onOpenReport'];
}) {
  if (!runs.length) return <div className="center-state"><History size={25} /><h2>尚无运行记录</h2></div>
  return <div className="automation-run-list">
    {runs.map((run) => {
      const openFailure = run.workflowId && (run.taskId || run.workflowRunId) && onOpenWorkflow ? () => onOpenWorkflow(run.workflowId!, run.taskId, run.workflowRunId)
        : run.workId && onOpenWork ? () => onOpenWork(run.workId!)
          : run.sessionId && run.hostId && onOpenThread ? () => onOpenThread(run.sessionId!, run.hostId!, run.directory || '')
            : undefined
      return <AutomationHistoryEntry key={run.id} selection={run.id === selectedRun ? selectedRun : undefined} summary={<>
        <ArrowDownRight size={14} /><strong>{run.name}{run.python && run.triggerDetail ? ' · ' + run.triggerDetail : ''}</strong><span>{date(run.startedAt || run.scheduledAt)}</span><Status status={run.status} />
      </>}>{() => <>
      <dl className="automation-details">
        <div><dt>触发方式</dt><dd>{run.trigger === 'schedule' ? '定时' : triggerNames[(run.trigger || run.source) as AutomationSchedule['type']] || run.trigger || run.source || '—'}</dd></div>
        {run.triggerDetail && <div><dt>触发来源</dt><dd>{run.triggerDetail}{run.triggerStatus && ' · ' + (outcomeNames[run.triggerStatus] || run.triggerStatus)}</dd></div>}
        <div><dt>调度位置</dt><dd>{run.runner === 'ssh' ? 'SSH 主机' : '桌面应用'}</dd></div>
        {run.hostId && <div><dt>执行环境</dt><dd>{hosts.find((host) => host.id === run.hostId)?.name || run.hostId}</dd></div>}
        {run.scheduledAt && <div><dt>触发时间</dt><dd>{date(run.scheduledAt)}</dd></div>}
        {run.startedAt && <div><dt>{run.trigger === 'external' ? '记录时间' : '开始时间'}</dt><dd>{date(run.startedAt)}</dd></div>}
        {run.finishedAt && <div><dt>结束时间</dt><dd>{date(run.finishedAt)}</dd></div>}
        {run.exitCode != null && <div><dt>退出码</dt><dd>{run.exitCode}</dd></div>}
        {run.resultSummary && <div><dt>运行输出</dt><dd className="automation-script-output">{run.resultSummary}</dd></div>}
        {run.error && <div><dt>错误</dt><dd className="automation-error">{openFailure
          ? <button className="button secondary compact automation-run-error-link" onClick={openFailure}>{run.error}<ArrowUpRight size={13} /></button>
          : run.error}</dd></div>}
      </dl>
      <div className="automation-actions">
        {run.reportPath && run.hostId && onOpenReport && <button className="button secondary compact"
          onClick={() => onOpenReport(run.reportPath!, run.hostId!, run.directory || '')}>查看关联报告<ArrowUpRight size={13} /></button>}
        {run.sessionId && run.hostId && onOpenThread && <button className="button secondary compact"
          onClick={() => onOpenThread(run.sessionId!, run.hostId!, run.directory || hosts.find((host) => host.id === run.hostId)?.cwd || '')}>打开会话<ArrowUpRight size={13} /></button>}
        {run.workflowId && run.workflowRunId && onOpenWorkflow && <button className="button secondary compact"
          onClick={() => onOpenWorkflow(run.workflowId!, run.taskId, run.workflowRunId)}>打开工作流运行<ArrowUpRight size={13} /></button>}
        {run.sourceWorkflowId && onOpenWorkflow && <button className="button secondary compact"
          onClick={() => onOpenWorkflow(run.sourceWorkflowId!, run.sourceTaskId, run.sourceRunId)}>查看触发来源<ArrowUpRight size={13} /></button>}
        {run.workId && onOpenWork && <button className="button secondary compact" onClick={() => onOpenWork(run.workId!)}>打开任务<ArrowUpRight size={13} /></button>}
        {run.sourceWorkId && run.sourceWorkId !== run.workId && onOpenWork && <button className="button secondary compact" onClick={() => onOpenWork(run.sourceWorkId!)}>查看来源任务<ArrowUpRight size={13} /></button>}
        {run.deliveryId && <button className="button secondary compact" onClick={() => onOpenDelivery(run.deliveryId!)}>查看投递<ArrowUpRight size={13} /></button>}
      </div>
    </>}</AutomationHistoryEntry>})}
  </div>
}

function DeliveryHistory({ deliveries, rules, runs, selectedId, onOpenRun, onReplay, busy }: {
  deliveries: AutomationDelivery[]; rules: AutomationDefinition[]; runs: AutomationRun[]; selectedId?: string; busy: boolean;
  onOpenRun: (id: string) => void; onReplay: (id: string) => void;
}) {
  if (!deliveries.length) return <div className="center-state"><Webhook size={24} /><h2>尚无投递记录</h2></div>
  const groups = new Map<string, AutomationDelivery[]>()
  for (const delivery of deliveries) {
    const id = delivery.originalDeliveryId || delivery.id
    const group = groups.get(id) || []
    group.push(delivery)
    groups.set(id, group)
  }
  return <div className="automation-run-list">
    {[...groups].map(([groupId, entries]) => {
      const original = entries.find(({ id }) => id === groupId)
      const item = original ?? entries[0]
      const duplicates = entries.filter(({ status }) => status === 'duplicate')
      const rule = rules.find(({ id }) => id === item.automationId)
      const run = runs.find(({ id }) => id === item.runId)
      return <AutomationHistoryEntry key={groupId} selection={entries.some(({ id }) => id === selectedId) ? selectedId : undefined} summary={<>
        <ArrowDownRight size={14} /><strong>{rule?.name || '已移除的规则'}</strong><span>{date(item.receivedAt)}</span>
        <span className="automation-delivery-status">{receiptStatus[item.status]}{duplicates.length ? ' · ' + duplicates.length + ' 次去重' : ''}</span>
      </>}>{() => <>
        <dl className="automation-details">
          {item.event && <div><dt>事件</dt><dd>{item.event}</dd></div>}
          {item.action && <div><dt>操作</dt><dd>{item.action}</dd></div>}
          {item.idempotencyKey && <div><dt>幂等键</dt><dd>{item.idempotencyKey}</dd></div>}
          {item.reason && <div><dt>处理说明</dt><dd>{item.reason}</dd></div>}
          {run && <div><dt>执行结果</dt><dd>{run.status === 'queued' ? '等待执行' : runStatus[run.status]}{run.error && ' · ' + run.error}
            {['failed', 'interrupted'].includes(run.status) && item.status === 'accepted' && ' · 可手动重放'}</dd></div>}
          {item.runId && !run && <div><dt>执行结果</dt><dd>运行记录已过期</dd></div>}
          {!original && <div><dt>首份投递</dt><dd>已超出当前记录范围</dd></div>}
          {item.replayOf && <div><dt>重放来源</dt><dd>{item.replayOf}</dd></div>}
        </dl>
        {!!duplicates.length && <details className="automation-duplicate-deliveries"><summary>查看重复上报</summary>
          <ul>{duplicates.map(duplicate => <li key={duplicate.id}>{date(duplicate.receivedAt)} · {duplicate.reason || '命中幂等键'}</li>)}</ul>
        </details>}
        {item.payload !== undefined && <pre className="automation-delivery-payload">{JSON.stringify(item.payload, null, 2)}</pre>}
        <div className="automation-actions">
          {run && <button type="button" className="button secondary compact" onClick={() => onOpenRun(run.id)}>查看运行<ArrowUpRight size={13} /></button>}
          {item.status === 'accepted' && rule?.enabled && <button type="button" disabled={busy} className="button secondary compact" onClick={() => onReplay(item.id)}>重放投递</button>}
        </div>
      </>}</AutomationHistoryEntry>
    })}
  </div>
}

const isRepeatable = (type: AutomationSchedule['type']) => type.endsWith('-completion') || type === 'work-field'

interface FormValues {
  name: string
  enabled: boolean
  execution: 'run' | 'task'
  runner: 'desktop' | 'ssh'
  projectId: string
  agentId: string
  cron: string
  publicWebhook: boolean
  trigger: AutomationSchedule['type']
  time: string
  timezone: string
  minute: string
  interval: string
  weekdays: number[]
  once: string
  triggerFlow: string
  triggerTask: string
  triggerWork: string
  outcome: string
  repeatEvents: boolean
  workField: keyof typeof fields
  fieldValue: string
  offsetMinutes: string
  webhookEvent: string
  webhookAction: string
  webhookJsonPath: string
  webhookEquals: string
  target: AutomationAction['type']
  flowId: string
  taskId: string
  workId: string
  hostId: string
  sessionMode: 'new' | 'existing'
  sessionId: string
  directory: string
  prompt: string
  script: string
  scriptArgs: string
  python: string
  wakeSessionId: string
}

function initialValues(kind: AutomationKind, inputs: Inputs, rule?: AutomationDefinition, workId?: string): FormValues {
  const trigger = rule?.schedule
  const action = rule?.action
  return {
    name: rule?.name || '',
    enabled: rule?.enabled ?? true,
    projectId: rule?.projectId || '',
    agentId: rule?.squadId ? 'squad:' + rule.squadId : rule?.agentId || '',
    cron: trigger?.type === 'cron' ? trigger.expression : '0 9 * * 1-5',
    publicWebhook: rule?.publicWebhook || false,
    execution: rule?.execution || 'run',
    runner: rule?.runner || 'desktop',
    trigger: trigger?.type || (kind === 'wake' ? 'once' : 'manual'),
    time: trigger && 'time' in trigger ? trigger.time : '09:00',
    timezone: trigger && 'timezone' in trigger ? trigger.timezone || timeZone : timeZone,
    minute: trigger?.type === 'hourly' ? String(trigger.minute) : '0',
    interval: trigger?.type === 'interval' ? String(trigger.minutes) : '3',
    weekdays: trigger?.type === 'weekly' ? trigger.days : [1],
    once: localDateInput(trigger?.type === 'once' ? trigger.at : Date.now() + 3_600_000),
    triggerFlow: trigger && 'workflowId' in trigger ? trigger.workflowId : '',
    triggerTask: trigger?.type === 'task-completion' ? trigger.taskId : '',
    triggerWork: trigger && 'workId' in trigger ? trigger.workId : '',
    outcome: trigger && 'status' in trigger ? trigger.status || '' : '',
    repeatEvents: rule?.repeatEvents ?? kind !== 'wake',
    workField: trigger?.type === 'work-field' ? trigger.field : 'status',
    fieldValue: trigger?.type === 'work-field' ? trigger.value : 'done',
    offsetMinutes: trigger?.type === 'work-due' ? String(trigger.offsetMinutes || 0) : '0',
    webhookEvent: rule?.webhookFilter?.event || '',
    webhookAction: rule?.webhookFilter?.action || '',
    webhookJsonPath: rule?.webhookFilter?.jsonPath || '',
    webhookEquals: rule?.webhookFilter?.equals || '',
    target: action?.type || (workId ? 'work' : kind === 'wake' ? 'codex' : 'workflow'),
    flowId: action?.type === 'workflow' ? action.workflowId : '',
    taskId: action?.type === 'workflow' ? action.taskId || '' : '',
    workId: action?.type === 'work' ? action.workId : workId || '',
    hostId: action?.type === 'codex' || action?.type === 'script' ? action.hostId : inputs.workspace.hosts[0]?.id || 'local',
    sessionMode: kind === 'wake' || (rule?.execution !== 'task' && action?.type === 'codex' && action.sessionId) ? 'existing' : 'new',
    sessionId: action?.type === 'codex' ? action.sessionId || '' : '',
    directory: action?.type === 'codex' || action?.type === 'script' ? action.cwd || '' : '',
    prompt: action && 'prompt' in action ? action.prompt || '' : '',
    script: action?.type === 'script' ? action.entry : '',
    scriptArgs: action?.type === 'script' ? action.args.join('\n') : '',
    python: action?.type === 'script' ? action.python || '' : '',
    wakeSessionId: action?.type === 'script' ? action.wakeSessionId || '' : '',
  }
}

function serializeSchedule(values: FormValues): AutomationSchedule {
  const type = values.trigger
  const status = values.outcome || undefined
  const timezone = values.timezone.trim()
  switch (type) {
    case 'manual':
    case 'webhook': return { type }
    case 'interval': return { type, minutes: Number(values.interval) }
    case 'cron': return { type, expression: values.cron.trim(), timezone }
    case 'once': return { type, at: new Date(values.once).getTime() }
    case 'hourly': return { type, minute: Number(values.minute), timezone }
    case 'daily': return { type, time: values.time, timezone }
    case 'weekly': return { type, time: values.time, timezone, days: [...values.weekdays].sort() }
    case 'workflow-completion': return { type, workflowId: values.triggerFlow, status }
    case 'task-completion': return { type, workflowId: values.triggerFlow, taskId: values.triggerTask, status }
    case 'work-item-completion': return { type, workId: values.triggerWork, status }
    case 'work-field': return { type, workId: values.triggerWork, field: values.workField, value: values.fieldValue }
    case 'subtasks-completion': return { type, workId: values.triggerWork }
    case 'work-due': return { type, workId: values.triggerWork, offsetMinutes: Number(values.offsetMinutes) }
  }
}

function serializeAction(values: FormValues): AutomationAction {
  const type = values.target
  if (type === 'workflow') return { type, workflowId: values.flowId, taskId: values.taskId || undefined }
  if (type === 'work') return { type, workId: values.workId, prompt: values.prompt.trim() || undefined }
  if (type === 'script') return { type, hostId: values.hostId, cwd: values.directory.trim(), entry: values.script.trim(),
    args: values.scriptArgs ? values.scriptArgs.split(/\r?\n/) : [],
    python: values.python.trim() || undefined, wakeSessionId: values.wakeSessionId.trim() || undefined }
  return {
    type,
    hostId: values.hostId,
    sessionId: values.sessionMode === 'existing' ? values.sessionId.trim() || undefined : undefined,
    cwd: values.directory.trim() || undefined,
    prompt: values.prompt.trim(),
  }
}

function eventOutcomes(trigger: AutomationSchedule['type']) {
  if (trigger === 'workflow-completion') return ['succeeded', 'failed', 'canceled', 'interrupted']
  if (trigger === 'task-completion') return ['completed', 'failed', 'cancelled', 'blocked']
  return ['done', 'failed', 'canceled']
}

export function AutomationEditor({
  kind, inputs, definition, workId, duplicate = false, save, cancel,
}: {
  kind: AutomationKind
  inputs: Inputs
  definition?: AutomationDefinition
  workId?: string
  duplicate?: boolean
  save: (draft: AutomationDraft) => Promise<void>
  cancel: () => void
}) {
  const [values, setValues] = useState(() => {
    const initial = initialValues(kind, inputs, definition, workId)
    return duplicate ? { ...initial, name: initial.name.slice(0, 117) + ' 副本', enabled: false } : initial
  })
  const [otherTriggers, setOtherTriggers] = useState(() => definition?.triggers?.slice(1) || [])
  const [primaryEnabled, setPrimaryEnabled] = useState(definition?.triggers?.[0]?.enabled ?? true)
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof pocket.previewAutomationSchedule>>>()
  const [previewError, setPreviewError] = useState('')
  const draftId = useRef<string | undefined>(duplicate ? undefined : definition?.id)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [sessions, setSessions] = useState<CodexThread[]>([])
  const [sessionState, setSessionState] = useState<'loading' | 'failed' | null>(null)
  const sessionOptions = useId()
  const host = inputs.workspace.hosts.find((item) => item.id === values.hostId)
  const workflows = inputs.workspace.workflows
  const workItems = inputs.work.items.filter((item) => item.workspaceId === inputs.workspaceId)
  const projects = inputs.team.projects.filter((project) => project.workspaceId === inputs.workspaceId)
  const agents = inputs.team.agents.filter((agent) => !agent.archivedAt && agent.workspaceId === inputs.workspaceId)
  const triggerTasks = workflows.find((flow) => flow.id === values.triggerFlow)?.tasks ?? []
  const targetTasks = workflows.find((flow) => flow.id === values.flowId)?.tasks ?? []
  const hasOutcome = ['workflow-completion', 'task-completion', 'work-item-completion'].includes(values.trigger)
  const workTrigger = ['work-item-completion', 'subtasks-completion', 'work-field', 'work-due'].includes(values.trigger)
  const selectedWorkflow = workflows.find((flow) => flow.id === values.flowId)
  const scripting = values.target === 'script'
  const scriptSchedules = ['manual', 'interval', 'hourly', 'daily', 'weekly', 'once']
  const sshHosts = inputs.workspace.hosts.filter(host => host.alias)
  const scheduleTypes = (Object.keys(triggerNames) as AutomationSchedule['type'][]).filter(type =>
    scripting ? scriptSchedules.includes(type) : type !== 'interval')
  const recurring = values.trigger === 'hourly' || values.trigger === 'daily' || values.trigger === 'weekly'
  const groupedTriggers = !primaryEnabled || otherTriggers.length > 0
  const canUseSshRunner = scripting ? Boolean(host?.alias && scriptSchedules.includes(values.trigger)) :
    Boolean(!groupedTriggers && (recurring || values.trigger === 'once') && values.execution === 'run' && (
    (values.target === 'codex' && host?.alias && !values.agentId && !values.projectId) ||
    (values.target === 'workflow' && selectedWorkflow && inputs.workspace.hosts.some((entry) => entry.id === selectedWorkflow.hostId && entry.alias))
  ))
  const installedInSsh = !duplicate && definition?.runner === 'ssh'
  const previewInput = timedTriggers.has(values.trigger) ? JSON.stringify(serializeSchedule(values)) : ''
  const previewHost = values.target === 'workflow'
    ? inputs.workspace.hosts.find(item => item.id === selectedWorkflow?.hostId)
    : host
  const serverHostId = previewHost?.alias ? previewHost.id : undefined
  const schedulingServer = (scripting || values.runner === 'ssh') && Boolean(serverHostId)

  useEffect(() => {
    setPreview(undefined)
    setPreviewError('')
    if (!previewInput) return
    let current = true
    const timer = window.setTimeout(() => {
      void pocket.previewAutomationSchedule({ schedule: JSON.parse(previewInput) as AutomationSchedule, hostId: serverHostId })
        .then(result => { if (current) setPreview(result) }, error => { if (current) setPreviewError(errorText(error)) })
    }, 350)
    return () => { current = false; window.clearTimeout(timer) }
  }, [previewInput, serverHostId])

  useEffect(() => {
    if (values.target !== 'codex' || values.sessionMode !== 'existing' || !host) return
    let current = true
    setSessions([])
    setSessionState('loading')
    void pocket.listThreads({ host: host.alias || undefined, limit: 60 }).then((result) => {
      if (!current) return
      setSessions(result.threads)
      setSessionState(null)
    }, () => { if (current) setSessionState('failed') })
    return () => { current = false }
  }, [host?.id, host?.alias, values.target, values.sessionMode])

  function change<K extends keyof FormValues>(key: K, value: FormValues[K]) {
    setValues((current) => ({ ...current, [key]: value }))
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFailure('')
    const schedule = serializeSchedule(values)
    if (schedule.type === 'weekly' && !schedule.days.length) { setFailure('请选择至少一个运行日。'); return }
    if (schedule.type === 'once' && !Number.isFinite(schedule.at)) { setFailure('请选择有效日期。'); return }
    const selectedSession = sessions.find((session) => session.id === values.sessionId)
    const action = serializeAction({ ...values, directory: values.directory || selectedSession?.cwd || '' })
    if (kind === 'wake' && action.type === 'codex' && !action.sessionId) { setFailure('请选择要唤醒的 Codex 会话。'); return }
    if (values.runner === 'ssh' && !canUseSshRunner) { setFailure('请核对 SSH 主机、触发方式和执行目标。'); return }
    setBusy(true)
    try {
      draftId.current ??= crypto.randomUUID()
      await save({
        id: draftId.current, name: values.name.trim(), kind, enabled: duplicate ? false : values.enabled, workspaceId: inputs.workspaceId,
        execution: kind === 'wake' ? 'run' : values.execution, projectId: values.projectId || undefined,
        agentId: action.type === 'codex' && !values.agentId.startsWith('squad:') ? values.agentId || undefined : undefined,
        squadId: action.type === 'codex' && values.agentId.startsWith('squad:') ? values.agentId.slice(6) : undefined,
        triggers: groupedTriggers ? [{ schedule, enabled: primaryEnabled }, ...otherTriggers] : undefined,
        publicWebhook: values.publicWebhook,
        schedule, action, runner: values.runner, repeatEvents: isRepeatable(values.trigger) || otherTriggers.some(t => isRepeatable(t.schedule.type)) ? values.repeatEvents : undefined,
        webhookFilter: values.trigger === 'webhook' || otherTriggers.some(t => t.schedule.type === 'webhook') ? {
          event: values.webhookEvent, action: values.webhookAction, jsonPath: values.webhookJsonPath, equals: values.webhookEquals,
        } : undefined,
      })
    } catch (error) {
      setFailure(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  function preset(trigger: AutomationSchedule['type']) {
    setValues((current) => ({ ...current, trigger, outcome: '' }))
  }

  function changeExecution(execution: FormValues['execution']) {
    setValues((current) => execution === 'task'
      ? { ...current, execution, target: 'codex', sessionMode: 'new', runner: 'desktop', trigger: current.trigger === 'interval' ? 'manual' : current.trigger }
      : { ...current, execution })
  }

  function changeTarget(target: FormValues['target']) {
    if (target === 'script') {
      const ssh = host?.alias ? host : sshHosts[0]
      setPrimaryEnabled(true)
      setOtherTriggers([])
      setValues(current => ({ ...current, target, runner: 'ssh', execution: 'run',
        hostId: ssh?.id || '', directory: ssh?.id === host?.id ? current.directory : ssh?.cwd || '',
        agentId: '', projectId: '', trigger: scriptSchedules.includes(current.trigger) ? current.trigger : 'interval' }))
    } else {
      setValues(current => ({ ...current, target, ...(current.target === 'script' && {
        runner: 'desktop', trigger: current.trigger === 'interval' ? 'manual' : current.trigger,
      }) }))
    }
  }

  function changeProject(projectId: string) {
    const project = projects.find((item) => item.id === projectId)
    setValues((current) => ({
      ...current, projectId,
      hostId: project?.hostId || current.hostId,
      directory: project?.directory || current.directory,
    }))
  }

  function changeAgent(agentId: string) {
    const squad = inputs.team.squads.find(item => 'squad:' + item.id === agentId)
    const agent = agents.find((item) => item.id === (squad?.leadId || agentId))
    setValues((current) => ({
      ...current, agentId, hostId: agent?.hostId || current.hostId,
      directory: agent?.directory || current.directory,
      sessionId: agent && agent.hostId !== current.hostId ? '' : current.sessionId,
    }))
  }

  return <form className="form-stack automation-editor" onSubmit={submit}>
    {!definition && !workId && <div className="automation-templates">
      <span>模板</span>
      {kind === 'automation' && <button type="button" className="button secondary compact" onClick={() => preset('daily')}>每日执行</button>}
      <button type="button" className="button secondary compact" onClick={() => preset('once')}>指定时间</button>
      <button type="button" className="button secondary compact" onClick={() => preset('work-item-completion')}>任务完成后</button>
    </div>}
    <label>名称<input autoFocus value={values.name} onChange={(event) => change('name', event.target.value)}
      maxLength={120} required placeholder={kind === 'wake' ? '如 明早继续整理报告' : '如 每日检查项目进度'} /></label>

    <fieldset className="automation-fieldset">
      <legend>触发</legend>
      <label>触发方式<select value={values.trigger} onChange={(event) => preset(event.target.value as AutomationSchedule['type'])}>
        {scheduleTypes.map((type) => <option key={type} value={type}>{triggerNames[type]}</option>)}
      </select></label>
      {values.trigger === 'interval' && <label>间隔分钟<input type="number" min={1} max={1440} required value={values.interval}
        onChange={event => change('interval', event.target.value)} /></label>}
      {values.trigger === 'cron' && <div className="automation-form-row"><label>Cron 表达式<input aria-label="Cron 表达式" required value={values.cron} onChange={e => change('cron', e.target.value)} placeholder="0 9 * * 1-5" /></label>
        <label>时区<input required value={values.timezone} onChange={e => change('timezone', e.target.value)} /></label></div>}
      {values.trigger === 'once' && <label>时间<input type="datetime-local" value={values.once} required onChange={(event) => change('once', event.target.value)} />
        <small>{timeZone}</small></label>}
      {recurring && <div className="automation-form-row">
        {values.trigger === 'hourly' ? <label>分钟<input type="number" min={0} max={59} required value={values.minute}
          onChange={(event) => change('minute', event.target.value)} /></label>
          : <label>时间<input type="time" required value={values.time} onChange={(event) => change('time', event.target.value)} /></label>}
        <label>时区<input required value={values.timezone} onChange={(event) => change('timezone', event.target.value)} placeholder="Asia/Shanghai" /></label>
      </div>}
      {values.trigger === 'weekly' && <div className="automation-weekdays" role="group" aria-label="每周运行日">
        {days.map((day, index) => <button type="button" key={day} aria-label={'周' + day} aria-pressed={values.weekdays.includes(index)}
          onClick={() => change('weekdays', values.weekdays.includes(index) ? values.weekdays.filter((item) => item !== index) : [...values.weekdays, index])}>{day}</button>)}
      </div>}
      {previewInput && <div aria-live="polite" className="automation-schedule-preview">
        <strong>接下来三次触发</strong>
        {previewError ? <small>{previewError}</small> : preview ? preview.times.length ? <table>
          <thead><tr><th>本地时间</th><th>{serverHostId ? '服务器时间' : '调度主机时间'}{preview.serverTimeZone && ' · ' + preview.serverTimeZone}</th></tr></thead>
          <tbody>{preview.times.map(at => <tr key={at}>
            <td>{new Date(at).toLocaleString('zh-CN', { timeZone })}</td>
            <td>{preview.serverTimeZone ? new Date(at).toLocaleString('zh-CN', { timeZone: preview.serverTimeZone }) : '时区不可用 · ' + new Date(at).toISOString()}</td>
          </tr>)}</tbody>
        </table> : <small>没有未来触发时间</small> : <small>正在计算…</small>}
        {schedulingServer && values.trigger === 'interval' && <small>远端间隔从上次运行结束起算。预览按当前时间估算。</small>}
      </div>}
      {(values.trigger === 'workflow-completion' || values.trigger === 'task-completion') && <label>来源工作流<select
        required value={values.triggerFlow} onChange={(event) => setValues((current) => ({ ...current, triggerFlow: event.target.value, triggerTask: '' }))}>
        <option value="">选择工作流</option>
        {workflows.map((flow) => <option key={flow.id} value={flow.id}>{flow.name}</option>)}
      </select></label>}
      {values.trigger === 'task-completion' && <label>来源任务<select required value={values.triggerTask} onChange={(event) => change('triggerTask', event.target.value)}>
        <option value="">选择任务</option>
        {triggerTasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
      </select></label>}
      {workTrigger && <label>{values.trigger === 'subtasks-completion' ? '父任务' : '来源任务'}<select required value={values.triggerWork} onChange={(event) => change('triggerWork', event.target.value)}>
        <option value="">选择工作台任务</option>
        {workItems.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select></label>}
      {hasOutcome && <label>来源结果<select value={values.outcome} onChange={(event) => change('outcome', event.target.value)}>
        <option value="">成功</option>
        {eventOutcomes(values.trigger).slice(1).map((value) => <option key={value} value={value}>{outcomeNames[value]}</option>)}
      </select></label>}
      {values.trigger === 'work-field' && <div className="automation-form-row">
        <label>跟踪字段<select value={values.workField} onChange={(event) => {
          const workField = event.target.value as FormValues['workField']
          setValues((current) => ({ ...current, workField, fieldValue: workField === 'status' ? 'done' : workField === 'priority' ? 'high' : 'none' }))
        }}>{Object.entries(fields).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
        <label>变为<select value={values.fieldValue} onChange={(event) => change('fieldValue', event.target.value)}>
          {values.workField === 'assignee' ? <>
            <option value="none">未分配</option>
            {[...agents, ...inputs.team.members.filter(({ workspaceId }) => workspaceId === inputs.workspaceId),
              ...inputs.team.squads.filter(({ workspaceId }) => workspaceId === inputs.workspaceId)].map(({ id, name }) =>
              <option key={id} value={id}>{name}</option>)}
          </> : Object.entries(values.workField === 'status' ? fieldStatuses : fieldPriorities).map(([id, label]) =>
            <option key={id} value={id}>{label}</option>)}
        </select></label>
      </div>}
      {values.trigger === 'subtasks-completion' && <p>所有层级的子任务均完成或取消后触发。</p>}
      {values.trigger === 'work-due' && <label>截止前分钟数<input type="number" min={0} max={525600} required value={values.offsetMinutes}
        onChange={(event) => change('offsetMinutes', event.target.value)} /></label>}
      {(isRepeatable(values.trigger) || otherTriggers.some(t => isRepeatable(t.schedule.type))) && <label className="automation-check"><input type="checkbox" checked={values.repeatEvents}
        onChange={(event) => change('repeatEvents', event.target.checked)} />每次满足条件时触发</label>}
      {(values.trigger === 'webhook' || otherTriggers.some(t => t.schedule.type === 'webhook')) && <>
        <label className="automation-check"><input type="checkbox" checked={values.publicWebhook} onChange={e => change('publicWebhook', e.target.checked)} />允许外部系统以 HMAC-SHA256 签名投递</label>
        <p>保存后可复制本机 Webhook 地址。发送方可用 Idempotency-Key 防止重试重复执行。</p>
        <div className="automation-form-row">
          <label>事件（可选）<input maxLength={200} value={values.webhookEvent} onChange={(event) => change('webhookEvent', event.target.value)} /></label>
          <label>操作（可选）<input maxLength={200} value={values.webhookAction} onChange={(event) => change('webhookAction', event.target.value)} /></label>
        </div>
        <div className="automation-form-row">
          <label>JSON 字段（可选）<input maxLength={200} placeholder="build.status" value={values.webhookJsonPath}
            onChange={(event) => change('webhookJsonPath', event.target.value)} /></label>
          <label>等于<input maxLength={200} placeholder="success" value={values.webhookEquals} onChange={(event) => change('webhookEquals', event.target.value)} /></label>
        </div>
      </>}
      {values.runner !== 'ssh' && <div>
        {groupedTriggers && <label className="automation-check"><input type="checkbox" checked={primaryEnabled} onChange={e => setPrimaryEnabled(e.target.checked)} />启用上方触发条件</label>}
        {otherTriggers.map((entry,i) => <div className="automation-form-row" key={i}><label className="automation-check"><input type="checkbox" checked={entry.enabled} onChange={e => setOtherTriggers(list => list.map((t,n) => n === i ? {...t,enabled:e.target.checked}:t))} />{scheduleText(entry.schedule, inputs)}</label>
        <button type="button" className="button secondary compact" onClick={() => setOtherTriggers(list => list.filter((_,n) => n !== i))}>移除</button></div>)}
        {values.trigger !== 'manual' && <button type="button" className="button secondary compact" onClick={() => { const current = serializeSchedule(values); if (otherTriggers.some(t => JSON.stringify(t.schedule) === JSON.stringify(current))) return; setOtherTriggers(list => [...list,{schedule:current,enabled:primaryEnabled}]); setPrimaryEnabled(true); preset('manual') }}>保留此条件并添加触发器</button>}
      </div>}
    </fieldset>

    <fieldset className="automation-fieldset">
      <legend>执行</legend>
      {kind === 'automation' && <label>方式<select value={values.execution} disabled={installedInSsh} onChange={(event) => changeExecution(event.target.value as FormValues['execution'])}>
        <option value="run">直接运行</option><option value="task">创建工作台任务后执行</option>
      </select></label>}
      {kind === 'automation' && values.target === 'codex' && <div className={values.execution === 'task' ? 'automation-form-row' : undefined}>
        {values.execution === 'task' && <label>关联项目<select value={values.projectId} onChange={(event) => changeProject(event.target.value)}>
          <option value="">无项目</option>
          {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>}
        <label>分配给<select value={values.agentId} onChange={(event) => changeAgent(event.target.value)}>
          <option value="">未分配</option>
          {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            {inputs.team.squads.filter(squad => squad.workspaceId === inputs.workspaceId).map(squad => <option key={squad.id} value={'squad:' + squad.id}>小队 · {squad.name}</option>)}
        </select></label>
      </div>}
      {values.execution !== 'task' && <label>执行目标<select value={values.target} disabled={installedInSsh} onChange={(event) => changeTarget(event.target.value as AutomationAction['type'])}>
        <option value="workflow">工作流或其中的任务</option>
        <option value="codex">Codex 会话</option>
        {kind === 'automation' && !!sshHosts.length && <option value="script">Python 脚本</option>}
        {kind === 'wake' && <option value="work">工作台任务</option>}
      </select></label>}
      {scripting && <>
        <label>SSH 主机<select required value={values.hostId} disabled={installedInSsh} onChange={event => {
          const next = sshHosts.find(item => item.id === event.target.value)
          setValues(current => ({ ...current, hostId: next?.id || '', directory: next?.cwd || '' }))
        }}>{sshHosts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label>远端工作目录<input required value={values.directory} onChange={event => change('directory', event.target.value)} placeholder="/path/to/project" /></label>
        <label>Python 入口<input required value={values.script} onChange={event => change('script', event.target.value)} placeholder="monitor.py 或 -m agent.manage" /></label>
        <label>参数（每行一个）<textarea rows={3} value={values.scriptArgs} onChange={event => change('scriptArgs', event.target.value)} /></label>
        <label>Python 解释器（可选）<input value={values.python} onChange={event => change('python', event.target.value)} placeholder="默认使用主机 Python 3" /></label>
        <label>唤醒会话 ID（可选）<input value={values.wakeSessionId} onChange={event => change('wakeSessionId', event.target.value)} />
          <small>作为 CODEX_THREAD_ID 传给脚本。</small></label>
      </>}
      {values.target === 'workflow' && <div className="automation-form-row">
        <label>工作流<select required value={values.flowId}
          onChange={(event) => setValues((current) => ({ ...current, flowId: event.target.value, taskId: '' }))}>
          <option value="">选择工作流</option>
          {workflows.map((flow) => <option key={flow.id} value={flow.id}>{flow.name}</option>)}
        </select></label>
        <label>任务<select value={values.taskId} onChange={(event) => change('taskId', event.target.value)}>
          <option value="">完整工作流</option>
          {targetTasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
        </select></label>
      </div>}
      {values.target === 'work' && <label>唤醒任务<select required value={values.workId} onChange={(event) => change('workId', event.target.value)}>
        <option value="">选择工作台任务</option>
        {workItems.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select></label>}
      {values.target === 'codex' && <>
        <div className="automation-form-row">
          <label>执行环境<select required value={values.hostId} disabled={installedInSsh}
            onChange={(event) => setValues((current) => ({ ...current, hostId: event.target.value, sessionId: '', directory: '' }))}>
            {inputs.workspace.hosts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
          {kind === 'automation' && values.execution !== 'task' && <label>会话<select value={values.sessionMode} onChange={(event) => change('sessionMode', event.target.value as FormValues['sessionMode'])}>
            <option value="new">新会话</option><option value="existing">已有会话</option>
          </select></label>}
        </div>
        {values.sessionMode === 'existing' && <label>会话 ID<input list={sessionOptions} value={values.sessionId} required
          placeholder="选择会话或粘贴 ID" onChange={(event) => change('sessionId', event.target.value)} />
          <datalist id={sessionOptions}>{sessions.map((session) => <option key={session.id} value={session.id} label={session.title} />)}</datalist>
          {sessionState && <small>{sessionState === 'loading' ? '正在读取会话…' : '会话列表不可用，可手动填写 ID。'}</small>}
        </label>}
        {(values.sessionMode === 'new' || values.runner === 'ssh') && <label>工作目录<input value={values.directory} onChange={(event) => change('directory', event.target.value)}
          placeholder={sessions.find((session) => session.id === values.sessionId)?.cwd || host?.cwd || '使用执行环境默认目录'} /></label>}
      </>}
      {(values.target === 'codex' || values.target === 'work') && <label>{values.target === 'work' ? '补充指令（可选）' : 'Codex 指令'}
        <textarea rows={3} maxLength={16000} required={values.target === 'codex'} value={values.prompt}
          onChange={(event) => change('prompt', event.target.value)} placeholder="希望 Codex 继续处理什么？" />
      </label>}
    </fieldset>

    {scripting ? <p>SSH 主机常驻执行。Pocket 关闭后，主机继续运行脚本并保存结果。</p> :
      (canUseSshRunner || values.runner === 'ssh') && <label>调度位置<select value={values.runner} disabled={installedInSsh}
      onChange={(event) => change('runner', event.target.value === 'ssh' ? 'ssh' : 'desktop')}>
      <option value="desktop">桌面应用</option>
      <option value="ssh" disabled={!canUseSshRunner}>SSH 主机常驻</option>
    </select>{values.runner === 'ssh' && <small>使用已登录的远端 Codex CLI。主机需要 Linux、Python 3 和启用 linger 的 systemd 用户服务。
      {values.target === 'workflow' && ' 所选节点须在同一主机执行且无需人工验收。'}
    </small>}</label>}

    <label className="automation-check"><input type="checkbox" checked={values.enabled} disabled={duplicate} onChange={(event) => change('enabled', event.target.checked)} />{duplicate ? '保存后可启用副本' : '启用规则'}</label>
    {failure && <p className="automation-error" role="alert">{failure}</p>}
    <div className="form-actions"><button type="button" className="button secondary" onClick={cancel}>取消</button>
      <button type="submit" className="button primary" disabled={busy}>{busy ? '保存中…' : '保存规则'}</button></div>
  </form>
}
