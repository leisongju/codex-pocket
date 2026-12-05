import { useRef, useState } from 'react'
import { MessageSquare, Pencil, Trash2 } from 'lucide-react'
import { errorText } from './components'
import { pocket, type WorkItem } from './desktop'
import { workDate } from './workDates'
import './WorkDiscussion.css'

type FeedbackProps = { item: WorkItem; notify: (message: string) => void }

export function RequestChanges({ item, notify, destination, disabled }: FeedbackProps & { destination: string; disabled: boolean }) {
  const [entryId, setEntryId] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  if (!entryId) return <button type="button" className="button secondary compact" disabled={disabled}
    onClick={() => setEntryId(crypto.randomUUID())}>退回修改</button>
  return <form className="work-comment-form" onSubmit={async (event) => {
    event.preventDefault()
    if (saving || !reason.trim()) return
    setSaving(true)
    try {
      await pocket.discussWorkItem({ id: item.id, workspaceId: item.workspaceId, entryId, body: reason, action: 'changes_requested' })
      setEntryId(''); setReason('')
      notify('退回意见已写入任务。')
    } catch (error) { notify(errorText(error)) }
    finally { setSaving(false) }
  }}>
    <label>退回原因<textarea autoFocus required maxLength={12000} rows={3} value={reason} onChange={(event) => setReason(event.target.value)} /></label>
    <div className="work-detail-actions">
      <button type="submit" className="button primary compact" disabled={disabled || saving || !reason.trim()}>{destination}</button>
      <button type="button" className="button secondary compact" disabled={saving} onClick={() => setEntryId('')}>取消</button>
    </div>
  </form>
}

export function WorkDiscussion({ item, notify }: FeedbackProps) {
  const [text, setText] = useState('')
  const [editing, setEditing] = useState<{ id: string; original: string }>()
  const [confirmRemove, setConfirmRemove] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef<string | null>(null)
  const reset = () => { setText(''); setEditing(undefined); request.current = null }
  const entries = item.comments || []
  const readOnly = !!(item.archivedAt || item.trashedAt)
  if (readOnly && !entries.length) return null
  return <section className="work-detail-section work-discussion">
    <h3><MessageSquare size={15} />任务讨论</h3>
    {entries.map((entry) => <article key={entry.id}>
      <header><strong>{entry.kind === 'changes_requested' ? '我的退回意见' : '我'}</strong>
        <time dateTime={new Date(entry.at).toISOString()}>{workDate(entry.at, true)}{entry.editedAt ? ' · 已编辑' : ''}</time>
        {entry.kind === 'comment' && !readOnly && <span>
          <button type="button" className="icon-button" aria-label="编辑留言" disabled={busy || !!editing || !!text.trim()} onClick={() => {
            setConfirmRemove(''); setEditing({ id: entry.id, original: entry.body }); setText(entry.body)
          }}><Pencil size={13} /></button>
          <button type="button" className="icon-button" aria-label="删除留言" disabled={busy || !!editing} onClick={() => setConfirmRemove(entry.id)}><Trash2 size={13} /></button>
        </span>}
      </header><p>{entry.body}</p>
      {confirmRemove === entry.id && <div className="work-detail-actions">
        <button type="button" className="button secondary compact" disabled={busy} onClick={async () => {
          setBusy(true)
          try {
            await pocket.discussWorkItem({ id: item.id, workspaceId: item.workspaceId, entryId: entry.id, expectedBody: entry.body, action: 'remove' })
            setConfirmRemove('')
          } catch (error) { notify(errorText(error)) }
          finally { setBusy(false) }
        }}>确认删除留言</button>
        <button type="button" className="button secondary compact" onClick={() => setConfirmRemove('')}>取消</button>
      </div>}
    </article>)}
    {!readOnly && <form className="work-comment-form" onSubmit={async (event) => {
      event.preventDefault()
      if (busy || !text.trim()) return
      setBusy(true)
      try {
        request.current ??= crypto.randomUUID()
        await pocket.discussWorkItem({ id: item.id, workspaceId: item.workspaceId, entryId: editing?.id || request.current,
          action: editing ? 'edit' : 'comment', body: text, expectedBody: editing?.original })
        reset()
      } catch (error) { notify(errorText(error)) }
      finally { setBusy(false) }
    }}>
      <textarea aria-label={editing ? '编辑留言内容' : '任务留言'} rows={2} maxLength={12000} placeholder="给下一位接手的 Agent 留言…" value={text} onChange={(event) => setText(event.target.value)} />
      <div className="work-detail-actions"><button type="submit" className="button secondary compact" disabled={busy || !text.trim()}>{editing ? '保存修改' : '发表留言'}</button>
        {editing && <button type="button" className="button secondary compact" disabled={busy} onClick={reset}>取消</button>}</div>
    </form>}
  </section>
}
