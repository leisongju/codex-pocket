import { Markdown } from './Sessions'
import { KnowledgeMention } from './KnowledgeMention'
import { VoiceInput } from './VoiceInput'
import { useEffect, useRef, useState } from 'react'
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

export function WorkDiscussion({ item, notify, onConvert, quotedPassage }: FeedbackProps & {
  onConvert?: (body: string, commentId: string) => void
  quotedPassage?: { text: string }
}) {
  const [reference, setReference] = useState<{ replyTo?: string; quote?: string }>()
  const editor = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (!quotedPassage || editing) return
    setReference({ quote: quotedPassage.text })
    editor.current?.focus()
  }, [quotedPassage])
  const [text, setText] = useState('')
  const [editing, setEditing] = useState<{ id: string; original: string }>()
  const [confirmRemove, setConfirmRemove] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef<string | null>(null)
  const reset = () => { setText(''); setEditing(undefined); setReference(undefined); request.current = null }
  const entries = item.comments || []
  const activeTurn = item.status === 'running' && item.attempts?.some((entry) => entry.id === item.runId && entry.turnId)
  const steer = async (entryId: string, body?: string) => {
    setBusy(true)
    try {
      const updated = await pocket.steerWork({ id: item.id, entryId, body })
      const receipt = updated.steering?.find((entry) => entry.id === entryId)
      if (body) reset()
      if (receipt?.status === 'delivered') notify('Codex 已确认收到引导。')
      else if (receipt?.error) notify(receipt.error)
    } catch (error) { notify(errorText(error)) }
    finally { setBusy(false) }
  }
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
      </header>
      {entry.replyTo && <a href={'#work-comment-' + entry.replyTo}>回复留言</a>}
      {entry.quote && <blockquote>{entry.quote}</blockquote>}
      <div className="session-message-body" id={'work-comment-' + entry.id}><Markdown text={entry.body} /></div>
      {!readOnly && <div className="work-detail-actions">
        <button type="button" className="button secondary compact" disabled={busy || !!editing} onClick={() => {
          const selection = window.getSelection()
          const paragraph = document.getElementById('work-comment-' + entry.id)
          const selected = selection?.anchorNode && selection.focusNode && paragraph?.contains(selection.anchorNode) && paragraph.contains(selection.focusNode) ? selection.toString().trim() : ''
          setReference({ replyTo: entry.id, quote: (selected || entry.body).slice(0, 12000) })
          editor.current?.focus()
        }}>引用并回复</button>
        {onConvert && <button type="button" className="button secondary compact" onClick={() => onConvert(
          [entry.body, entry.quote?.split('\n').map((line) => '> ' + line).join('\n')].filter(Boolean).join('\n\n'), entry.id)}>转为子任务</button>}
      </div>}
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
    {item.steering?.map((entry) => <article key={entry.id}>
      <header><strong>执行引导</strong><time>{workDate(entry.at, true)} · {entry.status === 'delivered' ? '已送达' : entry.status === 'failed' ? '未送达' : entry.status === 'uncertain' || item.status !== 'running' ? '送达待核对' : '正在发送'}</time></header>
      <p>{entry.body}</p>{entry.error && <p>{entry.error}</p>}
      {entry.status === 'failed' && activeTurn && <button type="button" className="button secondary compact" disabled={busy} onClick={() => void steer(entry.id)}>重送</button>}
    </article>)}
    {!readOnly && <form className="work-comment-form" onSubmit={async (event) => {
      event.preventDefault()
      if (busy || !text.trim()) return
      setBusy(true)
      try {
        request.current ??= crypto.randomUUID()
        await pocket.discussWorkItem({ id: item.id, workspaceId: item.workspaceId, entryId: editing?.id || request.current,
          action: editing ? 'edit' : 'comment', body: text, expectedBody: editing?.original, ...(!editing && reference) })
        reset()
      } catch (error) { notify(errorText(error)) }
      finally { setBusy(false) }
    }}>
      {!!reference && !editing && <div className="work-detail-actions"><blockquote>{reference.quote}</blockquote><button className="button secondary compact" type="button" onClick={() => setReference(undefined)}>清除引用</button></div>}
      <textarea ref={editor} aria-label={editing ? '编辑留言内容' : '任务留言'} rows={2} maxLength={12000} placeholder="给下一位接手的 Agent 留言…" value={text} onChange={(event) => setText(event.target.value)} />
      <KnowledgeMention key={JSON.stringify([item.id, editing?.id])} value={text} change={setText}
        projectId={item.projectId} workspaceId={item.workspaceId} hostId={item.hostId} directory={item.directory} />
      <VoiceInput label="听写任务留言" onAppend={(value) => setText((previous) => [previous, value].filter(Boolean).join(' ').slice(0, 12000))} />
      <div className="work-detail-actions"><button type="submit" className="button secondary compact" disabled={busy || !text.trim()}>{editing ? '保存修改' : '发表留言'}</button>
        {editing && <button type="button" className="button secondary compact" disabled={busy} onClick={reset}>取消</button>}
        {!editing && activeTurn && <button type="button" className="button secondary compact" disabled={busy || !text.trim()}
          onClick={() => void steer(request.current ??= crypto.randomUUID(), text)}>引导当前执行</button>}</div>
    </form>}
  </section>
}
