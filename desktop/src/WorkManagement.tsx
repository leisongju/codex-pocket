import { useEffect, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { Dialog, errorText } from './components'
import { pocket, type WorkItem, type WorkPromptAction } from './desktop'
import { currentExecutionChat } from './collaborationLinks'

export function WorkCustomFields({ fields, onChange }: { fields: NonNullable<WorkItem['customFields']>; onChange: (fields: NonNullable<WorkItem['customFields']>) => void }) {
  const [name, setName] = useState('')
  const [kind, setKind] = useState('text')
  const [value, setValue] = useState('')
  return <fieldset className="work-dependency-fields"><legend>自定义字段</legend>
    {Object.entries(fields).map(([key, entry]) => <label key={key}>{key}
      <span className="input-row">{typeof entry === 'boolean' ? <select value={String(entry)} onChange={(event) => onChange({ ...fields, [key]: event.target.value === 'true' })}>
        <option value="true">是</option><option value="false">否</option>
      </select> : <input type={typeof entry === 'number' ? 'number' : 'text'} value={entry} onChange={(event) =>
        onChange({ ...fields, [key]: typeof entry === 'number' ? Number(event.target.value) : event.target.value })} />}
        <button type="button" className="icon-button" aria-label={'移除字段 ' + key} onClick={() => onChange(Object.fromEntries(Object.entries(fields).filter(([id]) => id !== key)))}><Trash2 size={14} /></button>
      </span>
    </label>)}
    <div className="input-row"><input maxLength={40} value={name} aria-label="字段名称" placeholder="字段名称" onChange={(event) => setName(event.target.value)} />
      <select aria-label="字段类型" value={kind} onChange={(event) => { setKind(event.target.value); setValue('') }}><option value="text">文本</option><option value="number">数字</option><option value="boolean">是／否</option></select>
      {kind === 'boolean' ? <select aria-label="字段值" value={value || 'true'} onChange={(event) => setValue(event.target.value)}>
        <option value="true">是</option><option value="false">否</option>
      </select> : <input type={kind} maxLength={500} aria-label="字段值" placeholder="字段值" value={value} onChange={(event) => setValue(event.target.value)} />}
      <button className="icon-button" type="button" aria-label="添加字段" title="添加字段" disabled={!/^[\p{L}\p{N} _-]{1,40}$/u.test(name.trim()) || Object.hasOwn(fields, name.trim()) || (kind === 'number' && !value)} onClick={() => {
        onChange({ ...fields, [name.trim()]: kind === 'boolean' ? value !== 'false' : kind === 'number' ? Number(value) : value })
        setName(''); setValue('')
      }}><Plus size={14} /></button>
    </div>
  </fieldset>
}

export function WorkOrganize({ mode, primary, items, number, onClose, notify }: {
  mode: 'merge' | 'batch'
  primary: WorkItem
  items: readonly WorkItem[]
  number: (item: WorkItem) => string
  onClose: () => void
  notify: (text: string) => void
}) {
  const [selections, setSelections] = useState<Record<string, number>>({})
  const [busy, setBusy] = useState(false)
  const [batchCount, setBatchCount] = useState(2)
  const [currentCard, setCurrentCard] = useState('')
  const selected = Object.entries(selections).filter(([, index]) => index > 0)
  const chats = mode === 'merge' ? [primary, ...items.filter(({ id }) => selections[id])].flatMap((item) => {
    const chat = currentExecutionChat(item)
    return chat ? [{ item, chat }] : []
  }) : []
  const conflict = new Set(chats.map(({ chat }) => JSON.stringify([chat.hostId, chat.id]))).size > 1
  const executionCardId = conflict && chats.some(({ item }) => item.id === currentCard) ? currentCard : undefined
  const batches = [...new Set(selected.map(([, index]) => index))].sort((a, b) => a - b).map((index) => selected.filter(([, value]) => value === index).map(([id]) => id))
  return <Dialog title={mode === 'merge' ? '合并重复任务' : '子任务批次'} onClose={() => { if (!busy) onClose() }}>
    <form className="form-stack" onSubmit={async (event) => {
      event.preventDefault()
      setBusy(true)
      try {
        await pocket.organizeWorkItems({ workspaceId: primary.workspaceId, primaryId: primary.id,
          ...(mode === 'merge' ? { mergeIds: selected.map(([id]) => id), executionCardId } : { batches }) })
        onClose()
      } catch (error) { notify(errorText(error)) }
      finally { setBusy(false) }
    }}>
      <p>{mode === 'merge' ? '主任务 · ' + primary.title + '。执行历史和讨论会合并到主任务。' : '同一批次可并行运行。下一批次等待上一批次全部完成。'}</p>
      {mode === 'merge' && selected.length > 0 && <ul>{items.filter(({ id }) => selections[id]).map(item => <li key={item.id}>
        {number(item)} · {item.comments?.length || 0} 条讨论 · {item.dependencies?.filter(id => id !== primary.id && !selections[id]).length || 0} 项前置并入主卡 · 原编号跳转到 {number(primary)}
      </li>)}</ul>}
      {mode === 'batch' && <label>批次数<input type="number" min={2} max={Math.max(2, items.length)} value={batchCount} onChange={(event) => {
        const count = Math.min(items.length, Math.max(2, Number(event.target.value)))
        setBatchCount(count)
        setSelections((previous) => Object.fromEntries(Object.entries(previous).filter(([, value]) => value <= count)))
      }} /></label>}
      <div className="work-dependency-fields">{items.map((item) => <label key={item.id} className="work-toggle">
        {mode === 'merge' ? <input type="checkbox" checked={!!selections[item.id]} onChange={(event) => setSelections({ ...selections, [item.id]: Number(event.target.checked) })} />
          : <select aria-label={number(item) + ' 执行批次'} value={selections[item.id] || 0} onChange={(event) => setSelections({ ...selections, [item.id]: Number(event.target.value) })}>
            <option value={0}>不纳入批次</option>{Array.from({ length: batchCount }, (_, index) => <option key={index} value={index + 1}>第 {index + 1} 批</option>)}
          </select>}
        <span>{number(item)} · {item.title}</span>
      </label>)}</div>
      {conflict && <label>合并后的执行会话<select required value={executionCardId || ''} onChange={(event) => setCurrentCard(event.target.value)}>
        <option value="">选择当前执行</option>
        {chats.map(({ item, chat }) => <option key={item.id} value={item.id}>{number(item)} · {item.title} · {chat.hostId}</option>)}
      </select></label>}
      <div className="form-actions"><button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button>
        <button className="button primary" disabled={busy || (mode === 'merge' ? !selected.length || conflict && !executionCardId : batches.length < 2)}>{mode === 'merge' ? '合并所选任务' : '保存依赖'}</button>
      </div>
    </form>
  </Dialog>
}

export function WorkBindChat({ item, onBound, onClose }: { item: WorkItem; onBound: (saved: WorkItem) => void; onClose: () => void }) {
  const [options, setOptions] = useState<Awaited<ReturnType<typeof pocket.workBindingOptions>>>()
  const [sessionId, setSessionId] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let current = true
    void pocket.workBindingOptions(item.id).then(value => { if (current) setOptions(value) }, cause => { if (current) setError(errorText(cause)) })
    return () => { current = false }
  }, [item.id])
  return <Dialog title="绑定已有会话" onClose={() => { if (!busy) onClose() }}>
    <form className="form-stack" onSubmit={async (event) => {
      event.preventDefault()
      if (!options || !sessionId) return
      setBusy(true)
      setError('')
      try { onBound(await pocket.bindWorkExecution({ id: item.id, hostId: options.hostId, sessionId })) }
      catch (cause) { setError(errorText(cause)) }
      finally { setBusy(false) }
    }}>
      {options ? <><p className="work-detail-note">{options.directory}</p><label>Codex 会话<select autoFocus required value={sessionId}
        onChange={event => setSessionId(event.target.value)} disabled={busy || !options.threads.length}>
        <option value="">{options.threads.length ? '选择此目录中的会话' : '此目录暂无可绑定会话'}</option>
        {options.threads.map(thread => <option key={thread.id} value={thread.id}>{thread.title || thread.preview || thread.id}</option>)}
      </select></label></> : !error && <p role="status">正在读取会话…</p>}
      {error && <p className="check-error" role="alert">{error}</p>}
      <div className="form-actions"><button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button>
        <button type="submit" className="button primary" disabled={busy || !sessionId}>绑定会话</button></div>
    </form>
  </Dialog>
}

