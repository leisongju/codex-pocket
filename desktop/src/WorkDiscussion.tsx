import { Markdown } from './Sessions'
import { KnowledgeMention } from './KnowledgeMention'
import { VoiceInput } from './VoiceInput'
import { useEffect, useRef, useState } from 'react'
import { MessageSquare, Pencil, Trash2 } from 'lucide-react'
import { errorText } from './components'
import { pocket, type WorkAcceptanceCheck, type WorkItem } from './desktop'
import { workDate } from './workDates'
import './WorkDiscussion.css'

type FeedbackProps = { item: WorkItem; notify: (message: string) => void }

export function WorkAcceptanceChecks({ item, checks, notify, openThread }: { item: WorkItem; checks: WorkAcceptanceCheck[];
  notify: (message: string) => void; openThread: (id: string, hostId: string, directory: string, focus?: { turnId?: string; messageId?: string }) => void }) {
  const [busy, setBusy] = useState(false)
  if (!checks.length) return null
  return <ul className="work-acceptance-checks">{checks.map(({ id, criterion, verified, evidence, session, runId }) => <li key={id}>
    <label className="work-toggle"><input type="checkbox" disabled={busy || !!item.remoteBoard} checked={verified} onChange={async event => {
      setBusy(true)
      try { await pocket.setWorkAcceptanceCheck({ id: item.id, workspaceId: item.workspaceId, criterionId: id,
        verified: event.target.checked, runId }) }
      catch (failure) { notify(errorText(failure)) }
      finally { setBusy(false) }
    }} /><span>{criterion} · {verified ? '已验证' : '待补证据'}</span></label>
    {evidence && <small>{evidence}</small>}
    {session && <button type="button" className="button text-button compact" onClick={() => openThread(session.id, session.hostId,
      session.directory || '', { turnId: session.turnId, messageId: session.messageId })}>查看来源消息</button>}
  </li>)}</ul>
}

export function RequestChanges({ item, destination, recipient, currentRecipient, disabled, checks }: { item: WorkItem } & {
  destination: string; recipient: string; currentRecipient: string; disabled: boolean
  checks: WorkAcceptanceCheck[]
}) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const request = useRef<string | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const submitting = useRef(false)
  function collapse() {
    setOpen(false)
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }))
  }
  if (!open) return <button ref={trigger} type="button" className="button secondary compact" disabled={disabled}
    onClick={() => setOpen(true)}>{reason.trim() ? '继续填写退回意见' : '退回修改'}</button>
  return <form className="work-comment-form" onSubmit={async (event) => {
    event.preventDefault()
    if (disabled || submitting.current || !reason.trim()) return
    submitting.current = true
    setSaving(true)
    setFailure('')
    try {
      request.current ??= crypto.randomUUID()
      await pocket.discussWorkItem({ id: item.id, workspaceId: item.workspaceId, entryId: request.current, body: reason, action: 'changes_requested', remainingChecks: selected })
      setOpen(false); setReason(''); setSelected([]); request.current = null
    } catch (error) { setFailure(errorText(error)) }
    finally { submitting.current = false; setSaving(false) }
  }}>
    <p className="quiet">接手人 · {recipient}{currentRecipient !== recipient && ' · 本轮执行者：' + currentRecipient}</p>
    {!!checks.length && <fieldset disabled={saving} className="work-dependency-fields"><legend>仍需处理的验收项</legend>
      {checks.map(({ id, criterion }) => <label className="work-toggle" key={id}><input type="checkbox" checked={selected.includes(id)} onChange={event => {
        setSelected(previous => event.target.checked ? [...previous, id] : previous.filter(entry => entry !== id))
        request.current = null
      }} />{criterion}</label>)}
    </fieldset>}
    <label>退回原因<textarea autoFocus required maxLength={12000} rows={3} value={reason} disabled={saving}
      onChange={(event) => { setReason(event.target.value); setFailure(''); request.current = null }} /></label>
    {failure && <p className="check-error" role="alert">{failure}</p>}
    <div className="work-detail-actions">
      <button type="submit" className="button primary compact" disabled={disabled || saving || !reason.trim()}>{saving ? '正在提交…' : destination}</button>
      <button type="button" className="button secondary compact" disabled={saving} onClick={collapse}>收起</button>
      {reason && <button type="button" className="button secondary compact" disabled={saving}
        onClick={() => { setReason(''); setFailure(''); setSelected([]); request.current = null; collapse() }}>清空退回意见</button>}
    </div>
  </form>
}

export type DiscussionDraft = { text: string; reference?: { replyTo?: string; quote?: string }; requestId?: string }

