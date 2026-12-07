import { taskCode } from './taskCodes'
import { useEffect, useMemo, useState } from 'react'
import { BookOpen, ChevronRight, ClipboardList, Ellipsis, FileText, Folder, History, MessageSquare, Pencil, FolderInput, Trash2, Plus, RefreshCw, Save, Search, X } from 'lucide-react'
import { KnowledgeThread } from './KnowledgeThread'
import { pocket } from './desktop'
import type { ArtifactOpenOptions, ArtifactSource, KnowledgeCatalog, KnowledgeDoc, KnowledgeNote, KnowledgePath, KnowledgeVersion, LocalProject, TeamAgent, WorkItem } from './desktop'
import { useArtifactContextMenu } from './ArtifactContextMenu'
import { Markdown } from './Sessions'
import { Dialog, errorText } from './components'
import { artifactDirectory } from './artifactPaths'
import { artifactSources, createArtifactSource, prefetchArtifacts } from './sessionArtifacts'
import './KnowledgeScreen.css'

interface Props {
  target?: KnowledgePath & {key: number}
  agents: TeamAgent[]
  onWork: (id: string) => void
  projects: LocalProject[]
  projectId?: string
  workItems: WorkItem[]
  onProject: (id: string) => void
  onSelection?: (path?: KnowledgePath) => void
  onUseInChat: (doc: KnowledgeDoc, path: KnowledgePath) => void
  onUseInTask: (doc: KnowledgeDoc, path: KnowledgePath, project: LocalProject) => void
  onOpenFile: (source: ArtifactSource, gallery: ArtifactSource[], options?: ArtifactOpenOptions) => void
}
type Entry = KnowledgeCatalog['files'][number]
interface Branch { name: string; files: Entry[]; children: Map<string, Branch> }
type KnowledgeDraft = { text: string; revision: string }
const draftFallbacks = new Map<string, KnowledgeDraft | null>()
const draftStorageKey = (key: string) => 'pocket.knowledge.draft.' + key

function readDraft(key: string): KnowledgeDraft | undefined {
  if (draftFallbacks.has(key)) return draftFallbacks.get(key) || undefined
  try {
    const value = JSON.parse(localStorage.getItem(draftStorageKey(key)) || 'null')
    if (typeof value?.text === 'string' && typeof value.revision === 'string') return value
  } catch { /* Storage can be unavailable or an old record malformed. */ }
}

function storeDraft(key: string, value?: KnowledgeDraft) {
  try {
    if (value) localStorage.setItem(draftStorageKey(key), JSON.stringify(value))
    else localStorage.removeItem(draftStorageKey(key))
    draftFallbacks.delete(key)
  } catch { draftFallbacks.set(key, value || null) }
}
const emptyCatalog: KnowledgeCatalog = { files: [], truncated: false }

function makeTree(entries: Entry[]) {
  const root: Branch = { name: '', files: [], children: new Map() }
  for (const file of entries) {
    let target = root
    for (const name of file.relative.split('/').slice(0, -1)) {
      let branch = target.children.get(name)
      if (!branch) {
        branch = { name, files: [], children: new Map() }
        target.children.set(name, branch)
      }
      target = branch
    }
    target.files.push(file)
  }
  return root
}

const fileMime = 'application/x-pocket-knowledge-file'
function FileTree({ branch, selected, onOpen, prefix = '', onMove }: {
  branch: Branch; selected?: string; onOpen: (relative: string) => void
  prefix?: string; onMove: (source: string, destination: string) => void
}) {
  return <div className="knowledge-tree-list">
    {[...branch.children.values()].map((child) => <details key={child.name} open>
      <summary onDragOver={e => { if (e.dataTransfer.types.includes(fileMime)) e.preventDefault() }}
        onDrop={e => {
          const source = e.dataTransfer.getData(fileMime)
          if (!source) return
          e.preventDefault()
          onMove(source, prefix + child.name + '/' + source.split('/').at(-1))
        }}><ChevronRight size={12} /><Folder size={14} />{child.name}</summary>
      <FileTree branch={child} selected={selected} onOpen={onOpen} prefix={prefix + child.name + '/'} onMove={onMove} />
    </details>)}
    {branch.files.map((entry) => <button key={entry.relative} aria-current={entry.relative === selected}
      draggable onDragStart={e => { e.dataTransfer.setData(fileMime, entry.relative); e.dataTransfer.effectAllowed = 'move' }}
      title={entry.relative} onClick={() => onOpen(entry.relative)}>
      <FileText size={14} /><span>{entry.relative.split('/').at(-1)}{entry.snippet && <small>{entry.snippet}</small>}</span>
    </button>)}
  </div>
}

