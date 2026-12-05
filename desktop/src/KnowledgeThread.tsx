import { useState } from 'react'
import { pocket } from './desktop'
import type { KnowledgeNote, KnowledgePath, TeamAgent } from './desktop'
import { errorText } from './components'

export function KnowledgeThread({ note, path, revision, agents, onChange, onWork }: {
  note: KnowledgeNote; path: KnowledgePath; revision: string; agents: TeamAgent[]
  onChange: (note: KnowledgeNote) => void; onWork: (id: string) => void
}) {
  const [reply, setReply] = useState('')
  const [agentId, setAgentId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function update(change: { reply?: string; resolved?: boolean; agentId?: string }) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      onChange(await pocket.updateKnowledgeNote({ ...path, id: note.id, ...change }))
      if (change.reply) setReply('')
    } catch (cause) { setError(errorText(cause)) }
    finally { setBusy(false) }
  }
  return <div className="knowledge-thread">
    <small>{new Date(note.at).toLocaleString()}{note.revision !== revision && ' · 旧版本'}{note.resolved && ' · 已解决'}</small>
    {note.quote && <blockquote>{note.quote}</blockquote>}<p>{note.text}</p>
    {note.replies?.map(entry => <div className="knowledge-reply" key={entry.id}><small>{new Date(entry.at).toLocaleString()}</small><p>{entry.text}</p></div>)}
    <div className="knowledge-thread-actions">
      {note.assignment ? <button className="button secondary compact" onClick={() => onWork(note.assignment!.workId)}>查看任务 #{note.assignment.number}</button> :
        !note.resolved && agents.length > 0 && <><select value={agentId} aria-label="处理批注的 Agent" onChange={event => setAgentId(event.target.value)}>
          <option value="">选择 Agent</option>{agents.map(agent => <option value={agent.id} key={agent.id}>{agent.name}</option>)}
        </select><button className="button secondary compact" disabled={!agentId || busy} onClick={() => void update({agentId})}>派发批注</button></>}
      <button className="button secondary compact" disabled={busy} onClick={() => void update({ resolved: !note.resolved })}>{note.resolved ? '重新打开' : '标记解决'}</button>
    </div>
    {!note.resolved && <form onSubmit={e => { e.preventDefault(); void update({reply:reply.trim()}) }}>
      <input value={reply} aria-label="批注回复" placeholder="回复批注…" maxLength={4000} onChange={e => setReply(e.target.value)} />
      <button className="button secondary compact" disabled={busy || !reply.trim()}>回复</button>
    </form>}
    {error && <p className="knowledge-error" role="alert">{error}</p>}
  </div>
}
