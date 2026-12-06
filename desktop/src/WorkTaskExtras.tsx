import { useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, ClipboardList, Copy, FileText, History, Image, Link, Plus, Trash2 } from 'lucide-react'
import { pocket, type ArtifactSource, type HostProfile, type LocalProject, type WorkItem, type WorkStatus } from './desktop'
import { artifactKey, artifactName, artifactSources, createArtifactSource, prefetchArtifacts } from './sessionArtifacts'
import { workDate } from './workDates'
import { artifactFileName, deliveryDisplayPath } from './artifactPaths'
import { artifactContextTrigger, type ArtifactContextEvent } from './ArtifactContextMenu'

interface TaskOpen {
  onOpenThread: (id: string, hostId: string, directory: string) => void
}

const eventLabels: Record<string, string> = {
  created: '创建任务', status: '状态变更', assignment: '执行者变更', edit: '编辑任务',
  handoff: '执行者交接', attempt: 'Codex 执行', note: '补充说明', stage: '进入项目阶段',
}
const attemptLabels: Record<string, string> = { running: '执行中', succeeded: '执行成功', failed: '执行失败', canceled: '执行已取消', interrupted: '执行中断' }

export function WorkTimeline({ item, statuses, onOpenThread }: TaskOpen & { item: WorkItem; statuses: Record<WorkStatus, string> }) {
  const timeline = (item.events || []).map((event) => ({
    id: event.id, at: event.at, label: eventLabels[event.kind] || '任务更新',
    detail: event.text || [event.fromStatus && statuses[event.fromStatus], event.toStatus && statuses[event.toStatus]].filter(Boolean).join(' → '),
    thread: undefined as { id: string; host: string; directory: string } | undefined,
  }))
  if (!item.events?.some(({ kind }) => kind === 'created')) {
    timeline.push({ id: 'legacy-created', at: item.createdAt, label: '创建任务', detail: '', thread: undefined })
  }
  if (!item.events?.length && item.completedAt) {
    timeline.push({ id: 'legacy-done', at: item.completedAt, label: '任务完成', detail: '', thread: undefined })
  }
  for (const attempt of item.attempts || []) {
    timeline.push({ id: 'attempt:' + attempt.id, at: attempt.finishedAt || attempt.startedAt,
      label: attemptLabels[attempt.status] || '执行记录', detail: attempt.error || '',
      thread: attempt.sessionId ? { id: attempt.sessionId, host: attempt.hostId || item.sessionHostId || item.hostId || 'local', directory: attempt.directory || item.directory || '' } : undefined,
    })
  }
  for (const handoff of item.handoffs || []) {
    if (item.events?.some((event) => event.kind === 'handoff' && Math.abs(event.at - handoff.at) < 1000)) continue
    timeline.push({ id: 'handoff:' + handoff.at + ':' + handoff.agentId, at: handoff.at, label: '交接给' + (handoff.agentName || '智能体'), detail: handoff.note || '', thread: undefined })
  }
  return <section className="work-detail-section">
    <h3><History size={15} /> 活动时间线</h3>
    <ol className="work-timeline">{timeline.sort((a, b) => b.at - a.at).map(({ id, at, label, detail, thread }) => <li key={id}>
      <span className="work-timeline-dot" />
      <div><strong>{label}</strong>{detail && detail !== label && <p>{detail}</p>}</div>
      <time dateTime={new Date(at).toISOString()}>{workDate(at, true)}</time>
      {thread && <button className="icon-button" aria-label="打开活动会话" title="打开活动会话" onClick={() => onOpenThread(thread.id, thread.host, thread.directory)}><ArrowUpRight size={14} /></button>}
    </li>)}</ol>
  </section>
}

type Delivery = NonNullable<WorkItem['deliverables']>[number]
export interface WorkArtifact { key: string; label: string; path: string; source?: ArtifactSource; reference?: Delivery }

