import { taskCode } from './taskCodes'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, BookOpen, ChevronDown, ChevronRight, ClipboardList, Ellipsis, EyeOff, File, FileText, Folder, History, ListFilter, MessageSquare, Pencil, FolderInput, Trash2, Plus, RefreshCw, Save, Search, X } from 'lucide-react'
import { KnowledgeThread } from './KnowledgeThread'
import { pocket } from './desktop'
import type { ArtifactOpenOptions, ArtifactSource, KnowledgeCatalog, KnowledgeDoc, KnowledgeNote, KnowledgePath, KnowledgeRange, KnowledgeRangeChange, KnowledgeRule, KnowledgeVersion, LocalProject, TeamAgent, WorkItem } from './desktop'
import { useArtifactContextMenu } from './ArtifactContextMenu'
import { Markdown } from './Sessions'
import { Dialog, errorText } from './components'
import { artifactDirectory } from './artifactPaths'
import { artifactSources, createArtifactSource, prefetchArtifacts } from './sessionArtifacts'
import { knowledgeBacklinks, knowledgeHref, openKnowledgeEvent, resolveChatHref, resolveKnowledgeHref, type ChatLinkTarget } from './knowledgeReference'
import { anchorSlug, knowledgeHeadings, markdownBlocks, markdownLinkTargets, outlineSections, relativeKnowledgeFile } from './knowledgeMarkdown'
import { QuickFilePreview } from './QuickFilePreview'
import './KnowledgeScreen.css'

interface Props {
  workspaceId: string
  target?: KnowledgePath & {key: number}
  agents: TeamAgent[]
  onWork: (id: string) => void
  onOpenChat: (target: ChatLinkTarget) => void
  projects: LocalProject[]
  projectId?: string
  workItems: WorkItem[]
  onProject: (id: string) => void
  onSelection?: (path?: KnowledgePath) => void
  referenceHostId: string
  onUseInChat: (doc: KnowledgeDoc, path: KnowledgePath) => void
  onUseInTask: (doc: KnowledgeDoc, path: KnowledgePath, project: LocalProject) => void
  onOpenFile: (source: ArtifactSource, gallery: ArtifactSource[], options?: ArtifactOpenOptions) => void
}
type Entry = KnowledgeCatalog['files'][number]
type PersonalDocument = KnowledgePath & { label: string; source?: string; pinned?: boolean; tags: string[] }
function readPersonal(key: string): PersonalDocument[] {
  try { return JSON.parse(localStorage.getItem(key) || '[]') } catch { return [] }
}
type ViewMode = 'read' | 'edit' | 'history'
type KnowledgeView = { location: string; relative: string; query: string; mode: ViewMode }
const markdownPath = /\.(?:md|markdown)$/i
const viewStorage = (workspaceId: string, projectId: string) => 'pocket.knowledge.view.' + JSON.stringify([workspaceId, projectId])
const scrollPositions = new Map<string, number>()
const scrollSaves = new Map<string, number>()

function readView(key: string): Partial<KnowledgeView> {
  try { return JSON.parse(localStorage.getItem(key) || '{}') || {} } catch { return {} }
}

function savedScroll(key: string) {
  if (scrollPositions.has(key)) return scrollPositions.get(key) || 0
  try { return Number(localStorage.getItem(key)) || 0 } catch { return 0 }
}