function VersionDiff({ old, current }: { old: string; current: string }) {
  const before = old.split('\n')
  const after = current.split('\n')
  let start = 0
  while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++
  if (start === before.length && start === after.length) return <p className="knowledge-note">与当前版本相同</p>
  let tail = 0
  while (tail < Math.min(before.length, after.length) - start && before[before.length - tail - 1] === after[after.length - tail - 1]) tail++
  return <div className="knowledge-diff">
    {([{ lines: before, label: '所选版本', kind: 'old' }, { lines: after, label: '当前版本', kind: 'new' }]).map(({ lines, label, kind }) => <section key={kind}>
      <h4>{label}</h4>
      <pre>{(() => {
        const first = Math.max(0, start - 3)
        const last = lines.length - Math.max(0, tail - 3)
        const range = (from: number, to: number) => lines.slice(from, to).map((line, index) => {
          const number = from + index
          return <div key={number} className={number >= start && number < lines.length - tail ? kind : ''}><small>{number + 1}</small>{line || ' '}</div>
        })
        if (last - first <= 240) return range(first, last)
        return <>{range(first, first + 120)}<div className="knowledge-note">… 省略 {last - first - 240} 行 …</div>{range(last - 120, last)}</>
      })()}</pre>
    </section>)}
  </div>
}

