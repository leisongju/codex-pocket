import { useState } from 'react'
import { BookOpen, LoaderCircle } from 'lucide-react'
import { Dialog, errorText } from './components'
import { pocket, type KnowledgePath, type LocalProject } from './desktop'
import type { ChatLibrarySource } from './Sessions'
import { chatHref } from './knowledgeReference'

export function ChatKnowledgeDialog({ source, workspaceId, projects, preferred, close, open }: {
  source: ChatLibrarySource; workspaceId: string; projects: LocalProject[]; preferred?: string
  close: () => void; open: (path: KnowledgePath) => void
}) {
  const [projectId, setProjectId] = useState(preferred || (projects.length === 1 ? projects[0].id : ''))
  const [title, setTitle] = useState(() => ('会话摘录 · ' + source.title).replace(/[\r\n]/g, ' ').slice(0, 100))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const excerpt = source.excerpt && { ...source.excerpt, title: title.trim(), directory: source.directory }
  const preview = excerpt && ['# ' + excerpt.title, '[打开原消息](' + chatHref({ id: source.id, hostId: source.hostId, ...excerpt }) + ')', excerpt.text.trim()].join('\n\n') + '\n'
  const tooLarge = preview && new TextEncoder().encode(preview).length > 1024 * 1024
  async function save() {
    if (!projectId || busy || tooLarge || excerpt && !excerpt.title) return
    setBusy(true)
    setError('')
    try {
      open(await pocket.importChatKnowledge({ workspaceId, projectId, hostId: source.hostId, id: source.id, excerpt }))
    } catch (cause) {
      setError(errorText(cause))
      setBusy(false)
    }
  }
  return <Dialog title={excerpt ? '保存会话摘录' : '添加到资料库'} onClose={() => { if (!busy) close() }}>
    <form className="form-stack" onSubmit={event => { event.preventDefault(); void save() }}>
      <div className="chat-library-source"><BookOpen size={17} /><strong title={source.title}>{source.title}</strong></div>
      {!projects.length ? <p>请先在「工作」中建立项目，再把会话保存到项目资料库。</p> :
        <label>保存到项目<select aria-label="保存到项目" value={projectId} onChange={event => setProjectId(event.target.value)} disabled={busy}>
          <option value="">选择项目</option>
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>}
      {excerpt && <>
        <label>摘录名称<input required maxLength={100} value={title} onChange={event => setTitle(event.target.value)} disabled={busy} /></label>
        <label>Markdown 预览<textarea readOnly rows={9} value={preview?.slice(0, 16_000) || ''} /></label>
        {preview && preview.length > 16_000 && <small>预览显示前 16,000 个字符。</small>}
        {tooLarge && <p className="knowledge-error" role="alert">请缩短摘录。单份 Markdown 上限为 1 MiB。</p>}
      </>}
      {error && <p className="knowledge-error" role="alert">{error}</p>}
      <div className="form-actions">
        <button type="button" className="button secondary" onClick={close} disabled={busy}>取消</button>
        <button type="submit" className="button primary" disabled={!projectId || busy || Boolean(tooLarge || excerpt && !excerpt.title)}>
          {busy && <LoaderCircle size={15} className="session-spin" />}{busy ? '正在读取并保存…' : '添加并打开'}
        </button>
      </div>
    </form>
  </Dialog>
}