const defaults: WorkPromptAction[] = [
  { id: 'progress', name: '汇报进展', prompt: '请整理当前工作的进展、剩余事项和阻塞原因。' },
  { id: 'review', name: '核对交付', prompt: '请根据任务验收标准核对交付结果，逐项列出证据和待处理问题。' },
  { id: 'summary', name: '生成交付摘要', prompt: '请总结本次任务的修改、验证结果及相关文件路径。' },
]

export function WorkPromptActions({ workspaceId, canRun, onRun, notify }: {
  workspaceId: string; canRun: boolean; onRun: (prompt: string) => void; notify?: (message: string) => void
}) {
  const [actions, setActions] = useState<WorkPromptAction[]>([])
  const [editing, setEditing] = useState<WorkPromptAction>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let current = true
    void pocket.workPromptActions({ workspaceId }).then((items) => { if (current) setActions(items) }).catch((error) => notify?.(errorText(error)))
    return () => { current = false }
  }, [workspaceId])
  async function persist(action: WorkPromptAction, remove = false) {
    setBusy(true)
    try {
      setActions(await pocket.workPromptActions({ workspaceId, action, remove }))
      setEditing(undefined)
    } catch (error) { notify?.(errorText(error)) }
    finally { setBusy(false) }
  }
  return <>
    <select aria-label="任务快捷动作" value="" onChange={(event) => {
      if (event.target.value === 'add') setEditing({ id: crypto.randomUUID(), name: '', prompt: '' })
      else if (event.target.value.startsWith('edit:')) setEditing(actions.find(({ id }) => id === event.target.value.slice(5)))
      else {
        const action = [...defaults, ...actions].find(({ id }) => id === event.target.value)
        if (action) onRun(action.prompt)
      }
    }}>
      <option value="">快捷动作</option>{[...defaults, ...actions].map(({ id, name }) => <option key={id} value={id} disabled={!canRun}>{name}</option>)}
      <option value="add">新增快捷动作…</option>{actions.map(({ id, name }) => <option key={'edit:' + id} value={'edit:' + id}>编辑 · {name}</option>)}
    </select>
    {editing && <Dialog title="任务快捷动作" onClose={() => { if (!busy) setEditing(undefined) }}>
      <form className="form-stack" onSubmit={(event) => { event.preventDefault(); void persist(editing) }}>
        <label>动作名称<input autoFocus required maxLength={80} value={editing.name} onChange={(event) => setEditing({ ...editing, name: event.target.value })} /></label>
        <label>提示词<textarea required rows={5} maxLength={12000} value={editing.prompt} onChange={(event) => setEditing({ ...editing, prompt: event.target.value })} /></label>
        <div className="form-actions">
          {actions.some(({ id }) => id === editing.id) && <button className="button secondary" type="button" disabled={busy} onClick={() => void persist(editing, true)}>移除动作</button>}
          <button className="button primary" disabled={busy}>保存</button>
        </div>
      </form>
    </Dialog>}
  </>
}