export function KnowledgeScreen({ target, agents, onWork, projects, projectId, workItems, onProject, onSelection, onUseInChat, onUseInTask, onOpenFile }: Props) {
  const project = projects.find(({ id }) => id === projectId) || projects[0]
  const [location, setLocation] = useState('library')
  const [query, setQuery] = useState('')
  const [catalogResult, setCatalogResult] = useState<{ key: string; catalog?: KnowledgeCatalog; error?: string }>()
  const [relative, setRelative] = useState('')
  const [doc, setDoc] = useState<KnowledgeDoc>()
  const [draft, setDraft] = useState('')
  const [draftRevision, setDraftRevision] = useState<string>()
  const [mode, setMode] = useState<'read' | 'edit' | 'history'>('read')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [externalRevision, setExternalRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const [operation, setOperation] = useState<{ action: 'move' | 'delete'; source: KnowledgeDoc; target: string }>()
  const [notice, setNotice] = useState('')
  const [creating, setCreating] = useState(false)
  const [newPath, setNewPath] = useState('')
  const [createError, setCreateError] = useState('')
  const [versions, setVersions] = useState<KnowledgeVersion[]>([])
  const [version, setVersion] = useState<{ entry: KnowledgeVersion; text: string }>()
  const [notes, setNotes] = useState<KnowledgeNote[]>([])
  const [noteText, setNoteText] = useState('')
  const [quote, setQuote] = useState('')
  const [noting, setNoting] = useState(false)
  const [taskTarget, setTaskTarget] = useState<string>()
  const [taskError, setTaskError] = useState('')
  const [taskQuery, setTaskQuery] = useState('')
  const [attachedTaskId, setAttachedTaskId] = useState<string>()
  const [quoteDestination, setQuoteDestination] = useState<'chat' | 'task'>()

  useEffect(() => {
    if (target && target.projectId === project?.id) {
      setLocation(target.location)
      let current = true
      setRelative(target.relative)
      setMode('read')
      void pocket.locateKnowledge(target).then(path => { if (current) setRelative(path.relative) }).catch(cause => { if (current) setError(errorText(cause)) })
      return () => { current = false }
    }
  }, [target, project?.id])

  const selectedLocation = location === 'main' && !project?.directory || location.startsWith('alt:') &&
    !project?.environments?.[Number(location.slice(4))] ? 'library' : location
  const scope = useMemo(() => ({ projectId: project?.id || '', location: selectedLocation }), [project?.id, selectedLocation])
  const documentPath = useMemo<KnowledgePath>(() => ({ ...scope, relative }), [scope, relative])
  useEffect(() => { onSelection?.(scope.projectId ? documentPath : undefined) }, [onSelection, scope.projectId, documentPath])
  useEffect(() => pocket.onKnowledgeChanged(change => {
    if (change.projectId !== scope.projectId || change.location !== scope.location) return
    setRefresh(value => value + 1)
    if (change.relative !== relative) return
    if (change.target) setRelative(change.target)
    else setExternalRevision(value => value + 1)
  }), [scope, relative])
  const draftKey = JSON.stringify(documentPath)
  const catalogKey = JSON.stringify([scope.projectId, scope.location, query, refresh])
  const matchingCatalog = catalogResult?.key === catalogKey ? catalogResult : undefined
  const catalog = matchingCatalog?.catalog || emptyCatalog
  const tree = useMemo(() => makeTree(catalog.files), [catalog])
  const projectTasks = workItems.filter((item) => item.projectId === project?.id)
  const taskTerm = taskQuery.trim().toLocaleLowerCase()
  const matchedTasks = projectTasks.filter((item) => (taskCode(item) + ' ' + (item.legacyTaskCode || '') + ' ' + item.title).toLocaleLowerCase().includes(taskTerm))
  const changed = !!doc && draft !== doc.text
  const sourceScope = useMemo(() => doc && ({ host: doc.host, cwd: artifactDirectory(doc.absolute, doc.host) || doc.directory, cacheHost: doc.hostId }), [doc])
  const previewText = changed ? draft : doc?.text
  const related = useMemo(() => previewText && sourceScope ? artifactSources(previewText, sourceScope) : [], [previewText, sourceScope])
  const resolveFile = (reference: string) => sourceScope && createArtifactSource(reference, sourceScope)
  const openFile = (source: ArtifactSource, options?: ArtifactOpenOptions) =>
    onOpenFile(source, related.filter((entry) => entry.kind === 'image'), options)
  const fileActions = useArtifactContextMenu({
    resolve: resolveFile, open: openFile, onError: setError,
  })
  const documentSource: ArtifactSource | undefined = doc && sourceScope && { ...sourceScope, path: doc.absolute, kind: 'markdown' }

  useEffect(() => {
    if (!scope.projectId) return
    let current = true
    const timer = window.setTimeout(() => {
      void pocket.listKnowledge({ ...scope, query }).then((result) => { if (current) setCatalogResult({ key: catalogKey, catalog: result }) })
        .catch((value) => { if (current) setCatalogResult({ key: catalogKey, error: errorText(value) }) })
    }, query.trim() ? 220 : 0)
    return () => { current = false; window.clearTimeout(timer) }
  }, [scope, query, catalogKey])

  useEffect(() => {
    setDoc(undefined)
    setError('')
    setVersions([])
    setVersion(undefined)
    setNotes([])
    setQuote('')
    setNoteText('')
    if (!scope.projectId || !relative) return
    let current = true
    setLoading(true)
    void pocket.readKnowledge(documentPath).then((result) => {
      if (!current) return
      setDoc(result)
      const pending = readDraft(draftKey)
      if (pending?.text === result.text) storeDraft(draftKey)
      setDraft(pending?.text ?? result.text)
      setDraftRevision(pending?.revision ?? result.revision)
      if (pending && pending.text !== result.text) setMode('edit')
    }).catch((value) => { if (current) setError(errorText(value)) })
      .finally(() => { if (current) setLoading(false) })
    void pocket.listKnowledgeNotes(documentPath).then((value) => { if (current) setNotes(value) })
      .catch((value) => { if (current) setError(errorText(value)) })
    return () => { current = false }
  }, [scope, relative, documentPath, draftKey, externalRevision])

  useEffect(() => {
    if (mode !== 'history' || !doc) return
    let current = true
    const revision = doc.revision
    void pocket.listKnowledgeVersions(documentPath).then((value) => {
      if (current) setVersions(value.filter((entry) => entry.kind !== 'app' || entry.id !== revision))
    }).catch((value) => { if (current) setError(errorText(value)) })
    return () => { current = false }
  }, [mode, documentPath, doc])

  useEffect(() => { if (related.length) void prefetchArtifacts(related) }, [related])

  function openDocument(path: string) {
    setRelative(path)
    setMode('read')
    setNoting(false)
  }

  function changeScope(action: () => void) {
    action()
    setQuery('')
    setCatalogResult(undefined)
    setRelative('')
    setMode('read')
  }

  function edit(text: string) {
    setDraft(text)
    if (text === doc?.text) storeDraft(draftKey)
    else if (doc) storeDraft(draftKey, { text, revision: draftRevision || doc.revision })
    if (doc && text === doc.text) setDraftRevision(doc.revision)
  }

  async function save() {
    if (saving || !doc) return
    setSaving(true)
    setError('')
    try {
      const result = await pocket.saveKnowledge({ ...documentPath, text: draft, revision: draftRevision || doc.revision })
      setDoc(result)
      setDraftRevision(result.revision)
      if (readDraft(draftKey)?.text === draft) storeDraft(draftKey)
      setMode('read')
      return result
    } catch (value) { setError(errorText(value)) }
    finally { setSaving(false) }
  }

  async function reload() {
    if (saving) return
    setRefresh((value) => value + 1)
    if (!relative || !project) return
    setError('')
    try {
      const result = await pocket.readKnowledge(documentPath)
      setDoc(result)
      const pending = readDraft(draftKey)
      setDraft(pending?.text ?? result.text)
      setDraftRevision(pending?.revision ?? result.revision)
    } catch (value) { setError(errorText(value)) }
  }

  async function create() {
    if (!newPath.trim() || saving) return
    setSaving(true)
    setCreateError('')
    const next = newPath.trim()
    try {
      await pocket.saveKnowledge({ ...scope, relative: /\.(?:md|markdown)$/i.test(next) ? next : next + '.md', text: '', revision: null })
      setCreating(false)
      setRefresh((value) => value + 1)
      openDocument(/\.(?:md|markdown)$/i.test(next) ? next : next + '.md')
      setMode('edit')
    } catch (value) { setCreateError(errorText(value)) }
    finally { setSaving(false) }
  }

  async function organize(file: string, target: string, action: 'move' | 'delete') {
    if (saving) return
    setError('')
    if (readDraft(JSON.stringify({ ...scope, relative: file }))) {
      setError('请先保存这份资料的草稿。')
      return
    }
    try {
      const source = doc?.relative === file ? doc : await pocket.readKnowledge({ ...scope, relative: file })
      setCreateError('')
      setOperation({ source, action, target })
    } catch (cause) { setError(errorText(cause)) }
  }

  async function applyOperation() {
    if (saving || !operation) return
    const { source, action } = operation
    const target = operation.target.trim()
    setSaving(true)
    try {
      const { warnings } = await pocket.manageKnowledge({ ...scope, relative: source.relative, revision: source.revision, action, target })
      setOperation(undefined)
      if (relative === source.relative || action === 'move') openDocument(action === 'move' ? target : '')
      setRefresh(v => v + 1)
      setNotice(warnings.join(' · '))
    } catch (cause) { setCreateError(errorText(cause)) }
    finally { setSaving(false) }
  }

  async function compare(entry: KnowledgeVersion) {
    setSaving(true)
    setError('')
    try { setVersion({ entry, text: await pocket.readKnowledgeVersion({ ...documentPath, ...entry }) }) }
    catch (value) { setError(errorText(value)) }
    finally { setSaving(false) }
  }

  async function addNote() {
    if (!doc || !noteText.trim() || saving) return
    setSaving(true)
    setError('')
    try {
      const note = await pocket.addKnowledgeNote({ ...documentPath, revision: doc.revision, quote, text: noteText.trim() })
      setNotes((prior) => [...prior, note])
      setNoteText('')
      setQuote('')
      setNoting(false)
    } catch (value) { setError(errorText(value)) }
    finally { setSaving(false) }
  }

  function useDocument(destination: 'chat' | 'task', source: KnowledgeDoc) {
    setQuoteDestination(undefined)
    if (destination === 'chat') {
      onUseInChat(source, documentPath)
    } else {
      setTaskError('')
      setTaskQuery('')
      setAttachedTaskId(undefined)
      setTaskTarget('')
    }
  }

  function requestReference(destination: 'chat' | 'task') {
    if (!doc || saving) return
    if (changed) setQuoteDestination(destination)
    else useDocument(destination, doc)
  }

  async function saveAndReference() {
    if (!quoteDestination) return
    const saved = await save()
    if (saved) useDocument(quoteDestination, saved)
  }

  async function attachToTask() {
    if (!doc || !taskTarget || saving) return
    setTaskError('')
    setSaving(true)
    try {
      const current = (await pocket.loadWork()).items.find((item) => item.id === taskTarget && item.projectId === project?.id)
      if (!current) throw new Error('找不到所选任务。')
      const references = current.deliverables || []
      const exists = references.some((item) => item.path === doc.absolute && (item.hostId || current.hostId) === doc.hostId)
      if (!exists) {
        await pocket.saveWorkItem({ id: current.id, title: current.title, workspaceId: current.workspaceId, deliverables: [
          ...references, { path: doc.absolute, hostId: doc.hostId, label: doc.relative, directory: doc.directory },
        ] })
      }
      setAttachedTaskId(current.id)
    } catch (value) { setTaskError(errorText(value)) }
    finally { setSaving(false) }
  }

  if (!project) return <div className="center-state"><BookOpen size={24} /><h3>先创建一个项目</h3><p>在「工作」的项目列表中添加项目后即可保存资料。</p></div>
  return <div className="knowledge-screen">
    {fileActions.menu}
    <header className="knowledge-header">
      <BookOpen size={19} /><h2>项目资料</h2>
      <select aria-label="资料所属项目" value={project.id} disabled={saving} onChange={(event) => changeScope(() => {
        onProject(event.target.value)
        setLocation('library')
      })}>{projects.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select>
      <select aria-label="资料位置" value={selectedLocation} disabled={saving} onChange={(event) => changeScope(() => setLocation(event.target.value))}>
        <option value="library">本地资料库</option>
        {project.directory && <option value="main">项目目录 · {project.directory}</option>}
        {project.environments?.map((env, index) => <option key={env.hostId + ':' + env.directory} value={'alt:' + index}>{env.directory}</option>)}
      </select>
    </header>
    <div className="knowledge-content">
      <aside className="knowledge-nav" aria-label="资料目录">
        <div className="knowledge-tools">
          <label className="search-input"><Search size={14} /><input value={query} onChange={(event) => setQuery(event.target.value)}
            aria-label="搜索资料" placeholder="搜索名称或正文" /></label>
          <button className="icon-button" title="新建 Markdown" aria-label="新建 Markdown" disabled={saving}
            onClick={() => {
              setNewPath(relative.slice(0, relative.lastIndexOf('/') + 1))
              setCreateError('')
              setCreating(true)
            }}><Plus size={17} /></button>
          <button className="icon-button" title="刷新资料" aria-label="刷新资料" disabled={saving} onClick={() => void reload()}><RefreshCw size={15} /></button>
        </div>
        <div className="knowledge-tree">
          {!matchingCatalog ? <p className="knowledge-note" role="status">{query.trim() ? '正在搜索资料…' : '正在读取目录…'}</p> :
          matchingCatalog.error ? <p className="knowledge-error" role="alert">{matchingCatalog.error}</p> : catalog.files.length ?
            <FileTree branch={tree} onMove={(source,target) => void organize(source,target,'move')} selected={relative} onOpen={(path) => { if (!saving) openDocument(path) }} /> :
            <p className="knowledge-note">{query ? '没有匹配资料' : '暂无 Markdown 文件'}</p>}
          {catalog.truncated && <p className="knowledge-note">目录较大，当前仅索引部分文件</p>}
        </div>
      </aside>
      <section className="knowledge-detail">
        {relative && <header className="knowledge-title"><FileText size={17} /><h3 title={relative}>{relative}</h3>
          {changed && <small>草稿</small>}
          {doc && <div className="knowledge-actions">
            {documentSource && <button type="button" className="icon-button" title="文件操作" aria-label="文件操作" aria-haspopup="menu"
              onClick={event => fileActions.showSourceMenu(documentSource, event)}><Ellipsis size={16} /></button>}
            <button className="icon-button" title="移动或重命名" aria-label="移动或重命名" disabled={saving} onClick={() => void organize(relative, relative, 'move')}><FolderInput size={16} /></button>
            <button className="icon-button" title="删除资料" aria-label="删除资料" disabled={saving} onClick={() => void organize(relative, '', 'delete')}><Trash2 size={16} /></button>
            <button className="icon-button" title="引用到会话" aria-label="引用到会话" disabled={saving} onClick={() => requestReference('chat')}><MessageSquare size={16} /></button>
            <button className="icon-button" title="引用到任务" aria-label="引用到任务" disabled={saving} onClick={() => requestReference('task')}><ClipboardList size={16} /></button>
            <button className="icon-button" title="版本历史" aria-label="版本历史" aria-pressed={mode === 'history'} disabled={saving}
              onClick={() => { setMode(mode === 'history' ? 'read' : 'history'); setVersion(undefined) }}><History size={17} /></button>
            <button className="icon-button" title={mode === 'edit' ? '预览 Markdown' : '编辑 Markdown'} aria-label={mode === 'edit' ? '预览 Markdown' : '编辑 Markdown'}
              disabled={saving} onClick={() => setMode(mode === 'edit' ? 'read' : 'edit')}>{mode === 'edit' ? <BookOpen size={16} /> : <Pencil size={16} />}</button>
            {changed && <small className="knowledge-draft-status" role="status">未保存</small>}
            <button className="button primary compact" disabled={!changed || saving} onClick={() => void save()}><Save size={14} />保存</button>
          </div>}
        </header>}
        {notice && <p className="knowledge-note" role="status">{notice}</p>}
        {error && <p className="knowledge-error" role="alert">{error}</p>}
        {doc && changed && draftRevision !== doc.revision && <div className="knowledge-conflict">
          <p role="status">磁盘版本已更新，草稿仍在。可以对照两份内容后继续编辑。</p>
          <VersionDiff old={draft} current={doc.text} />
          <button className="button secondary compact" onClick={() => {
            storeDraft(draftKey, { text: draft, revision: doc.revision })
            setDraftRevision(doc.revision)
            setError('')
            setMode('edit')
          }}>用草稿继续编辑</button>
          <button className="button secondary compact" onClick={() => { edit(doc.text); setError('') }}>采用磁盘版本</button>
        </div>}
        {!relative ? <div className="center-state"><BookOpen size={23} /><p>选择一个文件，或新建 Markdown</p></div> :
          loading ? <div className="center-state">正在读取资料…</div> : !doc ? null : mode === 'history' ? <div className="knowledge-history">
            <nav aria-label="历史版本">{versions.length ? versions.map((entry) => <button key={entry.kind + ':' + entry.id}
              className={'nav-item' + (version?.entry.id === entry.id ? ' active-sub' : '')} disabled={saving} onClick={() => void compare(entry)}>
              <History size={14} /><span>{entry.kind === 'git' ? 'Git · ' + entry.id.slice(0, 7) : '资料库版本'}<small>{entry.label || new Date(entry.at).toLocaleString()}</small></span>
            </button>) : <p className="knowledge-note">暂无早期版本</p>}</nav>
            <div>{version ? <><VersionDiff old={version.text} current={doc.text} />
              <button className="button secondary compact" disabled={saving} onClick={() => { edit(version.text); setMode('edit') }}>载入旧版到编辑器</button></> :
              <p className="knowledge-note">选择版本查看差异</p>}</div>
          </div> : mode === 'edit' ? <textarea className="knowledge-editor" aria-label="Markdown 正文" value={draft} disabled={saving} onChange={(event) => edit(event.target.value)}
            onSelect={(event) => { if (!changed) setQuote(doc.text.slice(event.currentTarget.selectionStart, event.currentTarget.selectionEnd).slice(0, 1000)) }}
            onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') { event.preventDefault(); if (changed) void save() } }} /> :
            <article className="knowledge-preview session-message-body" onMouseUp={() => {
              if (!changed) setQuote(window.getSelection()?.toString().slice(0, 1000) || '')
            }}>
              <Markdown text={previewText || ''} openFile={(reference) => {
                const source = resolveFile(reference)
                if (source) openFile(source)
              }} onFileContextMenu={fileActions.showMenu} />
            </article>}
        {doc && mode !== 'history' && <details className="knowledge-notes" key={draftKey}>
          <summary>批注 {notes.length || ''}</summary>
          {[...notes].sort((a, b) => b.at - a.at).map(note => <KnowledgeThread key={note.id}
            note={note} path={documentPath} revision={doc.revision} onWork={onWork}
            agents={agents.filter(agent => !agent.archivedAt && agent.workspaceId === project.workspaceId && (!agent.projectId || agent.projectId === project.id))}
            onChange={value => setNotes(prior => prior.map(entry => entry.id === value.id ? value : entry))} />)}
          {!noting ? <button className="button secondary compact" disabled={saving || changed} onClick={() => setNoting(true)}><Plus size={14} />新建批注</button> :
            <form onSubmit={(event) => { event.preventDefault(); void addNote() }}>
              {quote && <blockquote>{quote} <button type="button" className="icon-button" aria-label="清除选段" onClick={() => setQuote('')}><X size={13} /></button></blockquote>}
              <textarea aria-label="批注内容" value={noteText} onChange={(event) => setNoteText(event.target.value)} rows={2} autoFocus />
              <div className="form-actions"><button type="button" className="button secondary compact" onClick={() => setNoting(false)}>取消</button>
                <button className="button primary compact" disabled={saving || !noteText.trim()}>保存批注</button></div>
            </form>}
        </details>}
      </section>
    </div>
    {operation && <Dialog title={operation.action === 'move' ? '移动或重命名资料' : '删除资料'} onClose={() => { if (!saving) setOperation(undefined) }}>
      <form className="form" onSubmit={e => { e.preventDefault(); void applyOperation() }}>
        {operation.action === 'move' ? <label>新的相对路径<input autoFocus required value={operation.target}
          onChange={e => setOperation({ ...operation, target:e.target.value })} /></label> : <p>确定删除「{operation.source.relative}」？</p>}
        {createError && <p className="knowledge-error" role="alert">{createError}</p>}
        <div className="form-actions"><button type="button" className="button secondary" disabled={saving} onClick={() => setOperation(undefined)}>取消</button>
          <button className="button primary" disabled={saving || (operation.action === 'move' && (!operation.target.trim() || operation.target.trim() === operation.source.relative))}>
            {operation.action === 'move' ? '移动并更新引用' : '删除资料'}</button></div>
      </form></Dialog>}
    {creating && <Dialog title="新建 Markdown" onClose={() => { if (!saving) setCreating(false) }}><form className="form"
      onSubmit={(event) => { event.preventDefault(); void create() }}>
      <label>资料路径<input value={newPath} onChange={(event) => setNewPath(event.target.value)} placeholder="例如 交接/上下文.md" autoFocus required /></label>
      {createError && <p className="knowledge-error" role="alert">{createError}</p>}
      <div className="form-actions"><button className="button primary" disabled={saving || !newPath.trim()}>创建</button></div>
    </form></Dialog>}
    {quoteDestination && doc && <Dialog title="引用资料" onClose={() => { if (!saving) setQuoteDestination(undefined) }}>
      <div className="form-stack">
        <p>「{doc.relative}」有未保存的更改。请选择要引用的版本。</p>
        {error && <p className="knowledge-error" role="alert">{error}</p>}
        <div className="form-actions">
          <button type="button" className="button secondary" disabled={saving} onClick={() => useDocument(quoteDestination, doc)}>引用已保存版本</button>
          <button type="button" className="button primary" disabled={saving} onClick={() => void saveAndReference()}>保存后引用</button>
        </div>
      </div>
    </Dialog>}
    {taskTarget !== undefined && doc && <Dialog title="引用到任务" onClose={() => { if (!saving) setTaskTarget(undefined) }}><form className="form"
      onSubmit={(event) => { event.preventDefault(); void attachToTask() }}>
      {!attachedTaskId && <>
        <label>搜索项目任务<input type="search" autoFocus value={taskQuery} disabled={saving || !projectTasks.length}
          placeholder="任务编号或标题" onChange={(event) => { setTaskQuery(event.target.value); setTaskTarget('') }} /></label>
        <label>已有任务<select value={taskTarget} onChange={(event) => setTaskTarget(event.target.value)} disabled={saving || !matchedTasks.length}>
          <option value="">{matchedTasks.length ? '选择任务…' : projectTasks.length ? '没有匹配任务' : '此项目暂无任务'}</option>
          {matchedTasks.map((item) => <option key={item.id} value={item.id}>{taskCode(item)} · {item.title}</option>)}
        </select></label>
      </>}
      {taskError && <p className="knowledge-error" role="alert">{taskError}</p>}
      <div className="form-actions">
        {attachedTaskId ? <>
          <button type="button" className="button secondary" onClick={() => setTaskTarget(undefined)}>完成</button>
          <button type="button" className="button primary" onClick={() => { setTaskTarget(undefined); onWork(attachedTaskId) }}>打开任务</button>
        </> : <>
          <button type="button" className="button secondary" disabled={saving} onClick={() => { setTaskTarget(undefined); onUseInTask(doc, documentPath, project) }}>新建任务</button>
          <button className="button primary" disabled={saving || !taskTarget}>添加引用</button>
        </>}
      </div>
    </form></Dialog>}
  </div>
}
