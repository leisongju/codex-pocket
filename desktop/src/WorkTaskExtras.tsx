import { useEffect, useState } from 'react'
import { ArrowUpRight, Copy, History, Terminal } from 'lucide-react'
import { pocket, type WorkItem, type WorkStatus } from './desktop'
import { errorText } from './components'
import { workDate } from './workDates'

interface TaskOpen {
  onOpenThread: (id: string, hostId: string, directory: string) => void
}

const eventLabels: Record<string, string> = {
  created: '创建任务', status: '状态变更', assignment: '执行者变更', edit: '编辑任务',
  handoff: '执行者交接', attempt: 'Codex 执行', note: '补充说明', stage: '进入项目阶段',
}
const attemptLabels: Record<string, string> = { running: '执行中', succeeded: '执行成功', failed: '执行失败', canceled: '执行已取消', interrupted: '执行中断' }

export function WorkTimeline({ item, statuses, onOpenThread }: TaskOpen & { item: WorkItem; statuses: Record<WorkStatus, string> }) {
  const timeline = (item.events || []).map((event) => ({
    id: event.id, at: event.at, label: eventLabels[event.kind] || '任务更新',
    detail: event.text || [event.fromStatus && statuses[event.fromStatus], event.toStatus && statuses[event.toStatus]].filter(Boolean).join(' → '),
    thread: undefined as { id: string; host: string; directory: string } | undefined,
  }))
  if (!item.events?.some(({ kind }) => kind === 'created')) {
    timeline.push({ id: 'legacy-created', at: item.createdAt, label: '创建任务', detail: '', thread: undefined })
  }
  if (!item.events?.length && item.completedAt) {
    timeline.push({ id: 'legacy-done', at: item.completedAt, label: '任务完成', detail: '', thread: undefined })
  }
  for (const attempt of item.attempts || []) {
    timeline.push({ id: 'attempt:' + attempt.id, at: attempt.finishedAt || attempt.startedAt,
      label: attemptLabels[attempt.status] || '执行记录', detail: attempt.error || '',
      thread: attempt.sessionId ? { id: attempt.sessionId, host: attempt.hostId || item.sessionHostId || item.hostId || 'local', directory: attempt.directory || item.directory || '' } : undefined,
    })
  }
  for (const handoff of item.handoffs || []) {
    if (item.events?.some((event) => event.kind === 'handoff' && Math.abs(event.at - handoff.at) < 1000)) continue
    timeline.push({ id: 'handoff:' + handoff.at + ':' + handoff.agentId, at: handoff.at, label: '交接给' + (handoff.agentName || '智能体'), detail: handoff.note || '', thread: undefined })
  }
  return <section className="work-detail-section">
    <h3><History size={15} /> 活动时间线</h3>
    <ol className="work-timeline">{timeline.sort((a, b) => b.at - a.at).map(({ id, at, label, detail, thread }) => <li key={id}>
      <span className="work-timeline-dot" aria-hidden="true" />
      <div className="work-timeline-content">
        <div className="work-timeline-heading">
          <strong>{label}</strong>
          <div className="work-timeline-meta">
            <time dateTime={new Date(at).toISOString()}>{workDate(at, true)}</time>
            {thread && <button type="button" className="icon-button" aria-label="打开活动会话" title="打开活动会话"
              onClick={() => onOpenThread(thread.id, thread.host, thread.directory)}><ArrowUpRight size={14} /></button>}
          </div>
        </div>
        {detail && detail !== label && <p>{detail}</p>}
      </div>
    </li>)}</ol>
  </section>
}

type PromptPreview = { prompt: string; instructions?: string; toolInstructions?: string }

export function WorkPromptText({ prompt, instructions, toolInstructions, notify }: PromptPreview & { notify: (message: string) => void }) {
  return <div className="work-prompt-text">
    <pre>{prompt}</pre>
    <button type="button" className="button secondary compact"
      onClick={() => void pocket.copyText(prompt).catch(error => notify(errorText(error)))}><Copy size={13} />复制提示词</button>
    {instructions && <details><summary>角色与执行指令</summary><pre>{instructions}</pre></details>}
    {toolInstructions && <details><summary>看板工具说明</summary><pre>{toolInstructions}</pre></details>}
  </div>
}

export function WorkExecutionPrompt({ item, hidden, hostId, notify }: { item: WorkItem; hidden?: boolean; hostId?: string; notify: (message: string) => void }) {
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<{ at: number; hostId?: string; value?: PromptPreview; error?: string }>()
  const latest = [...(item.attempts || [])].reverse().find(attempt => !!attempt.prompt)
  const prompt = latest?.prompt
  const { id, updatedAt } = item
  useEffect(() => {
    if (hidden || !open || prompt) return
    let current = true
    void pocket.previewWork({ id, dispatchToRunning: true, hostId }).then(value => {
      if (current) setPreview({ at: updatedAt, hostId, value })
    }).catch((error: unknown) => {
      if (current) setPreview({ at: updatedAt, hostId, error: errorText(error) })
    })
    return () => { current = false }
  }, [hidden, hostId, id, open, prompt, updatedAt])
  const result = preview?.at === updatedAt && preview?.hostId === hostId ? preview : undefined
  return <details className="work-detail-section work-execution-prompt" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><Terminal size={15} />执行提示词</summary>
    {open && (latest && prompt ? <>
      <p>最近保存的执行输入 · {workDate(latest.startedAt, true)}</p>
      <WorkPromptText prompt={prompt} instructions={latest.instructions} toolInstructions={latest.toolInstructions} notify={notify} />
    </> : <>
      <p>派发前预览，根据任务说明、验收标准和项目上下文生成。</p>
      {result?.value ? <WorkPromptText {...result.value} notify={notify} />
        : result?.error ? <p className="check-error" role="alert">{result.error}</p> : <p role="status">正在生成预览…</p>}
    </>)}
  </details>
}
