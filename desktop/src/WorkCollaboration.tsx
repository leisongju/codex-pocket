import { useState } from 'react'
import { Dialog, errorText } from './components'
import { pocket, type HostProfile, type TeamData, type WorkItem } from './desktop'

export function WorkCollaboration({ item, team, hosts, notify, onOpenThread }: {
  item: WorkItem; team: TeamData; hosts: HostProfile[]; notify: (message: string) => void
  onOpenThread: (id: string, hostId: string, directory: string) => void
}) {
  const [mode, setMode] = useState<'preview' | 'consult' | 'relay' | 'memory'>()
  const [consultHidden, setConsultHidden] = useState(false)
  const [target, setTarget] = useState('')
  const [body, setBody] = useState('')
  const [output, setOutput] = useState('')
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const squads = team.squads.filter((squad) => squad.workspaceId === item.workspaceId)
  const agents = team.agents.filter((agent) => agent.workspaceId === item.workspaceId && !agent.archivedAt)
  const own = squads.find((squad) => squad.id === (item.squadOriginId || item.planRequest?.squadId || (item.assignee?.kind === 'squad' ? item.assignee.id : undefined)))
  const members = agents.filter((agent) => own?.agentIds.includes(agent.id) && agent.id !== (item.assignee?.kind === 'squad' ? own.leadId : item.assignee?.id))
  const hostLabel = (hostId?: string) => hosts.find(({ id }) => id === hostId)?.name || '执行环境已移除'
  const continuity = (item.attempts || []).filter((attempt) => attempt.continuity).at(-1)?.continuity
  const isInactive = !!(item.archivedAt || item.trashedAt)
  const titles = { preview: '接收人简报', consult: '同卡咨询', relay: '成员接力', memory: '共享项目事实' }
  const run = async (action: () => Promise<void>) => {
    setFailure(''); setBusy(true)
    try { await action() }
    catch (error) { setFailure(errorText(error)) }
    finally { setBusy(false) }
  }
  function open(next: NonNullable<typeof mode>) {
    if (next === 'consult' && mode === 'consult') { setConsultHidden(false); return }
    setConsultHidden(false)
    setTarget(''); setBody(''); setOutput(''); setFailure(''); setMode(next)
    if (next === 'memory' && item.projectId) {
      const projectId = item.projectId
      void run(async () => setOutput(await pocket.projectMemory({ projectId, workspaceId: item.workspaceId })))
    }
  }

  if (isInactive) return null
  return <>
    <div className="work-detail-actions">
      <button type="button" className="button secondary compact" disabled={busy && mode === 'consult'} onClick={() => open('preview')}>预览接收简报</button>
      {(members.length > 0 || squads.some((squad) => squad.id !== own?.id)) && <button type="button" className="button secondary compact" onClick={() => open('consult')}>{mode === 'consult' ? busy ? '查看咨询进度' : '继续编辑咨询' : '同卡咨询'}</button>}
      {own?.directHandoff && item.assignee?.kind === 'agent' && item.status !== 'running' && members.length > 0 && <button type="button" className="button secondary compact" disabled={busy && mode === 'consult'} onClick={() => open('relay')}>成员接力</button>}
      {item.projectId && <button type="button" className="button secondary compact" disabled={busy && mode === 'consult'} onClick={() => open('memory')}>项目事实</button>}
    </div>
    {continuity && <p className="quiet">{continuity}</p>}
    {item.consultations?.map((entry) => <details className="work-detail-section" key={entry.id}>
      <summary>{entry.agentName} · {entry.status === 'running' ? '正在咨询' : entry.status === 'succeeded' ? '已回复' : '咨询未完成'}</summary>
      <p>{entry.note}</p><p style={{ whiteSpace: 'pre-wrap' }}>{entry.output || entry.error}</p>
      {entry.sessionId && entry.hostId && <button type="button" className="button secondary compact"
        disabled={!hosts.some(({ id }) => id === entry.hostId)}
        onClick={() => onOpenThread(entry.sessionId!, entry.hostId!, entry.directory || '')}>打开咨询会话</button>}
    </details>)}
    {mode && !consultHidden && <Dialog title={titles[mode]} onClose={() => {
      if (mode === 'consult') setConsultHidden(true)
      else if (!busy) setMode(undefined)
    }}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault()
        if (busy) return
        const squadId = target.startsWith('squad:') ? target.slice(6) : undefined
        const agentId = squadId ? undefined : target || undefined
        void run(async () => {
          if (mode === 'preview') {
            const result = await pocket.previewWork({ id: item.id, agentId, squadId })
            setOutput([result.instructions, result.prompt].filter(Boolean).join('\n\n'))
          } else if (mode === 'consult') {
            const result = await pocket.consultWork({ id: item.id, agentId, squadId, note: body })
            const recipient = agentId || squads.find(({ id }) => id === squadId)?.leadId
            const receipt = [...(result.consultations || [])].reverse().find((entry) => entry.agentId === recipient &&
              entry.note === body.trim() && (!squadId || entry.squadId === squadId))
            if (!receipt || receipt.status !== 'succeeded') throw new Error(receipt?.error || '咨询未完成。')
            setMode(undefined)
            notify('咨询回复已写入任务。')
          } else if (mode === 'relay' && agentId) {
            await pocket.relayWork({ id: item.id, agentId, note: body })
            setMode(undefined); notify('已安排接力。')
          } else if (mode === 'memory' && item.projectId) {
            setOutput(await pocket.projectMemory({ workspaceId: item.workspaceId, projectId: item.projectId, workId: item.id, body }));
            setBody('')
          }
        })
      }}>
        {mode !== 'memory' && <label>接收人<select value={target} disabled={busy} onChange={(event) => { setTarget(event.target.value); setOutput('') }} required={mode !== 'preview'}>
          <option value="">{mode === 'preview' ? '当前实际接收人' : '选择智能体或小队'}</option>
          {(mode === 'preview' ? agents : members).map((agent) => <option key={agent.id} value={agent.id}>{agent.name} · {hostLabel(agent.hostId)}</option>)}
          {mode !== 'relay' && squads.filter((squad) => mode === 'preview' || squad.id !== own?.id)
            .map((squad) => <option key={squad.id} value={'squad:' + squad.id}>{squad.name} · 队长 · {hostLabel(agents.find(({ id }) => id === squad.leadId)?.hostId)}</option>)}
        </select></label>}
        {mode !== 'preview' && <label>{mode === 'consult' ? '咨询问题' : mode === 'relay' ? '交接说明' : '写入已确认的事实或决定'}
          <textarea rows={4} disabled={busy} maxLength={6000} value={body} onChange={(event) => setBody(event.target.value)} required={mode !== 'relay'} />
        </label>}
        {output && <pre style={{ whiteSpace: 'pre-wrap', maxHeight: '40vh', overflow: 'auto' }}>{output}</pre>}
        {failure && <p role="alert">{failure}</p>}
        {mode === 'consult' && busy && <button type="button" className="button secondary" onClick={() => setConsultHidden(true)}>后台等待</button>}
        <button type="submit" className="button primary" disabled={busy}>{busy ? '处理中…' : mode === 'preview' ? '查看简报' : mode === 'consult' ? '发起咨询' : mode === 'relay' ? '交接并续跑' : '写入项目 Markdown'}</button>
      </form>
    </Dialog>}
  </>
}