export function useWorkArtifacts(item: WorkItem | undefined, project: LocalProject | undefined, hosts: readonly HostProfile[]) {
  const list = useMemo(() => {
    if (!item) return []
    const byKey = new Map<string, WorkArtifact>()
    function scope(hostId?: string, directory?: string, id?: string) {
      const cacheHost = hostId || item?.sessionHostId || item?.hostId || project?.hostId || 'local'
      const host = hosts.find((profile) => profile.id === cacheHost)
      if (!host) return
      return { cacheHost, host: host.alias || undefined, cwd: directory || item?.directory || project?.directory || host.cwd, id }
    }
    function add(source: ArtifactSource, label?: string, reference?: Delivery) {
      const key = artifactKey(source) + (reference?.version ? ':' + reference.version : '')
      if (!byKey.has(key)) byKey.set(key, { key, label: label || artifactName(source), path: source.path, source, reference })
    }
    for (const reference of item.deliverables || []) {
      const target = scope(reference.hostId, reference.directory, reference.sessionId || item.sessionId)
      const source = target && createArtifactSource(reference.path, target)
      if (source) add(source, reference.label, reference)
      else {
        const cwd = reference.directory || target?.cwd || item.directory || project?.directory || ''
        const path = deliveryDisplayPath(reference.path, cwd, target?.host)
        const key = JSON.stringify([reference.hostId || item.hostId || 'local', path, reference.version || ''])
        byKey.set(key, { key, path, reference, label: reference.label || artifactFileName(path, target?.host) })
      }
    }
    const taskScope = scope(undefined, undefined, item.sessionId)
    if (taskScope && item.summary) for (const source of artifactSources(item.summary, taskScope)) add(source)
    for (const attempt of item.attempts || []) {
      const target = scope(attempt.hostId, attempt.directory, attempt.sessionId)
      if (target && attempt.summary) for (const source of artifactSources(attempt.summary, target)) add(source)
    }
    return [...byKey.values()]
  }, [hosts, item, project])
  const sources = useMemo(() => list.flatMap(({ source }) => source ? [source] : []), [list])
  const key = JSON.stringify(sources.map(artifactKey))
  useEffect(() => {
    let current = true
    void prefetchArtifacts(sources, () => current)
    return () => { current = false }
  }, [key])
  return list
}

