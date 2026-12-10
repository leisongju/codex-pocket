import { useState } from 'react'
import { Dialog, errorText } from './components'
import { pocket, type LocalProject, type TeamAgent } from './desktop'

export function BatchWorkDrafts({ workspaceId, project, projects, agents, onClose, notify }: {
  workspaceId: string; project?: LocalProject; projects: LocalProject[]; agents: TeamAgent[]; onClose: () => void; notify: (message: string) => void
}) {
  const [projectId, setProjectId] = useState(project?.id || '')
  const [input, setInput] = useState('')
  const [drafts, setDrafts] = useState<{ title: string; saved?: boolean; issue?: string }[]>()
  const [saving, setSaving] = useState(false)
  const target = projects.find(({ id }) => id === projectId)
  const owner = agents.find(({ id, archivedAt }) => id === target?.defaultAgentId && !archivedAt)
  const lines = input.split(/\r?\n/).map(line => line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:\[[ xX]\]\s+)?/, '').trim()).filter(Boolean)
  const invalid = lines.length > 100 || lines.some(title => [...title].length > 180)
  return <Dialog title="批量创建任务草稿" onClose={() => { if (!saving) onClose() }}>
    <form className="form-stack" onSubmit={async event => {
      event.preventDefault()
      if (saving) return
      if (!drafts) { if (lines.length && !invalid) setDrafts(lines.map(title => ({ title }))); return }
      setSaving(true)
      const next = [...drafts]
      for (const [index, entry] of next.entries()) {
        if (entry.saved) continue
        try {
          await pocket.saveWorkItem({ workspaceId, title: entry.title, status: 'backlog', projectId: target?.id,
            assignee: owner && { id: owner.id, kind: 'agent' } })
          next[index] = { title: entry.title, saved: true }
        } catch (error) { next[index] = { title: entry.title, issue: errorText(error) } }
        setDrafts([...next])
      }
      setSaving(false)
      if (next.every(({ saved }) => saved)) { notify('已创建 ' + next.length + ' 张任务草稿。'); onClose() }
    }}>
      {drafts ? <>
        <p>{drafts.length} 张草稿 · {target?.name || '无项目'} · {owner?.name || '默认 Codex'}</p>
        <ol className="work-draft-preview">{drafts.map(({ title, saved, issue }, index) => <li key={index}>
          {title}{saved && <small> · 已创建</small>}{issue && <small className="check-error"> · {issue}</small>}
        </li>)}</ol>
      </> : <>
        <label>项目<select value={projectId} onChange={event => setProjectId(event.target.value)}><option value="">无项目</option>
          {projects.filter(({ archivedAt }) => !archivedAt).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select></label>
        <label>任务清单<textarea autoFocus rows={9} value={input} onChange={event => setInput(event.target.value)} placeholder="每行一个任务标题，支持 Markdown 列表" /></label>
        {invalid && <p className="check-error">最多 100 张卡，每个标题最多 180 个字符。</p>}
      </>}
      <div className="form-actions">
        <button className="button secondary" type="button" disabled={saving} onClick={onClose}>关闭</button>
        {drafts && !drafts.some(({ saved }) => saved) && <button className="button secondary" type="button" disabled={saving} onClick={() => setDrafts(undefined)}>修改清单</button>}
        <button className="button primary" disabled={saving || !lines.length || invalid}>{saving ? '正在创建…' : drafts?.some(({ saved }) => saved) ? '重试未创建的卡' : drafts ? '确认创建' : '预览草稿'}</button>
      </div>
    </form>
  </Dialog>
}
