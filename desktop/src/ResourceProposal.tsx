import { useState } from 'react'
import { Dialog, errorText } from './components'
import { pocket, type ResourceProposal, type TeamData } from './desktop'

export function ResourceProposalDialog({ proposal, workspaceId, team, close, onTeam, notify }: {
  proposal: ResourceProposal
  workspaceId: string
  team: TeamData
  close: () => void
  onTeam: (team: TeamData) => void
  notify: (message: string) => void
}) {
  const [kind, setKind] = useState(proposal.kind)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const agents = team.agents.filter((agent) => agent.workspaceId === workspaceId && !agent.archivedAt)
  return <Dialog title="审阅 Codex 的资源草稿" onClose={close}>
    <form className="form-stack" onSubmit={async (event) => {
      event.preventDefault()
      const values = new FormData(event.currentTarget)
      const name = String(values.get('name') || '').trim()
      const instructions = String(values.get('instructions') || '').trim()
      const id = crypto.randomUUID()
      setBusy(true); setError('')
      try {
        if (kind === 'agent') {
          onTeam(await pocket.saveTeamRecord({ kind, record: { id, workspaceId, name, instructions,
            role: String(values.get('role') || ''), hostId: proposal.hostId, directory: proposal.directory || '',
            projectId: proposal.projectId, description: '' } }))
        } else if (kind === 'squad') {
          const leadId = String(values.get('leadId') || '')
          onTeam(await pocket.saveTeamRecord({ kind, record: { id, workspaceId, name, instructions, description: '',
            leadId, agentIds: [...new Set([leadId, ...values.getAll('agentIds').map(String)])] } }))
        } else {
          const time = String(values.get('time') || '')
          await pocket.saveAutomation({ id, name, workspaceId, kind: 'automation', enabled: true, projectId: proposal.projectId,
            schedule: { type: 'daily', time, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
            action: { type: 'codex', hostId: proposal.hostId, cwd: proposal.directory, prompt: instructions } })
        }
        close(); notify('已创建「' + name + '」。')
      } catch (cause) { setError(errorText(cause)) }
      finally { setBusy(false) }
    }}>
      <label>资源类型<select value={kind} onChange={(event) => setKind(event.target.value as ResourceProposal['kind'])}>
        <option value="agent">智能体</option><option value="squad">小队</option><option value="automation">每日自动化</option>
      </select></label>
      <label>名称<input name="name" required defaultValue={proposal.name} maxLength={100} /></label>
      <label>{kind === 'automation' ? '执行提示' : '说明与指令'}<textarea name="instructions" required rows={6} defaultValue={proposal.instructions} /></label>
      {kind === 'agent' && <label>角色<input name="role" defaultValue={proposal.role} maxLength={100} /></label>}
      {kind === 'squad' && <>
        <label>队长<select name="leadId" required defaultValue={proposal.leadId || ''}><option value="">选择队长</option>
          {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select></label>
        <fieldset><legend>小队成员</legend>{agents.map((agent) => <label key={agent.id}>
          <input name="agentIds" type="checkbox" value={agent.id} defaultChecked={proposal.agentIds?.includes(agent.id)} />{agent.name}
        </label>)}</fieldset>
      </>}
      {kind === 'automation' && <label>每日执行时间<input name="time" type="time" required /></label>}
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="button primary" disabled={busy}>{busy ? '正在创建…' : '确认创建'}</button>
    </form>
  </Dialog>
}
