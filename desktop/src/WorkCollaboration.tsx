import { useState } from 'react'
import { Dialog, errorText } from './components'
import { pocket, type TeamData, type WorkItem } from './desktop'

export function WorkCollaboration({ item, team, notify }: { item: WorkItem; team: TeamData; notify: (message: string) => void }) {
  const [mode, setMode] = useState<'preview' | 'consult' | 'relay' | 'memory'>()
  const [target, setTarget] = useState('')
  const [body, setBody] = useState('')
  const [output, setOutput] = useState('')
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const squads = team.squads.filter((squad) => squad.workspaceId === item.workspaceId)
  const agents = team.agents.filter((agent) => agent.workspaceId === item.workspaceId && !agent.archivedAt)
  const own = squads.find((squad) => squad.id === (item.squadOriginId || item.planRequest?.squadId || (item.assignee?.kind === 'squad' ? item.assignee.id : undefined)))
  const members = agents.filter((agent) => own?.agentIds.includes(agent.id) && agent.id !== (item.assignee?.kind === 'squad' ? own.leadId : item.assignee?.id))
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
    setTarget(''); setBody(''); setOutput(''); setFailure(''); setMode(next)
    if (next === 'memory' && item.projectId) {
      const projectId = item.projectId
      void run(async () => setOutput(await pocket.projectMemory({ projectId, workspaceId: item.workspaceId })))
    }
  }

  if (isInactive) return null
  return <>
    <div className="work-detail-actions">
      <button type="button" className="button secondary compact" onClick={() => open('preview')}>预览接收简报</button>
      {(members.length > 0 || squads.some((squad) => squad.id !== own?.id)) && <button type="button" className="button secondary compact" onClick={() => open('consult')}>同卡咨询</button>}
      {own?.directHandoff && item.assignee?.kind === 'agent' && item.status !== 'running' && members.length > 0 && <button type="button" className="button secondary compact" onClick={() => open('relay')}>成员接力</button>}
      {item.projectId && <button type="button" className="button secondary compact" onClick={() => open('memory')}>项目事实</button>}
    </div>
    {continuity && <p className="quiet">{continuity}</p>}
    {item.consultations?.map((entry) => <details className="work-detail-section" key={entry.id}>
      <summary>{entry.agentName} · {entry.status === 'running' ? '正在咨询' : entry.status === 'succeeded' ? '已回复' : '咨询未完成'}</summary>
      <p>{entry.note}</p><p style={{ whiteSpace: 'pre-wrap' }}>{entry.output || entry.error}</p>
    </details>)}
    {mode && <Dialog title={titles[mode]} onClose={() => setMode(undefined)}>
      <form className="form-stack" onSubmit={(event) => {
        event.preventDefault()
        const squadId = target.startsWith('squad:') ? target.slice(6) : undefined
        const agentId = squadId ? undefined : target || undefined
        void run(async () => {
          if (mode === 'preview') {
            const result = await pocket.previewWork({ id: item.id, agentId, squadId })
            setOutput([result.instructions, result.prompt].filter(Boolean).join('\n\n'))
          } else if (mode === 'consult') {
            setMode(undefined)
            void pocket.consultWork({ id: item.id, agentId, squadId, note: body }).catch((error) => notify(errorText(error)))
            notify('正在提交会诊。')
          } else if (mode === 'relay' && agentId) {
            await pocket.relayWork({ id: item.id, agentId, note: body })
            setMode(undefined); notify('已安排接力。')
          } else if (mode === 'memory' && item.projectId) {
            setOutput(await pocket.projectMemory({ workspaceId: item.workspaceId, projectId: item.projectId, workId: item.id, body }));
            setBody('')
          }
        })
      }}>
        {mode !== 'memory' && <label>接收人<select value={target} onChange={(event) => { setTarget(event.target.value); setOutput('') }} required={mode !== 'preview'}>
          <option value="">{mode === 'preview' ? '当前实际接收人' : '选择智能体或小队'}</option>
          {(mode === 'preview' ? agents : members).map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          {mode !== 'relay' && squads.filter((squad) => mode === 'preview' || squad.id !== own?.id)
            .map((squad) => <option key={squad.id} value={'squad:' + squad.id}>{squad.name} · 队长</option>)}
        </select></label>}
        {mode !== 'preview' && <label>{mode === 'consult' ? '咨询问题' : mode === 'relay' ? '交接说明' : '写入已确认的事实或决定'}
          <textarea rows={4} maxLength={6000} value={body} onChange={(event) => setBody(event.target.value)} required={mode !== 'relay'} />
        </label>}
        {output && <pre style={{ whiteSpace: 'pre-wrap', maxHeight: '40vh', overflow: 'auto' }}>{output}</pre>}
        {failure && <p role="alert">{failure}</p>}
        <button type="submit" className="button primary" disabled={busy}>{busy ? '处理中…' : mode === 'preview' ? '查看简报' : mode === 'consult' ? '发起咨询' : mode === 'relay' ? '交接并续跑' : '写入项目 Markdown'}</button>
      </form>
    </Dialog>}
  </>
}