function rememberScroll(key: string, top: number) {
  scrollPositions.set(key, top)
  window.clearTimeout(scrollSaves.get(key))
  scrollSaves.set(key, window.setTimeout(() => {
    scrollSaves.delete(key)
    scrollPositions.delete(key)
    try { localStorage.setItem(key, String(top)) } catch { scrollPositions.set(key, top) }
  }, 160))
}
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
function FileTree({ branch, selected, onOpen, onPreview, prefix = '', onMove }: {
  branch: Branch; selected?: string; onOpen: (relative: string, line?: number) => void; onPreview: (relative: string) => void
  prefix?: string; onMove?: (source: string, destination: string) => void
}) {
  return <div className="knowledge-tree-list">
    {[...branch.children.values()].map((child) => <details key={child.name} open>
      <summary onDragOver={e => { if (onMove && e.dataTransfer.types.includes(fileMime)) e.preventDefault() }}
        onDrop={e => {
          const source = e.dataTransfer.getData(fileMime)
          if (!source || !onMove) return
          e.preventDefault()
          onMove(source, prefix + child.name + '/' + source.split('/').at(-1))
        }}><ChevronRight size={12} /><Folder size={14} />{child.name}</summary>
      <FileTree branch={child} selected={selected} onOpen={onOpen} onPreview={onPreview} prefix={prefix + child.name + '/'} onMove={onMove} />
    </details>)}
    {branch.files.map((entry) => <button key={entry.relative} aria-current={entry.relative === selected}
      draggable={!!onMove && markdownPath.test(entry.relative)}
      onDragStart={e => { e.dataTransfer.setData(fileMime, entry.relative); e.dataTransfer.effectAllowed = 'move' }}
      title={entry.relative} onClick={() => onOpen(entry.relative, entry.line)}
      onKeyDown={event => { if (event.key === ' ' && !event.nativeEvent.isComposing) { event.preventDefault(); onPreview(entry.relative) } }}>
      {markdownPath.test(entry.relative) ? <FileText size={14} /> : <File size={14} />}
      <span>{entry.relative.split('/').at(-1)}{entry.snippet && <small>{entry.heading && entry.heading + ' · '}{entry.snippet}</small>}</span>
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

function RangeDialog({ range, isReference, initialExclude, onChange, onPreview, onClose }: {
  range: KnowledgeRange; isReference: boolean; initialExclude?: string
  onChange: (change: KnowledgeRangeChange) => Promise<void>;
  onPreview: (change: KnowledgeRangeChange) => Promise<{ rules?: KnowledgeRule[]; only?: boolean }>; onClose: () => void
}) {
  const [type, setType] = useState<'include' | 'exclude'>(initialExclude ? 'exclude' : 'include')
  const [kind, setKind] = useState<KnowledgeRule['kind']>('file')
  const [path, setPath] = useState(initialExclude || '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const [paths, setPaths] = useState('')
  const [batch, setBatch] = useState<{ change: Extract<KnowledgeRangeChange, { type: 'batch' }>; rules: KnowledgeRule[]; only: boolean }>()
  async function pickBatch() {
    setBusy(true)
    setError('')
    try {
      const filePaths = await pocket.pickKnowledgeRangePaths({ folder: kind === 'directory', directory: range.directory })
      const directory = range.directory.replace(/\/$/, '') + '/'
      if (filePaths.some(path => !path.startsWith(directory))) throw new Error('请选择当前资料位置内的文件或文件夹。')
      if (filePaths.length) {
        setPaths(current => [current, ...filePaths.map(path => (type === 'include' ? '+ ' : '- ')
          + path.slice(directory.length) + (kind === 'directory' ? '/' : ''))].filter(Boolean).join('\n'))
        setBatch(undefined)
      }
    } catch (cause) { setError(errorText(cause)) }
    finally { setBusy(false) }
  }

  async function previewBatch() {
    setBusy(true)
    setError('')
    try {
      const rules = paths.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
        const path = line.replace(/^[+-]\s*/, '')
        return { path: path.replace(/\/$/, ''), kind: path.endsWith('/') ? 'directory' : 'file',
          type: line.startsWith('-') ? 'exclude' : 'include' } as const
      })
      const change = { type: 'batch', rules } as const
      const preview = await onPreview({ ...change, preview: true })
      setBatch({ change, rules: preview.rules || [], only: !!preview.only })
    } catch (cause) { setError(errorText(cause)) }
    finally { setBusy(false) }
  }

  async function update(change: KnowledgeRangeChange) {
    setBusy(true)
    setError('')
    try {
      await onChange(change)
      if (change.type === 'include' || change.type === 'exclude') setPath('')
      if (change.type === 'batch') { setPaths(''); setBatch(undefined) }
    } catch (cause) { setError(errorText(cause)) }
    finally { setBusy(false) }
  }

  async function pick() {
    setBusy(true)
    setError('')
    try {
      const selected = await pocket.pickKnowledgeRangePath({ kind })
      if (selected) setPath(selected)
    } catch (cause) { setError(errorText(cause)) }
    finally { setBusy(false) }
  }

  return <Dialog title="资料范围" onClose={onClose}>
    <div className="knowledge-range">
      <div className="knowledge-range-location">
        <Folder size={18} /><div><strong>{range.remote ? 'SSH 目录' : '本地目录'}</strong>
          <code title={range.directory}>{range.filename ? range.directory + '/' + range.filename : range.directory}</code></div>
        {isReference && <button className="button secondary compact" disabled={busy}
          onClick={() => void update({ type: 'remove-source' })}>移除来源</button>}
      </div>
      <label className="knowledge-range-toggle"><input type="checkbox" checked={range.only} disabled={busy}
        onChange={event => void update({ type: 'only', value: event.target.checked })} />
        <span>只显示纳入的路径</span>
      </label>
      <form className="knowledge-rule-form" onSubmit={event => { event.preventDefault(); void update({ type, path, kind }) }}>
        <div className="knowledge-rule-fields">
          <label>操作<select value={type} onChange={event => setType(event.target.value === 'exclude' ? 'exclude' : 'include')}>
            <option value="include">纳入</option><option value="exclude">排除</option>
          </select></label>
          <label>类型<select value={kind} onChange={event => setKind(event.target.value === 'directory' ? 'directory' : 'file')}>
            <option value="file">文件</option><option value="directory">文件夹</option>
          </select></label>
          <label className="knowledge-rule-path">路径<input value={path} onChange={event => setPath(event.target.value)} autoFocus
            required placeholder={range.remote ? '相对路径或 SSH 绝对路径' : '相对路径或绝对路径'} /></label>
        </div>
        <div className="knowledge-range-form-actions">
          {!range.remote && <button type="button" className="button secondary compact" disabled={busy} onClick={() => void pick()}><FolderInput size={14} />选择…</button>}
          <button className="button primary compact" disabled={busy || !path.trim()}>{type === 'include' ? '纳入路径' : '排除路径'}</button>
        </div>
      </form>
      {!range.filename && <details><summary>批量加入或排除</summary>
        <label className="knowledge-rule-path">每行一个相对路径，文件夹以 / 结尾，排除项以前缀「-」标记
          <textarea rows={4} value={paths} disabled={busy} onChange={event => { setPaths(event.target.value); setBatch(undefined) }}
            placeholder={'+ 实验/\n- 实验/临时/'} />
        </label>
        {!range.remote && <button type="button" className="button secondary compact" disabled={busy}
          onClick={() => void pickBatch()}>选择多个{kind === 'directory' ? '文件夹' : '文件'}…</button>}
        <button className="button secondary compact" disabled={busy || !paths.trim()} onClick={() => void previewBatch()}>预览范围</button>
        {batch && <div className="form-stack">
          <p>{batch.only ? '仅显示纳入路径' : '默认显示路径'}。子路径的具体规则优先。</p>
          <ul>{batch.rules.map(rule => <li key={rule.kind + ':' + rule.path}>
            {rule.include ? '纳入 ' : '排除 '}{rule.path}{rule.kind === 'directory' ? '/' : ''}
          </li>)}</ul>
          <button className="button primary compact" disabled={busy} onClick={() => void update(batch.change)}>保存批量规则</button>
        </div>}
      </details>}
      {error && <p className="knowledge-error" role="alert">{error}</p>}
      {!!range.rules.length && <ul className="knowledge-range-rules" aria-label="当前路径规则">
        {range.rules.map(rule => <li key={rule.kind + ':' + rule.path}>
          <span className={rule.include ? 'included' : undefined}>{rule.include ? '纳入' : '排除'}</span>
          {rule.kind === 'directory' ? <Folder size={14} /> : <File size={14} />}<code title={rule.path}>{rule.path}</code>
          <button className="icon-button" disabled={busy} title="移除规则" aria-label={'移除规则 ' + rule.path}
            onClick={() => void update({ type: 'remove', path: rule.path, kind: rule.kind })}><X size={15} /></button>
        </li>)}
      </ul>}
    </div>
  </Dialog>
}

export function KnowledgeScreen({ workspaceId, target, agents, onWork, onOpenChat, projects, projectId, workItems, onProject, onSelection, referenceHostId, onUseInChat, onUseInTask, onOpenFile }: Props) {
  const project = projects.find(({ id }) => id === projectId) || projects[0]
  const viewKey = viewStorage(workspaceId, project?.id || '')
  const [initial] = useState(() => readView(viewKey))
  const [location, setLocation] = useState(initial.location || 'library')
  const [queryInput, setQueryInput] = useState(initial.query || '')
  const [query, setQuery] = useState(initial.query || '')
  const [catalogResult, setCatalogResult] = useState<{ key: string; catalog?: KnowledgeCatalog; error?: string }>()
  const [relative, setRelative] = useState(initial.relative || '')
  const [doc, setDoc] = useState<KnowledgeDoc>()
  const [genericFile, setGenericFile] = useState<ArtifactSource>()
  const [draft, setDraft] = useState('')
  const [draftRevision, setDraftRevision] = useState<string>()
  const [mode, setMode] = useState<ViewMode>(initial.mode || 'read')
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
  const [range, setRange] = useState<KnowledgeRange>()
  const [rangeLocation, setRangeLocation] = useState('')
  const [rangeDialog, setRangeDialog] = useState<{ exclude?: string }>()
  const personalKey = viewKey + ':personal'
  const [personal, setPersonal] = useState(() => readPersonal(personalKey))
  const [filterTag, setFilterTag] = useState('')
  const [tagDialog, setTagDialog] = useState<string>()
  const [quickFile, setQuickFile] = useState<ArtifactSource>()
  const [jump, setJump] = useState<{ relative: string; line?: number; heading?: number }>()
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [synchronize, setSynchronize] = useState(true)
  const [reference, setReference] = useState<{ sections: number[]; selection: boolean; quote: string }>()
  const [checkingLinks, setCheckingLinks] = useState(false)
  const [brokenLinks, setBrokenLinks] = useState<(ReturnType<typeof markdownLinkTargets>[number] & { replacement?: string })[]>()
  const [linkRepair, setLinkRepair] = useState<string>()
  const [importUpdate, setImportUpdate] = useState<Awaited<ReturnType<typeof pocket.refreshChatKnowledge>>>()
  const [checkingImport, setCheckingImport] = useState(false)
  const [inboundChats, setInboundChats] = useState<ChatLinkTarget[]>([])
  const [inboundReports, setInboundReports] = useState<KnowledgePath[]>([])
  const [backlinksPending, setBacklinksPending] = useState(false)
  const [showBacklinks, setShowBacklinks] = useState(false)
  const editor = useRef<HTMLTextAreaElement>(null)
  const composingSearch = useRef(false)
  const treeScroll = useRef<HTMLDivElement>(null)
  const readingScroll = useRef<HTMLElement>(null)
  const targetSeen = useRef<number>(undefined)

  useEffect(() => {
    if (target && target.projectId === project?.id && targetSeen.current !== target.key) {
      targetSeen.current = target.key
      setLocation(target.location)
      let current = true
      setRelative(target.relative)
      setJump(target)
      setQueryInput('')
      setQuery('')
      setMode('read')
      if (markdownPath.test(target.relative)) {
        void pocket.locateKnowledge(target).then(path => { if (current) { setRelative(path.relative); setJump(path) } }).catch(cause => { if (current) setError(errorText(cause)) })
      }
      return () => { current = false }
    }
  }, [target, project?.id])

  const selectedLocation = location === 'main' && !project?.directory || location.startsWith('alt:') &&
    !project?.environments?.[Number(location.slice(4))] ? 'library' : location
  const scope = useMemo(() => ({ projectId: project?.id || '', location: selectedLocation }), [project?.id, selectedLocation])
  const documentPath = useMemo<KnowledgePath>(() => ({ ...scope, relative }), [scope, relative])
  useEffect(() => {
    if (!scope.projectId) return
    try {
      localStorage.setItem(viewKey, JSON.stringify({ location: selectedLocation, relative, query, mode }))
      localStorage.setItem('pocket.knowledge.project.' + workspaceId, scope.projectId)
    } catch { /* Storage may be unavailable. */ }
  }, [viewKey, workspaceId, scope.projectId, selectedLocation, relative, query, mode])
  useEffect(() => {
    if (!scope.projectId) return
    let current = true
    void pocket.getKnowledgeRange(scope).then(result => {
      if (!current) return
      setRange(result)
      setRangeLocation(scope.location)
    }).catch(cause => {
      if (!current) return
      if (scope.location.startsWith('ref:')) {
        setLocation('library')
        setRelative('')
      } else setError(errorText(cause))
    })
    return () => { current = false }
  }, [scope, refresh])
  const currentRange = rangeLocation === scope.location ? range : undefined
  useEffect(() => {
    if (!currentRange || !relative) return
    const rule = currentRange.rules.find(rule => relative === rule.path || rule.kind === 'directory' && relative.startsWith(rule.path + '/'))
    if (!(rule?.include ?? !currentRange.only)) setRelative('')
  }, [currentRange, relative])
  useEffect(() => { onSelection?.(scope.projectId ? documentPath : undefined) }, [onSelection, scope.projectId, documentPath])
  useEffect(() => {
    const refresh = (event: StorageEvent) => {
      if (event.key === personalKey) setPersonal(readPersonal(personalKey))
    }
    window.addEventListener('storage', refresh)
    return () => window.removeEventListener('storage', refresh)
  }, [personalKey])
  useEffect(() => pocket.onKnowledgeChanged(change => {
    if (change.projectId !== scope.projectId || change.location !== scope.location) return
    setRefresh(value => value + 1)
    if (change.target) {
      if (change.relative === relative) setRelative(change.target)
      setPersonal(previous => {
        const next = previous.map(entry => entry.location === scope.location && entry.relative === change.relative
          ? { ...entry, relative: change.target!, label: change.target! } : entry)
        try { localStorage.setItem(personalKey, JSON.stringify(next)) } catch { /* Preferences are optional. */ }
        return next
      })
    }
    else if (change.relative === relative) setExternalRevision(value => value + 1)
  }), [scope, relative, personalKey])
  const draftKey = JSON.stringify(documentPath)
  const catalogKey = JSON.stringify([scope.projectId, scope.location, query, refresh])
  const matchingCatalog = catalogResult?.key === catalogKey ? catalogResult : undefined
  const catalog = matchingCatalog?.catalog || emptyCatalog
  const currentPersonal = personal.find(entry => entry.location === selectedLocation && entry.relative === relative)
  const displayedFiles = useMemo(() => !filterTag ? catalog.files : catalog.files.filter(file =>
    personal.some(entry => entry.location === selectedLocation && entry.relative === file.relative && entry.tags.includes(filterTag))),
    [catalog, filterTag, personal, selectedLocation])
  const tree = useMemo(() => makeTree(displayedFiles), [displayedFiles])
  const treeScrollKey = viewKey + ':tree:' + selectedLocation
  const documentScrollKey = viewKey + ':body:' + draftKey
  useLayoutEffect(() => {
    if (matchingCatalog?.catalog && treeScroll.current) treeScroll.current.scrollTop = savedScroll(treeScrollKey)
  }, [matchingCatalog?.catalog, treeScrollKey])
  useLayoutEffect(() => {
    if (doc?.relative === relative && mode === 'read' && readingScroll.current) {
      readingScroll.current.scrollTop = savedScroll(documentScrollKey)
    }
  }, [doc, relative, mode, documentScrollKey])
  const projectTasks = workItems.filter((item) => item.projectId === project?.id)
  const taskTerm = taskQuery.trim().toLocaleLowerCase()
  const matchedTasks = projectTasks.filter((item) => (taskCode(item) + ' ' + (item.legacyTaskCode || '') + ' ' + item.title).toLocaleLowerCase().includes(taskTerm))
  const changed = !!doc && draft !== doc.text
  const sourceScope = useMemo(() => doc && ({ host: doc.host, cwd: artifactDirectory(doc.absolute, doc.host) || doc.directory, cacheHost: doc.hostId }), [doc])
  const previewText = changed ? draft : doc?.text
  const parsedBlocks = useMemo(() => markdownBlocks(previewText || ''), [previewText])
  const sections = useMemo(() => outlineSections(previewText || '', parsedBlocks), [previewText, parsedBlocks])
  const matchedWork = doc ? workItems.filter(item => item.deliverables?.some(file =>
    file.path === doc.absolute && (file.hostId || item.hostId || 'local') === doc.hostId)) : []
  const sourceChats = useMemo(() => Array.from(new Map(markdownLinkTargets(doc?.text || '').flatMap(link => {
    const match = resolveChatHref(link.href)
    return match ? [[match.hostId + ':' + match.id, match] as const] : []
  })).values()), [doc?.text])
  useLayoutEffect(() => {
    if (!jump || jump.relative !== doc?.relative || !readingScroll.current || mode === 'history') return
    const view = readingScroll.current
    const exact = jump.heading !== undefined ? view.querySelectorAll(knowledgeHeadings).item(jump.heading) : undefined
    const positioned = jump.line ? [...view.querySelectorAll<HTMLElement>('[data-markdown-line]')]
      .filter(node => Number(node.dataset.markdownLine) <= jump.line!).at(-1) : undefined
    const element = exact || positioned
    if (element) view.scrollTop += element.getBoundingClientRect().top - view.getBoundingClientRect().top - 16
    setJump(undefined)
  }, [jump, doc, mode])

  useEffect(() => {
    if (!showBacklinks || !doc || !project) return
    let active = true
    setInboundChats([])
    setInboundReports([])
    setBacklinksPending(true)
    void (async () => {
      const candidates = knowledgeBacklinks(project.id).filter(entry => entry.path.location === selectedLocation)
      const previous = new Map<string, Promise<string>>()
      const matches: ChatLinkTarget[] = []
      for (const entry of candidates) {
        if (!active) return
        let target = previous.get(entry.path.relative)
        if (!target) {
          target = entry.path.relative === relative ? Promise.resolve(relative)
            : pocket.locateKnowledge(entry.path).then(result => result.relative).catch(() => '')
          previous.set(entry.path.relative, target)
        }
        if (await target === relative) matches.push(entry.chat)
      }
      if (active) setInboundChats(matches)
      const basename = relative.split('/').at(-1) || relative
      const reports = await pocket.listKnowledge({ ...scope, query: basename }).catch(() => emptyCatalog)
      const linked: KnowledgePath[] = []
      for (const report of reports.files.filter(entry => entry.relative !== relative && entry.snippet).slice(0, 36)) {
        if (!active) return
        const path = { ...scope, relative: report.relative }
        const body = await pocket.readKnowledge(path).catch(() => undefined)
        if (body && markdownLinkTargets(body.text).some(link => {
          const url = resolveKnowledgeHref(link.href)
          return url ? url.projectId === project.id && url.location === scope.location && url.relative === relative
            : relativeKnowledgeFile(report.relative, link.href)?.relative === relative
        })) linked.push(path)
      }
      if (active) setInboundReports(linked)
    })().finally(() => { if (active) setBacklinksPending(false) })
    return () => { active = false }
  }, [showBacklinks, doc, project, selectedLocation, scope, relative])
  const importedChat = selectedLocation === 'library' && doc?.text.includes('[打开原会话](') && sourceChats[0]
  async function checkImportedChat(append = false) {
    if (!importedChat || checkingImport || !project || changed) return
    setCheckingImport(true)
    setError('')
    try {
      const latest = await pocket.refreshChatKnowledge({ workspaceId, projectId: project.id,
        hostId: importedChat.hostId, id: importedChat.id, token: append ? importUpdate?.token : undefined })
      setImportUpdate(append ? undefined : latest)
      if (append) setNotice('已追加 ' + latest.count + ' 条会话消息。')
    } catch (cause) { setError(errorText(cause)) }
    finally { setCheckingImport(false) }
  }

  function jumpToHeading(heading: number) {
    setJump({ relative, heading })
  }

  function setPersonalDocument(value: Partial<PersonalDocument>) {
    const match = (entry: PersonalDocument) => entry.location === selectedLocation && entry.relative === relative
    savePersonal(currentPersonal ? personal.map(entry => match(entry) ? { ...entry, ...value } : entry)
      : [...personal, { ...documentPath, label: relative, source: [doc?.host || genericFile?.host || '本机', currentRange?.directory]
        .filter(Boolean).join(' · '), tags: [], ...value }])
  }

  function savePersonal(next: PersonalDocument[]) {
    setPersonal(next)
    try { localStorage.setItem(personalKey, JSON.stringify(next)) } catch { /* Preferences are optional. */ }
  }

  function reorderPin(entry: PersonalDocument, delta: number) {
    const pins = personal.filter(item => item.pinned)
    const neighbor = pins[pins.indexOf(entry) + delta]
    if (!neighbor) return
    savePersonal(personal.map(item => item === neighbor ? entry : item === entry ? neighbor : item))
  }

  function openPersonal(entry: PersonalDocument) {
    setLocation(entry.location)
    openDocument(entry.relative)
    void pocket.locateKnowledge(entry).then(target => { setRelative(target.relative) }).catch(() => {})
  }

  async function showQuickFile(path: string) {
    try {
      const file = await pocket.getKnowledgeFile({ ...scope, relative: path })
      const source = createArtifactSource(file.absolute, { cwd: file.directory, host: file.host, cacheHost: file.hostId })
      if (source) setQuickFile(source)
    } catch (cause) { setError(errorText(cause)) }
  }

  async function scanLinks() {
    if (!doc || checkingLinks) return
    setCheckingLinks(true)
    setError('')
    try {
      const targets = markdownLinkTargets(draft).map(link => ({ ...link, target: relativeKnowledgeFile(relative, link.href) }))
        .filter(link => link.target).slice(0, 150)
      const checks = new Map<string, Promise<boolean>>()
      const missing = []
      // Read targets sequentially so a large document does not overwhelm an SSH connection.
      for (const { target, ...link } of targets) {
        if (!target) continue
        const id = JSON.stringify(target)
        let check = checks.get(id)
        if (!check) {
          const testFile = target.relative === relative ? Promise.resolve() : pocket.getKnowledgeFile({ ...scope, relative: target.relative })
          check = testFile.then(async () => {
            if (!target.anchor || !markdownPath.test(target.relative)) return true
            const body = target.relative === relative ? draft : (await pocket.readKnowledge({ ...scope, relative: target.relative })).text
            const seen = new Map<string, number>()
            return outlineSections(body).some(section => {
              const slug = anchorSlug(section.title)
              const count = seen.get(slug) || 0
              seen.set(slug, count + 1)
              return (count ? slug + '-' + count : slug) === target.anchor
            })
          }).catch(() => false)
          checks.set(id, check)
        }
        if (!await check) missing.push(link)
      }
      setBrokenLinks(missing)
    } finally { setCheckingLinks(false) }
  }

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
    setBrokenLinks(undefined)
    setImportUpdate(undefined)
    setShowBacklinks(false)
    setGenericFile(undefined)
    setError('')
    setVersions([])
    setVersion(undefined)
    setNotes([])
    setQuote('')
    setNoteText('')
    if (!scope.projectId || !relative) { setLoading(false); return }
    let current = true
    setLoading(true)
    if (!markdownPath.test(relative)) {
      void pocket.getKnowledgeFile(documentPath).then((file) => {
        if (current) setGenericFile(createArtifactSource(file.absolute, { cwd: file.directory, host: file.host, cacheHost: file.hostId }))
      }).catch(value => { if (current) setError(errorText(value)) }).finally(() => { if (current) setLoading(false) })
      return () => { current = false }
    }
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

  function openDocument(path: string, line?: number) {
    setJump(line ? { relative: path, line } : undefined)
    setRelative(path)
    setMode('read')
    setNoting(false)
  }

  function changeScope(action: () => void) {
    action()
    setQueryInput('')
    setQuery('')
    setCatalogResult(undefined)
    setRelative('')
    setMode('read')
  }

  async function changeRange(change: KnowledgeRangeChange) {
    const result = await pocket.changeKnowledgeRange({ ...scope, change })
    if (result.location !== scope.location) {
      changeScope(() => setLocation(result.location))
      setRangeDialog(undefined)
    } else {
      setRange(await pocket.getKnowledgeRange(scope))
    }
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
    if (!markdownPath.test(relative)) { setExternalRevision(value => value + 1); return }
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
      if (action === 'move') savePersonal(personal.map(entry => entry.location === scope.location && entry.relative === source.relative
        ? { ...entry, relative: target, label: target } : entry))
      else savePersonal(personal.filter(entry => entry.location !== scope.location || entry.relative !== source.relative))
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
    if (destination === 'chat') {
      setReference({ sections: [], selection: !!quote, quote })
    } else if (changed) setQuoteDestination(destination)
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

  const selectedTags = [...new Set(personal.flatMap(entry => entry.tags))].sort()
  const copiedReferenceText = reference ? [reference.selection && reference.quote, ...reference.sections.map(index => sections[index]?.excerpt)]
    .filter(Boolean).join('\n\n') : ''
  const referenceText = copiedReferenceText || (doc && referenceHostId !== doc.hostId ? doc.text : '')
  function synchronizeEditor() {
    const edit = editor.current
    const view = readingScroll.current
    if (!synchronize || !edit || !view) return
    const line = draft.slice(0, edit.selectionStart).split('\n').length
    const block = parsedBlocks.filter(node => (node.position?.start.line || Infinity) <= line).at(-1)
    const position = block?.position?.start.line || line
    const element = view.querySelector<HTMLElement>('[data-markdown-line="' + position + '"]')
    if (element) view.scrollTop += element.getBoundingClientRect().top - view.getBoundingClientRect().top - 16
  }

  if (!project) return <div className="center-state"><BookOpen size={24} /><h3>先创建一个项目</h3><p>在「工作」的项目列表中添加项目后即可保存资料。</p></div>
  return <div className="knowledge-screen">
    {fileActions.menu}
    <header className="knowledge-header">
      <BookOpen size={17} /><h2>项目资料</h2>
      <div className="knowledge-select"><select aria-label="资料所属项目" value={project.id} disabled={saving}
        onChange={event => onProject(event.target.value)}>
        {projects.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select><ChevronDown size={13} /></div>
      <div className="knowledge-select knowledge-source"><select aria-label="资料位置" value={selectedLocation} disabled={saving}
        onChange={event => changeScope(() => setLocation(event.target.value))}>
        <option value="library">本地资料库</option>
        {project.directory && <option value="main">项目目录 · {project.directory}</option>}
        {project.environments?.map((env, index) => <option key={env.hostId + ':' + env.directory} value={'alt:' + index}>{env.directory}</option>)}
        {!!range?.sources.length && <optgroup label="手动纳入">
          {range.sources.map(source => <option key={source.id} value={'ref:' + source.id}>{source.name}{source.hostAlias && ' · ' + source.hostAlias}</option>)}
        </optgroup>}
      </select><ChevronDown size={13} /></div>
      <button className="button secondary compact knowledge-range-button" disabled={!currentRange || saving} onClick={() => setRangeDialog({})}>
        <ListFilter size={15} />资料范围<small>{currentRange?.rules.length || ''}</small>
      </button>
    </header>
    <div className="knowledge-content">
      <aside className="knowledge-nav" aria-label="资料目录">
        <div className="knowledge-tools">
          <label className="search-input"><Search size={14} /><input value={queryInput} onChange={event => {
              setQueryInput(event.target.value)
              if (!composingSearch.current) setQuery(event.target.value)
            }} onCompositionStart={() => { composingSearch.current = true }}
            onCompositionEnd={event => { composingSearch.current = false; setQuery(event.currentTarget.value) }}
            aria-label="搜索资料" placeholder="搜索名称或正文" /></label>
          <button className="icon-button" title="新建 Markdown" aria-label="新建 Markdown" disabled={saving || !!currentRange?.filename}
            onClick={() => {
              setNewPath(relative.slice(0, relative.lastIndexOf('/') + 1))
              setCreateError('')
              setCreating(true)
            }}><Plus size={17} /></button>
          <button className="icon-button" title="刷新资料" aria-label="刷新资料" disabled={saving} onClick={() => void reload()}><RefreshCw size={15} /></button>
        </div>
        {!!selectedTags.length && <label className="knowledge-tag-filter">标签<select value={filterTag} onChange={event => setFilterTag(event.target.value)}>
          <option value="">全部</option>{selectedTags.map(tag => <option key={tag}>{tag}</option>)}
        </select></label>}
        <div className="knowledge-tree" ref={treeScroll} onScroll={event => {
          if (matchingCatalog?.catalog) rememberScroll(treeScrollKey, event.currentTarget.scrollTop)
        }}>
          {personal.some(entry => entry.pinned) && <details className="knowledge-pinned" open><summary>已固定</summary>
            {personal.filter(entry => entry.pinned).map((entry, index, pins) => <div className="knowledge-pin-row" key={entry.location + ':' + entry.relative}>
              <button type="button" className="nav-item" title={[entry.source, entry.relative].filter(Boolean).join(' · ')}
                onClick={() => openPersonal(entry)}><FileText size={14} /><span>{entry.label.split('/').at(-1)}
                  <small>{entry.source || entry.location} · {entry.relative}</small></span></button>
              <button type="button" className="icon-button" disabled={index === 0} aria-label={'上移 ' + entry.label}
                onClick={() => reorderPin(entry, -1)}><ChevronDown style={{ rotate: '180deg' }} size={14} /></button>
              <button type="button" className="icon-button" disabled={index === pins.length - 1} aria-label={'下移 ' + entry.label}
                onClick={() => reorderPin(entry, 1)}><ChevronDown size={14} /></button>
            </div>)}
          </details>}
          {!matchingCatalog ? <p className="knowledge-note" role="status">{query.trim() ? '正在搜索资料…' : '正在读取目录…'}</p> :
          matchingCatalog.error ? <p className="knowledge-error" role="alert">{matchingCatalog.error}</p> : displayedFiles.length ?
            <FileTree branch={tree} onMove={currentRange?.filename ? undefined : (source,target) => void organize(source,target,'move')} selected={relative} onOpen={(path, line) => { if (!saving) openDocument(path, line) }} onPreview={path => void showQuickFile(path)} /> :
            <p className="knowledge-note">{query ? '没有匹配资料' : '当前范围内没有资料'}</p>}
          {catalog.truncated && <p className="knowledge-note">目录较大，当前仅索引部分文件</p>}
        </div>
      </aside>
      <section className="knowledge-detail">
        {relative && <header className="knowledge-title"><FileText size={17} /><h3 title={relative}>{relative}</h3>
          {changed && <small>草稿</small>}
          {(doc || genericFile) && <div className="knowledge-actions">
            <button className="button secondary compact" aria-pressed={!!currentPersonal?.pinned}
              onClick={() => setPersonalDocument({ pinned: !currentPersonal?.pinned })}>{currentPersonal?.pinned ? '取消固定' : '固定'}</button>
            <button className="button secondary compact" onClick={() => setTagDialog(currentPersonal?.tags.join('，') || '')}>标签</button>
            {doc && importedChat && <button className="button secondary compact" disabled={checkingImport || changed}
              onClick={() => void checkImportedChat()}>{checkingImport ? '正在检查…' : '检查会话更新'}</button>}
            {doc && <button className="button secondary compact" aria-pressed={showBacklinks} onClick={() => setShowBacklinks(!showBacklinks)}>引用来源</button>}
            {doc && <button className="button secondary compact" disabled={checkingLinks} onClick={() => void scanLinks()}>{checkingLinks ? '检查中…' : '检查链接'}</button>}
            {doc && !!sections.length && <button className="button secondary compact" aria-pressed={outlineOpen} onClick={() => setOutlineOpen(!outlineOpen)}>目录</button>}
            {(documentSource || genericFile) && <button type="button" className="icon-button" title="文件操作" aria-label="文件操作" aria-haspopup="menu"
              onClick={event => fileActions.showSourceMenu((documentSource || genericFile)!, event)}><Ellipsis size={16} /></button>}
            <button className="icon-button" title="从资料范围排除" aria-label="从资料范围排除" disabled={saving || !currentRange}
              onClick={() => setRangeDialog({ exclude: relative })}><EyeOff size={16} /></button>
            {doc && <>
            {!currentRange?.filename && <><button className="icon-button" title="移动或重命名" aria-label="移动或重命名" disabled={saving} onClick={() => void organize(relative, relative, 'move')}><FolderInput size={16} /></button>
            <button className="icon-button" title="删除资料" aria-label="删除资料" disabled={saving} onClick={() => void organize(relative, '', 'delete')}><Trash2 size={16} /></button></>}
            <button className="icon-button" title="引用到会话" aria-label="引用到会话" disabled={saving} onClick={() => requestReference('chat')}><MessageSquare size={16} /></button>
            <button className="icon-button" title="引用到任务" aria-label="引用到任务" disabled={saving} onClick={() => requestReference('task')}><ClipboardList size={16} /></button>
            <button className="icon-button" title="版本历史" aria-label="版本历史" aria-pressed={mode === 'history'} disabled={saving}
              onClick={() => { setMode(mode === 'history' ? 'read' : 'history'); setVersion(undefined) }}><History size={17} /></button>
            <button className="icon-button" title={mode === 'edit' ? '预览 Markdown' : '编辑 Markdown'} aria-label={mode === 'edit' ? '预览 Markdown' : '编辑 Markdown'}
              disabled={saving} onClick={() => setMode(mode === 'edit' ? 'read' : 'edit')}>{mode === 'edit' ? <BookOpen size={16} /> : <Pencil size={16} />}</button>
            {changed && <small className="knowledge-draft-status" role="status">未保存</small>}
            <button className="button primary compact" disabled={!changed || saving} onClick={() => void save()}><Save size={14} />保存</button>
            </>}
          </div>}
        </header>}
        {currentPersonal?.tags.length ? <div className="knowledge-tags">{currentPersonal.tags.map(tag =>
          <button type="button" className="button secondary compact" key={tag} onClick={() => setFilterTag(tag)}>{tag}</button>)}</div> : null}
        {showBacklinks && <div className="knowledge-tags">
          {matchedWork.map(item => <button type="button" className="button secondary compact" key={item.id}
            onClick={() => onWork(item.id)}>{taskCode(item)} · {item.title}</button>)}
          {inboundReports.map(path => <button type="button" className="button secondary compact" key={path.relative}
            onClick={() => window.dispatchEvent(new CustomEvent(openKnowledgeEvent, { detail: path }))}>报告 · {path.relative}</button>)}
          {inboundChats.map(chat => <button type="button" className="button secondary compact" key={chat.hostId + chat.id + chat.messageId}
            onClick={() => onOpenChat(chat)}>查看引用消息 · {chat.id.slice(0, 8)}</button>)}
          {sourceChats.map(chat => <button type="button" className="button secondary compact" key={chat.hostId + chat.id}
            onClick={() => onOpenChat(chat)}>打开源会话 {chat.id.slice(0, 8)}</button>)}
          {backlinksPending && <small role="status">正在查找引用…</small>}
          {!backlinksPending && !matchedWork.length && !sourceChats.length && !inboundChats.length && !inboundReports.length &&
            <small>暂无已索引的引用</small>}
        </div>}
        {doc && outlineOpen && !!sections.length && <nav className="knowledge-outline" aria-label="资料目录">
          {sections.map((section, index) => <div key={section.line} style={{ paddingInlineStart: (section.depth - 1) * 10 }}>
            <button type="button" className="button secondary compact" onClick={() => jumpToHeading(index)}
              onContextMenu={event => { event.preventDefault(); void pocket.copyText(knowledgeHref({ ...documentPath, heading: index })).then(() => setNotice('章节链接已复制')) }}>{section.title}</button>
            <button type="button" className="icon-button" title="复制章节链接" aria-label={'复制章节链接 ' + section.title}
              onClick={() => void pocket.copyText(knowledgeHref({ ...documentPath, heading: index })).then(() => setNotice('章节链接已复制'))}><ArrowUpRight size={14} /></button>
          </div>)}
        </nav>}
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
          loading ? <div className="center-state">正在读取资料…</div> : genericFile ? <div className="center-state knowledge-generic">
            <File size={24} /><button className="button secondary compact" onClick={() => openFile(genericFile, { independent: true })}>
              <ArrowUpRight size={15} />在独立窗口打开
            </button>
          </div> : !doc ? null : mode === 'history' ? <div className="knowledge-history">
            <nav aria-label="历史版本">{versions.length ? versions.map((entry) => <button key={entry.kind + ':' + entry.id}
              className={'nav-item' + (version?.entry.id === entry.id ? ' active-sub' : '')} disabled={saving} onClick={() => void compare(entry)}>
              <History size={14} /><span>{entry.kind === 'git' ? 'Git · ' + entry.id.slice(0, 7) : '资料库版本'}<small>{entry.label || new Date(entry.at).toLocaleString()}</small></span>
            </button>) : <p className="knowledge-note">暂无早期版本</p>}</nav>
            <div>{version ? <><VersionDiff old={version.text} current={doc.text} />
              <button className="button secondary compact" disabled={saving} onClick={() => { edit(version.text); setMode('edit') }}>载入旧版到编辑器</button></> :
              <p className="knowledge-note">选择版本查看差异</p>}</div>
          </div> : <div className={'knowledge-reading-area' + (mode === 'edit' ? ' editing' : '')}>
            {mode === 'edit' && <div className="knowledge-edit-side">
              <label><input type="checkbox" checked={synchronize} onChange={event => setSynchronize(event.target.checked)} />同步定位</label>
              <textarea ref={editor} className="knowledge-editor" aria-label="Markdown 正文" value={draft} disabled={saving}
                onChange={event => edit(event.target.value)} onClick={synchronizeEditor} onKeyUp={synchronizeEditor}
                onSelect={event => {
                  const value = event.currentTarget.value.slice(event.currentTarget.selectionStart, event.currentTarget.selectionEnd)
                  setQuote(value)
                  synchronizeEditor()
                }} onKeyDown={event => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') { event.preventDefault(); if (changed) void save() } }} />
            </div>}
            <article ref={readingScroll} className="knowledge-preview session-message-body" onScroll={event => {
              if (doc.relative === relative) rememberScroll(documentScrollKey, event.currentTarget.scrollTop)
            }} onMouseUp={() => setQuote(window.getSelection()?.toString() || '')}
              onClickCapture={event => {
                const anchor = event.target instanceof Element ? event.target.closest('a') : undefined
                const href = anchor?.getAttribute('href')
                if (!href || !href.startsWith('#') || href === '#') return
                const target = relativeKnowledgeFile(relative, href)
                const index = sections.findIndex(section => anchorSlug(section.title) === target?.anchor)
                if (index >= 0) { event.preventDefault(); event.stopPropagation(); jumpToHeading(index) }
              }}>
              <Markdown sourcePositions tableTools text={previewText || ''} openFile={(reference) => {
                const source = resolveFile(reference)
                if (source) openFile(source)
              }} onFileContextMenu={fileActions.showMenu} />
            </article>
          </div>}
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
    {rangeDialog && currentRange && <RangeDialog range={currentRange} isReference={selectedLocation.startsWith('ref:')}
      initialExclude={rangeDialog.exclude} onChange={changeRange} onPreview={change => pocket.changeKnowledgeRange({ ...scope, change })} onClose={() => setRangeDialog(undefined)} />}
    {quickFile && <QuickFilePreview source={quickFile} onClose={() => setQuickFile(undefined)} />}
    {tagDialog !== undefined && <Dialog title="个人标签" onClose={() => setTagDialog(undefined)}>
      <form className="form" onSubmit={event => {
        event.preventDefault()
        setPersonalDocument({ tags: [...new Set(tagDialog.split(/[,，]/).map(tag => tag.trim()).filter(Boolean))] })
        setTagDialog(undefined)
      }}>
        <label>标签（以逗号分隔）<input value={tagDialog} autoFocus onChange={event => setTagDialog(event.target.value)} /></label>
        <button className="button primary compact">保存标签</button>
      </form>
    </Dialog>}
    {doc && reference && <Dialog title="预览会话引用" onClose={() => setReference(undefined)}>
      <div className="form-stack">
        <p>{doc.relative} · {doc.host || '本机'}{!copiedReferenceText && changed ? ' · 已保存版本' : ''}</p>
        {reference.quote && <label><input type="checkbox" checked={reference.selection}
          onChange={event => setReference({ ...reference, selection: event.target.checked })} />所选正文</label>}
        <div className="knowledge-reference-sections">{sections.map((section, index) => <label key={section.line}>
          <input type="checkbox" checked={reference.sections.includes(index)} onChange={event => {
            setReference({ ...reference, sections: event.target.checked ? [...reference.sections, index].sort((a,b) => a-b)
              : reference.sections.filter(value => value !== index) })
          }} />{section.title}
        </label>)}</div>
        <p>{referenceText.length ? '约 ' + Math.min(referenceText.length, 32000).toLocaleString() + ' 字符'
          + (referenceText.length > 32000 ? ' · 在第 32,000 个字符截断' : '') : '将附带来源链接与本机文件路径。'}</p>
        {referenceText && <pre className="knowledge-reference-preview">{referenceText.slice(0, 32000)}</pre>}
        <button type="button" className="button primary compact" onClick={() => {
          if (copiedReferenceText) {
            onUseInChat({ ...doc, quote: referenceText.slice(0, 32000) },
              { ...documentPath, heading: reference.sections[0] })
          } else if (changed) setQuoteDestination('chat')
          else useDocument('chat', doc)
          setReference(undefined)
        }}>带到会话</button>
      </div>
    </Dialog>}
    {doc && importUpdate && <Dialog title="源会话新增内容" onClose={() => { if (!checkingImport) setImportUpdate(undefined) }}>
      <div className="form-stack">
        <p>{importUpdate.count ? '源会话新增 ' + importUpdate.count + ' 条消息。' : '源会话暂无新增消息。'}</p>
        {error && <p className="knowledge-error" role="alert">{error}</p>}
        {!!importUpdate.count && <>
          <pre className="knowledge-reference-preview">{importUpdate.text}{importUpdate.truncated ? '\n…' : ''}</pre>
          <button type="button" className="button primary compact" disabled={checkingImport || changed}
            onClick={() => void checkImportedChat(true)}>追加到当前资料末尾</button>
        </>}
      </div>
    </Dialog>}
    {doc && brokenLinks && <Dialog title="Markdown 链接检查" onClose={() => { setBrokenLinks(undefined); setLinkRepair(undefined) }}>
      <div className="form-stack">
        {brokenLinks.length ? brokenLinks.map((link, index) => <label key={link.start}>
          <code>{link.href}</code><input aria-label={'替换 ' + link.href} placeholder="新目标路径或 #标题"
            value={link.replacement || ''} onChange={event => {
              const replacement = event.target.value
              setBrokenLinks(brokenLinks.map((item, i) => i === index ? { ...item, replacement } : item))
              setLinkRepair(undefined)
            }} />
        </label>) : <p>已检查的相对链接与标题锚点均可访问。</p>}
        {linkRepair !== undefined && <VersionDiff old={draft} current={linkRepair} />}
        <div className="form-actions">
          <button type="button" className="button secondary compact" disabled={!brokenLinks.some(link => link.replacement?.trim())}
            onClick={() => {
              let next = draft
              for (const link of [...brokenLinks].reverse()) {
                const replacement = link.replacement?.trim()
                if (!replacement) continue
                const offset = link.raw.lastIndexOf(link.href)
                if (offset < 0) continue
                const from = link.start + offset
                next = next.slice(0, from) + replacement + next.slice(from + link.href.length)
              }
              if (next !== draft) setLinkRepair(next)
            }}>预览修改</button>
          <button type="button" className="button primary compact" disabled={linkRepair === undefined}
            onClick={() => {
              if (linkRepair === undefined) return
              edit(linkRepair)
              setMode('edit')
              setLinkRepair(undefined)
              setBrokenLinks(undefined)
            }}>应用到草稿</button>
        </div>
      </div>
    </Dialog>}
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