export function WorkDiscussion({ item, notify, onConvert, quotedPassage, draft, onDraftChange, activeAgentName }: FeedbackProps & {
  onConvert?: (body: string, commentId: string) => void
  quotedPassage?: { text: string }
  draft?: DiscussionDraft
  onDraftChange?: (draft: DiscussionDraft) => void
  activeAgentName?: string
}) {
  const [reference, setReference] = useState<DiscussionDraft['reference']>(draft?.reference)
  const discussion = useRef<HTMLElement>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (!quotedPassage || editing) return
    setReference({ quote: quotedPassage.text })
    editor.current?.focus()
  }, [quotedPassage])
  const [text, setText] = useState(draft?.text || '')
  const [editing, setEditing] = useState<{ id: string; original: string }>()
  const [confirmRemove, setConfirmRemove] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef(draft?.requestId || null)
  useEffect(() => {
    if (!editing) onDraftChange?.({ text, reference, requestId: request.current ?? undefined })
  }, [text, reference, editing, onDraftChange])
  const reset = () => {
    setText(''); setEditing(undefined); setReference(undefined); request.current = null
    onDraftChange?.({ text: '' })
  }
  const entries = item.comments || []
  const entryIds = new Set(entries.map(({ id }) => id))
  const activeTurn = item.status === 'running' && item.attempts?.find((entry) => entry.id === item.runId && entry.sessionId && entry.turnId)
  const steer = async (entryId: string, body?: string) => {
    setBusy(true)
    try {
      const updated = await pocket.steerWork({ id: item.id, entryId, body })
      const receipt = updated.steering?.find((entry) => entry.id === entryId)
      if (body) reset()
      if (receipt?.error) notify(receipt.error)
    } catch (error) { notify(errorText(error)) }
    finally { setBusy(false) }
  }
  const readOnly = !!(item.archivedAt || item.trashedAt)
  if (readOnly && !entries.length) return null
  return <section className="work-detail-section work-discussion" ref={discussion}>
    <h3><MessageSquare size={15} />任务讨论</h3>
    {entries.map((entry) => <article key={entry.id}>
      <header><strong>{entry.kind === 'changes_requested' ? '我的退回意见' : '我'}</strong>
        <time dateTime={new Date(entry.at).toISOString()}>{workDate(entry.at, true)}{entry.editedAt ? ' · 已编辑' : ''}</time>
        {entry.kind === 'comment' && !readOnly && <span>
          <button type="button" className="icon-button" aria-label="编辑留言" disabled={busy || !!editing || !!text.trim() || !!reference} onClick={() => {
            setConfirmRemove(''); setEditing({ id: entry.id, original: entry.body }); setText(entry.body)
          }}><Pencil size={13} /></button>
          <button type="button" className="icon-button" aria-label="删除留言" disabled={busy || !!editing} onClick={() => setConfirmRemove(entry.id)}><Trash2 size={13} /></button>
        </span>}
      </header>
      {entry.replyTo && (entryIds.has(entry.replyTo) ? <button type="button" className="button secondary compact"
        onClick={() => {
          const target = discussion.current?.querySelector<HTMLElement>('#' + CSS.escape('work-comment-' + entry.replyTo))
          target?.scrollIntoView({ block: 'center' })
          target?.focus({ preventScroll: true })
        }}>查看原留言</button> : <small className="quiet">原留言已删除</small>)}
      {entry.quote && <blockquote>{entry.quote}</blockquote>}
      <div className="session-message-body" id={'work-comment-' + entry.id} tabIndex={-1}><Markdown text={entry.body} /></div>
      {!!entry.checks?.length && <ul className="work-acceptance-checks">{entry.checks.map(({ id, criterion, evidence }) => <li key={id}>
        {criterion}{evidence && <small>{evidence}</small>}
      </li>)}</ul>}
      {!readOnly && <div className="work-detail-actions">
        <button type="button" className="button secondary compact" disabled={busy || !!editing} onClick={() => {
          const selection = window.getSelection()
          const paragraph = discussion.current?.querySelector('#' + CSS.escape('work-comment-' + entry.id))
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
        if (!editing) onDraftChange?.({ text, reference, requestId: request.current })
        await pocket.discussWorkItem({ id: item.id, workspaceId: item.workspaceId, entryId: editing?.id || request.current,
          action: editing ? 'edit' : 'comment', body: text, expectedBody: editing?.original, ...(!editing && reference) })
        reset()
      } catch (error) { notify(errorText(error)) }
      finally { setBusy(false) }
    }}>
      {!!reference && !editing && <div className="work-detail-actions"><blockquote>{reference.quote}</blockquote><button className="button secondary compact" type="button" onClick={() => setReference(undefined)}>清除引用</button></div>}
      <textarea ref={editor} aria-label={editing ? '编辑留言内容' : '任务留言'} rows={2} maxLength={12000} placeholder="给下一位接手的 Agent 留言…" value={text} disabled={busy}
        onChange={(event) => { request.current = null; setText(event.target.value) }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing || event.keyCode === 229 || busy || !text.trim()) return
          event.preventDefault()
          event.currentTarget.form?.requestSubmit()
        }} />
      <KnowledgeMention key={JSON.stringify([item.id, editing?.id])} value={text} change={setText}
        projectId={item.projectId} workspaceId={item.workspaceId} hostId={item.hostId} directory={item.directory} />
      {!editing && activeTurn && <small className="quiet">留言写入任务讨论。引导会发送给 {activeAgentName || 'Codex'} 的当前执行轮次。</small>}
      <div className="work-comment-toolbar">
        <VoiceInput label="听写任务留言" onAppend={(value) => setText((previous) => [previous, value].filter(Boolean).join(' ').slice(0, 12000))} />
        <div className="work-detail-actions">
          {editing && <button type="button" className="button secondary compact" disabled={busy} onClick={reset}>取消</button>}
          {!editing && activeTurn && <button type="button" className="button secondary compact" disabled={busy || !text.trim()}
            onClick={() => void steer(request.current ??= crypto.randomUUID(), text)}>引导当前执行</button>}
          <button type="submit" className="button primary compact" disabled={busy || !text.trim()}>{editing ? '保存修改' : '发表留言'}</button>
        </div>
      </div>
    </form>}
  </section>
}