export function WorkDeliverables({ artifacts, canOpenImages, onOpen, onFileContextMenu, onAdd, onRemove, notify, onSource, sourceChat }: {
  artifacts: readonly WorkArtifact[]
  canOpenImages: boolean
  onOpen: (source: ArtifactSource) => void
  onFileContextMenu?: (source: ArtifactSource, event: ArtifactContextEvent) => void
  onAdd?: (path: string, label: string, options: { version: string; snapshot: boolean; messageId?: string }) => Promise<boolean>
  onSource?: (reference: Delivery) => void
  sourceChat?: { id: string; host?: string }
  onRemove?: (reference: Delivery) => void
  notify: (message: string) => void
}) {
  const [adding, setAdding] = useState(false)
  const [path, setPath] = useState('')
  const [label, setLabel] = useState('')
  const [version, setVersion] = useState('')
  const [capture, setCapture] = useState(false)
  const [message, setMessage] = useState('')
  const [candidates, setCandidates] = useState<{ sessionId: string; host?: string; messages: { id: string; text: string }[] }>()
  const [compare, setCompare] = useState<string[]>([])
  const selected = compare.flatMap((id) => artifacts.filter((artifact) => artifact.key === id && artifact.reference?.snapshot !== undefined))
  const [saving, setSaving] = useState(false)
  const sessionId = sourceChat?.id
  const host = sourceChat?.host
  const messages = candidates && candidates.sessionId === sessionId && candidates.host === host ? candidates.messages : []
  useEffect(() => {
    if (!adding || !sessionId) return
    let current = true
    void pocket.readThread({ id: sessionId, host, limit: 40 }).then(({ messages }) => {
      if (!current) return
      setCandidates({ sessionId, host, messages: messages.filter(({ role }) => role !== 'activity') })
      setMessage(id => messages.some(entry => entry.id === id && entry.role !== 'activity') ? id : '')
    }).catch(() => {})
    return () => { current = false }
  }, [adding, host, sessionId])
  return <section className="work-detail-section" data-work-section="deliveries" tabIndex={-1}>
    <div className="work-section-head"><h3><ClipboardList size={15} /> 交付文件</h3>
      {onAdd && <button type="button" className="button secondary compact" onClick={() => setAdding(!adding)}>{adding ? '取消' : <><Plus size={14} />添加文件引用</>}</button>}
    </div>
    {adding && onAdd && <form className="form-stack work-delivery-form" onSubmit={(event) => {
      event.preventDefault()
      if (!path.trim() || saving) return
      setSaving(true)
      void onAdd(path.trim(), label.trim(), { version: version.trim(), snapshot: capture,
        messageId: messages.some(({ id }) => id === message) ? message : undefined }).then((saved) => {
        if (saved) { setPath(''); setLabel(''); setVersion(''); setCapture(false); setMessage(''); setAdding(false) }
      }).finally(() => setSaving(false))
    }}>
      <label>文件路径<input value={path} onChange={(event) => setPath(event.target.value)} required placeholder="绝对路径或相对执行目录" /></label>
      <label>显示名称<input value={label} onChange={(event) => setLabel(event.target.value)} placeholder="沿用文件名" /></label>
      <label>版本名称<input value={version} maxLength={120} onChange={(event) => setVersion(event.target.value)} placeholder="例如验收稿 v2" /></label>
      <label className="work-toggle"><input type="checkbox" checked={capture} onChange={(event) => setCapture(event.target.checked)} />保存文本快照</label>
      {!!messages.length && <label>来源消息<select value={message} onChange={(event) => setMessage(event.target.value)}>
        <option value="">不选择</option>{messages.map(({ id, text }) => <option key={id} value={id}>{text.replace(/\s+/g, ' ').slice(0, 100) || id}</option>)}
      </select></label>}
      <button className="button secondary compact" disabled={saving}><Link size={14} />保存引用</button>
    </form>}
    {artifacts.length ? <div className="work-delivery-list">{artifacts.map(({ key, source, label: name, path, reference }) => <div key={key}>
      {source ? <button type="button" className="work-linked-task" disabled={source.kind === 'image' && !canOpenImages} title={source.path}
        {...artifactContextTrigger(event => onFileContextMenu?.(source, event))} onClick={() => onOpen(source)}>
        {source.kind === 'image' ? <Image size={15} /> : <FileText size={15} />}<span>{name}{reference?.version && ' · ' + reference.version}</span><ArrowUpRight size={14} />
      </button> : <>
        <div className="work-delivery-path"><FileText size={15} /><span>{name}{reference?.version && ' · ' + reference.version}<code>{path}</code></span></div>
        <button type="button" className="icon-button" title="复制文件路径" aria-label={'复制文件路径 ' + name}
          onClick={() => void pocket.copyText(path).catch(() => notify('复制失败，可直接选择文件路径复制。'))}><Copy size={14} /></button>
      </>}
      {reference?.sessionId && onSource && <button type="button" className="button secondary compact"
        title={reference.messageId ? '消息 ' + reference.messageId : '来源会话'} onClick={() => onSource(reference)}>来源</button>}
      {reference?.snapshot !== undefined && <label><input type="checkbox" checked={compare.includes(key)}
        onChange={(event) => setCompare(event.target.checked ? [...compare.slice(-1), key] : compare.filter((id) => id !== key))} />比较</label>}
      {reference && onRemove && <button type="button" className="icon-button" title="移除引用" aria-label={'移除引用 ' + name} onClick={() => onRemove(reference)}><Trash2 size={14} /></button>}
    </div>)}</div> : <p>暂无交付文件。</p>}
    {!!selected.length && <section className="work-delivery-compare" aria-label="交付快照对照">{selected.map(({ key, label, reference }) => <div key={key}>
      <h4>{label}{reference?.version && ' · ' + reference.version}</h4><pre>{reference?.snapshot}</pre>
    </div>)}</section>}
  </section>
}
