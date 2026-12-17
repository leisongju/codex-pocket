import { QuickFilePreview } from './QuickFilePreview'
import { PreviewTable } from './SelectablePreviewTable'
import { effortLabels, modelTiers, tierLabel } from './codexModelOptions'
import { chatHref, openChatLinkEvent, openKnowledgeEvent, rememberKnowledgeBacklinks, resolveChatHref, resolveKnowledgeHref } from './knowledgeReference'
import { KnowledgeMention } from './KnowledgeMention'
import { AgentAvatar, NativeAgentBadges } from './AgentAvatar'
import { ChatActivitySpinner, chatActivityKey, type ActivitySnapshot, type ChatActivity } from './ChatActivity'
import { appendCatalogThreads, catalogFreshMs, mergeCatalogPage, type CatalogPage } from './sessionCatalog'
import { defaultTaskChatTarget, type ChatEvidence, type TaskChatChoice } from './collaborationLinks'
import {
  ArrowDown, ArrowLeft, ArrowUp, CornerDownRight, Bot, Check, ChevronDown, ChevronRight, CircleAlert, ClipboardPlus, Command, Copy,
  Cpu, Database, Download, Ellipsis, FileText, Folder, FolderOpen, GitBranch, ImagePlus, Info, Layers3, ListPlus, ListOrdered, LoaderCircle, Maximize2,
  BookOpen, ExternalLink, GripVertical, Link2, Mic, Minimize2, PanelLeft, PanelRightOpen, Pencil, Pin, PinOff, Plus, RefreshCw, Search, ShieldCheck, Square, Target, Terminal, Trash2, WrapText, X, Zap,
} from 'lucide-react'
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import { markDocumentChanges } from './documentDiff'
import { rehypeMarkdownDetails } from './markdownDetails'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import type { Processor } from 'unified'
import { pocket, type ArtifactSource, type ChatWorkContext, type CodexGoal as Goal, type CodexMessage, type CodexThread, type HostProfile, type SkillReference, type TeamAgent } from './desktop'
import type { ArtifactOpenOptions } from './desktop'
import { artifactContextTrigger, useArtifactContextMenu, type ArtifactContextEvent } from './ArtifactContextMenu'
import { Dialog } from './components'
import { ActionMenu, anchorMenu, type MenuAnchor } from './WorkActionMenu'
import { CodexSkillPicker } from './CodexSkillPicker'
import type { CodexContextUsage as ContextUsage, CodexThreadSettings as ModelSettings } from './desktop'
import { useFollowUpMode } from './useFollowUpMode'
import { useResizableSidebar } from './ResizableSidebar'
import { artifactDirectory, artifactKind, isInlineArtifactReference, isInlineImageData, localReferencePath } from './artifactPaths'
import { artifactKey, invalidateArtifactPrefetch, useSessionArtifacts } from './sessionArtifacts'
import { InlineArtifactImage, LinkedImageContext } from './InlineArtifactImage'
import { InlineVisualization } from './InlineVisualization'
import { remarkVisualizations, visualizationMarker } from './visualization'
import { buildTurnTimeline, type TurnTimelineRow, type TurnTiming } from './turnTimeline'
import { buildProcessTimeline, type ProcessActionKind } from './processTimeline'
import { taskReportText, workReportSessionKey } from './workReportPresentation'
import { loadLocalWork, saveLocalWork } from './workFeatures'
import 'katex/dist/katex.min.css'
import './Sessions.css'
import './InboxRows.css'
import './ChatTranscript.css'

type Thread = {
  id: string; title: string; cwd?: string; updatedAt?: number | string; status?: unknown
  canAcceptDirectInput?: boolean; access?: 'shared' | 'owned' | 'queueOnly'
  contextUsage?: ContextUsage | null
  activeTurnId?: string | null
  archived?: boolean
} & ModelSettings & Pick<CodexThread, 'titleState' | 'preview' | 'agentNickname' | 'agentRole' | 'parentThreadId'>
type Image = { source: string; kind: string }
type MessageTime = { turnId?: string | null; startedAt?: number | null; completedAt?: number | null; turnStartedAt?: number | null; turnCompletedAt?: number | null; turnDurationMs?: number | null }
type Message = MessageTime & {
  id: string; role: string; text: string; kind?: string; images?: Image[]; detail?: string; clientId?: string
  status?: string; exitCode?: number; failed?: boolean; streaming?: boolean
} & Pick<CodexMessage, 'phase' | 'cwd' | 'nativeAgents' | 'commandActions' | 'agentAction' | 'turnCursor'>
export type Request = { id: string; method: string; params: Record<string, unknown> }
type RunStatus = 'running' | 'succeeded' | 'failed' | 'canceled'
type RunTiming = { startedAt?: number; completedAt?: number; durationMs?: number }
type Run = {
  id: string; threadId?: string; status: RunStatus; messages: Message[]; requests: Request[]
  prompt?: Message; previousSessionId?: string; continuity?: string; turnId?: string | null; confirmedIds?: Set<string>; pendingNew?: boolean; error?: string
  timing?: RunTiming
  sendStage?: 'workspace'
}
type Event = {
  runId?: string | null; sessionId?: string | null; host?: string | null; type: string; thread?: Thread
  continuity?: string; previousSessionId?: string
  item?: Record<string, unknown>; itemId?: string; text?: string; delta?: string | boolean; final?: boolean
  status?: RunStatus; error?: string; output?: string; id?: string | number; method?: string; sendStage?: Run['sendStage']; beforeTurn?: boolean
  params?: Record<string, unknown>; phase?: string
  contextUsage?: ContextUsage | null
  settings?: ModelSettings
} & Omit<MessageTime, 'startedAt' | 'completedAt'> & { startedAt?: number | string | null; completedAt?: number | string | null }
type FilePreview = { name: string; path: string; mime: string; text?: string; dataUrl?: string }
type FileSource = { path: string; cwd: string; host?: string }
type DownloadState = Parameters<Parameters<typeof pocket.onDownload>[0]>[0]
type Attachment = { name: string; source: string; thumbnail?: string }
type StoppedDraft = { id: string; text: string; attachments: Attachment[]; skills: SkillReference[]; references?: string[] }
type SessionReference = { id: string; label: string; text: string }
type ScrollPosition = { row?: string; offset: number; pages: number; scrollTop?: number }
const LIVE_END_TOLERANCE = 4
const MAX_EVIDENCE_PAGES = 40
const pocketToolUnavailable = '消息已发到原会话。Pocket 工作台工具本轮暂不可用，可在执行环境检查连接。'

type Question = { id: string; header?: string; question: string; isOther?: boolean; isSecret?: boolean; options?: { label: string; description?: string }[] }
type SessionSelection = { id: string; directory: string; title?: string }
export type OpenChatEntry = SessionSelection & { title: string; host: HostProfile; tabId: string; groupId: string; active: boolean; pinned?: boolean }
export type ChatLibrarySource = SessionSelection & { hostId: string; title: string;
  excerpt?: { messageId: string; turnId?: string; text: string }
}
type CatalogMenu = { anchor: MenuAnchor } & (
  { kind: 'chat'; thread: Thread; host: HostProfile; tab?: OpenChatEntry } | { kind: 'project'; directory: string }
)
type FileContextMenu = (path: string, event: ArtifactContextEvent) => void
type ImageSource = (path: string, directory?: string) => ArtifactSource | undefined
type SessionsProps = {
  activePane?: boolean
  host: HostProfile
  visible?: boolean
  agent?: TeamAgent
  workspaceAssistant?: boolean
  references?: SessionReference[]
  wakes?: (threadId: string, directory: string) => React.ReactNode
  workContext?: ChatWorkContext
  externalDraft?: { id: string; text: string; image?: string }
  onExternalDraftApplied?: (id: string) => void
  initialDirectory?: string
  openThreadId?: string | null
  openRequestId?: string | number
  focusTaskComposer?: boolean
  chatActivity?: ChatActivity
  unreadChats?: ReadonlySet<string>
  onActivityObserved?: (host: string | undefined, threads: readonly ActivitySnapshot[], startedAt: number) => void
  reportTurnsBySession?: ReadonlyMap<string, ReadonlySet<string>>
  requestedEvidence?: ChatEvidence
  onEvidenceHandled?: (key: string) => void
  onOpenRelatedThread?: (id: string, directory: string) => void
  linkedWork?: (id: string, historyUnavailable: boolean, directory: string, executionWorkId?: string) => ReactNode
  taskChatChoices?: (hostId: string, id: string) => TaskChatChoice[]
  nativeRequests?: Event[]
  paneId?: string
  compact?: boolean
  sidebarHidden?: boolean
  onOpenInSplit?: (id: string, directory: string, hostId?: string) => void
  onOpenInWindow?: (id: string, directory: string, hostId?: string) => void
  onNewChatAt?: (directory: string) => void
  onSelectionChange?: (selection: SessionSelection | undefined) => void
  onDirectoryChange?: (directory: string) => void
  onOpenArtifact?: (source: ArtifactSource, gallery: ArtifactSource[], options?: ArtifactOpenOptions) => void
  catalogTarget?: HTMLElement | null
  catalogAgents?: ReadonlyMap<string, TeamAgent>
  catalogNavigation?: SessionCatalogNavigation
  onCatalogNavigation?: (update: (current: SessionCatalogNavigation) => SessionCatalogNavigation) => void
  catalogPages?: SessionCatalogPages
  onCatalogOpen?: (item: { id: string; directory: string; title: string }) => void
  openChats?: readonly OpenChatEntry[]
  onOpenChatTab?: (tab: OpenChatEntry) => void
  onCloseChatTab?: (tab: OpenChatEntry) => void
  onPinChatTab?: (tab: OpenChatEntry) => void
  onCloseProjectChatTabs?: (path: string, hostId: string) => void
  onMarkChatsRead?: (keys: ReadonlySet<string>) => void
  onChatChanged?: (change: { hostId: string; id: string; title?: string; deleted?: boolean }) => void
  onAddChatToKnowledge?: (source: ChatLibrarySource) => void
  onCatalogNew?: () => void
  onToggleSidebar?: () => void
  onCreateWork?: (request: { text: string; directory: string; threadId?: string }) => Promise<boolean> | boolean
  onSaveAgent?: (request: { title: string; text: string; directory: string; threadId?: string }) => void
  onPlanWork?: (request: { text: string; directory: string; threadId?: string }) => void
  onCreateWorkflow?: (request: { text: string; directory: string; threadId?: string }) => Promise<boolean> | boolean
}
type NativeModel = Awaited<ReturnType<typeof pocket.listModels>>[number]
const emptyModels: NativeModel[] = []
type QueueItem = { id: string; text: string; attachmentCount: number; uncertain?: boolean; editable?: boolean }
type SessionDetails = { id: string; contextUsage?: ContextUsage | null; settings?: ModelSettings }
type HistorySnapshot = { thread: Thread; messages: Message[]; nextCursor?: string | null; cachedAt?: number; readStartedAt?: number }
type HistoryAnchor = {
  view: HTMLDivElement
  row?: Element
  offset: number
  scrollTop: number
  scrollHeight: number
}

function captureHistoryAnchor(view: HTMLDivElement): HistoryAnchor {
  const viewport = view.getBoundingClientRect()
  const anchor = { view, scrollTop: view.scrollTop, scrollHeight: view.scrollHeight }
  const rows = view.querySelector('.session-transcript-inner')?.children
  if (rows) {
    let low = 0
    let high = rows.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (rows[middle].getBoundingClientRect().bottom <= viewport.top) low = middle + 1
      else high = middle
    }
    for (let index = low; index < rows.length; index++) {
      const row = rows[index]
      const bounds = row.getBoundingClientRect()
      if (bounds.top >= viewport.bottom) break
      if (!row.matches('.session-earlier, .session-empty, .session-working')) {
        return { ...anchor, row, offset: bounds.top - viewport.top }
      }
    }
  }
  return { ...anchor, offset: 0 }
}

type CatalogSnapshot = CatalogPage<Thread>
type CatalogError = { message: string; after?: string; retryAt?: number }
const transientConnection = /connection (?:reset|refused|closed|lost|timed out)|broken pipe|timed? out|network is unreachable|ssh .*disconnected|无法连接共享 Codex|POCKET_CONNECTION_UNAVAILABLE/i
export type SessionCatalogPages = Map<string, CatalogSnapshot>
type CatalogView = 'threads' | 'projects'
export type SessionCatalogNavigation = { view: CatalogView; query: string; expandedProjects: ReadonlySet<string>; openCollapsed?: boolean }
export const initialCatalogNavigation: SessionCatalogNavigation = { view: 'threads', query: '', expandedProjects: new Set() }
type CacheScope = { host?: string; id?: string }
type CacheEntry = { host: string; id: string; kind: 'history' | 'file' | 'image' | 'catalog'; key?: string }
type CacheBucket = { count: number; bytes: number }
type CacheUsage = { history: CacheBucket; files: CacheBucket; images: CacheBucket }
type Dictation = { state: 'starting' | 'listening' | 'review'; text: string; level: number }
type DictationEvent = { type: 'state'; state: 'listening' | 'stopped' } |
  { type: 'transcript'; text: string; final: boolean } | { type: 'meter'; level: number } | { type: 'error'; message: string }

const voice = pocket as typeof pocket & {
  startDictation?: (locale?: string) => Promise<boolean>
  stopDictation?: () => Promise<boolean>
  cancelDictation?: () => Promise<boolean>
  onDictation?: (listener: (event: DictationEvent) => void) => () => void
}

const disk: Partial<typeof pocket> = pocket

const tokenFormatter = new Intl.NumberFormat('zh-CN')
const messageTimeFormatter = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
const messageDateFormatter = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' })
const messageYearFormatter = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' })
const messageFullFormatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false })
const catalogDateFormatter = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' })
const goalLabels: Record<string, string> = {
  active: '进行中', paused: '已暂停', blocked: '已阻塞', complete: '已完成', budgetLimited: '预算已用尽', usageLimited: '用量受限',
}

function parentDirectory(path: string) {
  const trimmed = path.replace(/[\\/]+$/, '')
  const end = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return end >= 0 ? trimmed.slice(0, Math.max(1, end)) : ''
}

const shortPath = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) || path
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
  .replace(/^Error invoking remote method '[^']+': Error: /, '')
const activityLabel = (kind?: string) => ({
  commandExecution: '命令执行', fileChange: '文件变更', mcpToolCall: '工具调用', reasoning: '推理',
  dynamicToolCall: '工具调用', collabAgentToolCall: '子代理', subAgentActivity: '子代理', webSearch: '网页搜索',
  plan: '计划', error: '错误', imageView: '图片', imageGeneration: '生成图片', contextCompaction: '上下文已压缩',
}[kind || ''] || 'Codex 活动')


function ContextMeter({ usage }: { usage?: ContextUsage | null }) {
  const tooltip = useId()
  const used = typeof usage?.used === 'number' && Number.isFinite(usage.used) && usage.used >= 0 ? usage.used : undefined
  const capacity = typeof usage?.capacity === 'number' && Number.isFinite(usage.capacity) && usage.capacity > 0 ? usage.capacity : undefined
  const percent = used !== undefined && capacity !== undefined
    ? Math.min(100, Math.max(0, Math.round(used / capacity * 100))) : undefined
  return <div className="session-context-anchor">
    <span className={'session-context-ring' + (percent !== undefined && percent >= 85 ? ' near-limit' : '')}
      tabIndex={0} aria-label="上下文用量" aria-describedby={tooltip}>
      <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
        <circle cx="10" cy="10" r="7.4" className="session-context-track" />
        {percent === undefined ? <text x="10" y="13.4" textAnchor="middle">?</text> :
          <circle cx="10" cy="10" r="7.4" className="session-context-value" pathLength="100"
            strokeDasharray={`${percent} 100`} transform="rotate(-90 10 10)" />}
      </svg>
    </span>
    <div id={tooltip} className="session-context-tooltip" role="tooltip">
      <strong>上下文窗口</strong>
      {percent !== undefined && used !== undefined && capacity !== undefined
        ? <><span>{percent}% 已用 · {100 - percent}% 剩余</span><span>{tokenFormatter.format(used)} / {tokenFormatter.format(capacity)} token</span></>
        : used !== undefined ? <><span>已用 {tokenFormatter.format(used)} token</span><span>Codex 未报告窗口容量</span></>
          : <span>Codex 暂未报告用量</span>}
    </div>
  </div>
}

function chatActor(thread?: Thread | null, agent?: TeamAgent) {
  if (thread && (thread.agentNickname || thread.agentRole || thread.parentThreadId)) {
    return { name: thread.agentNickname || thread.agentRole || 'Codex 子代理', identity: thread.id }
  }
  return { name: agent?.name || 'Codex', identity: agent?.id || 'Codex', icon: agent?.icon }
}

function threadTime(value?: number | string) {
  if (!value) return ''
  const milliseconds = typeof value === 'number' && value < 1e11 ? value * 1000 : value
  const date = new Date(milliseconds)
  if (Number.isNaN(date.getTime())) return ''
  const today = new Date()
  return date.toDateString() === today.toDateString()
    ? messageTimeFormatter.format(date)
    : catalogDateFormatter.format(date)
}

function isActive(status: unknown) {
  return status === 'active' || typeof status === 'object' && status !== null && 'type' in status && status.type === 'active'
}

function localPath(link: string) {
  return localReferencePath(link, '') !== undefined
}

function webImageLink(link?: string) {
  if (!link || !/^https:\/\//i.test(link)) return false
  try { return artifactKind(new URL(link).pathname) === 'image' } catch { return false }
}

function sessionScope(host: HostProfile, paneId?: string) {
  return JSON.stringify(paneId ? [host.id, host.alias || '', paneId] : [host.id, host.alias || ''])
}

type SessionPreference = 'drafts' | 'selection' | 'directory' | 'draft-inputs' | 'positions' | 'stopped' | 'references'

function storageKey(scope: string, name: SessionPreference) {
  return 'codex-pocket.desktop.' + name + '.' + scope
}

function readPreference(scope: string, name: SessionPreference) {
  try { return window.localStorage.getItem(storageKey(scope, name)) || '' } catch { return '' }
}

function writePreference(scope: string, name: SessionPreference, value: string) {
  try { window.localStorage.setItem(storageKey(scope, name), value); return true } catch { return false }
}

function readStored<T>(scope: string, name: SessionPreference, fallback: T): T {
  try { return JSON.parse(readPreference(scope, name) || 'null') ?? fallback }
  catch { return fallback }
}

function savedDraftInputs(scope: string): { attachments?: Record<string, Attachment[]>; skills?: Record<string, SkillReference[]> } {
  try { return JSON.parse(readPreference(scope, 'draft-inputs') || '{}') || {} } catch { return {} }
}

function readDrafts(scope: string) {
  try {
    const value: unknown = JSON.parse(readPreference(scope, 'drafts') || '{}')
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, string>
  } catch { /* Draft storage is optional. */ }
  return {}
}

const draftStoragePrefix = 'codex-pocket.desktop.drafts.'
const draftChanged = 'pocket:session-drafts-changed'

function catalogDraftKeys() {
  const result = new Set<string>()
  try {
    for (const key of Object.keys(window.localStorage)) {
      if (!key.startsWith(draftStoragePrefix)) continue
      const scope = key.slice(draftStoragePrefix.length)
      const [hostId, alias] = JSON.parse(scope)
      if (typeof hostId !== 'string' || typeof alias !== 'string') continue
      for (const [id, draft] of Object.entries(readDrafts(scope))) {
        if (id !== 'new' && typeof draft === 'string' && draft.trim()) result.add(chatActivityKey(alias, id))
      }
    }
  } catch { /* Draft storage is optional. */ }
  return result
}

function formatBytes(bytes: number) {
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1) + ' GB'
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB'
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return bytes + ' B'
}

function CacheNumbers({ usage }: { usage: CacheUsage }) {
  const metrics = [
    ['历史记录', usage.history],
    ['文件', usage.files],
    ['图片', usage.images],
  ] as const
  return <dl className="session-cache-numbers">
    {metrics.map(([name, metric]) => <div key={name}><dt>{name}</dt><dd>{formatBytes(metric.bytes)} <small>· {metric.count} 项</small></dd></div>)}
  </dl>
}

function DownloadProgress({ transfer, cancel }: { transfer: DownloadState; cancel: () => void }) {
  if (transfer.status === 'completed') return null
  const downloading = transfer.status === 'preparing' || transfer.status === 'downloading'
  const message = transfer.status === 'preparing' ? '正在准备下载' :
    transfer.status === 'downloading' ? `${formatBytes(transfer.received)} / ${formatBytes(transfer.total)}` :
      transfer.status === 'cancelled' ? '下载已暂停，可选择相同保存位置继续。' :
        transfer.error || '下载失败。'
  return <div className="session-download-status" role="status">
    <div><Download size={14} /><span>{message}</span>{downloading && <button className="session-quiet" type="button" onClick={cancel}>停止下载</button>}</div>
    {downloading && <progress aria-label="下载进度" max={transfer.total || 1} value={transfer.total ? transfer.received : undefined} />}
  </div>
}

function upsertMessage(items: Message[], message: Message, append = false) {
  const index = items.findIndex(item => item.id === message.id)
  if (index < 0) return [...items, message]
  const previous = items[index]
  if (!previous) return items
  const next = [...items]
  next[index] = { ...previous, ...definedMessageFields(message), text: append ? previous.text + message.text : message.text || previous.text }
  return next
}

function definedMessageFields(message: Partial<Message>) {
  return Object.fromEntries(Object.entries(message).filter(([, value]) => value !== undefined && value !== null)) as Partial<Message>
}

function uniqueMessages(items: readonly Message[]) {
  const unique = new Map<string, Message>()
  for (const item of items) {
    const previous = unique.get(item.id)
    unique.set(item.id, previous ? { ...previous, ...definedMessageFields(item), text: item.text || previous.text } : item)
  }
  return [...unique.values()]
}

function sameSnapshotValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
  const before = a as Record<string, unknown>
  const after = b as Record<string, unknown>
  const keys = Object.keys(before)
  return keys.length === Object.keys(after).length && keys.every(key => Object.hasOwn(after, key) && sameSnapshotValue(before[key], after[key]))
}

function retainHistoryRows(current: Message[], next: Message[]) {
  const previous = new Map(current.map(message => [message.id, message]))
  const retained = next.map(message => {
    const before = previous.get(message.id)
    return before && sameSnapshotValue(before, message) ? before : message
  })
  return retained.length === current.length && retained.every((message, index) => message === current[index]) ? current : retained
}

function confirmsPrompt(item: Message, run: Run) {
  return item.role === 'user' && (item.clientId === run.id ||
    !item.clientId && !!run.turnId && item.turnId === run.turnId && item.text === run.prompt?.text)
}

function mergeRunMessages(stored: Message[], run: Run) {
  const canonical = new Map(stored.map(item => [item.id, item]))
  const before = new Map<string, Message[]>()
  const prompt = run.prompt
  let pending = prompt && !stored.some(item => confirmsPrompt(item, run)) && !run.messages.some(item => confirmsPrompt(item, run)) ? [prompt] : []
  for (const live of run.messages) {
    const record = canonical.get(live.id)
    if (!record) {
      if (!run.confirmedIds?.has(live.id)) pending.push(live)
      continue
    }
    if (pending.length) { before.set(record.id, pending); pending = [] }
    if (run.confirmedIds?.has(live.id)) continue
    canonical.set(record.id, {
      ...record, ...definedMessageFields(live),
      text: live.text.length > record.text.length ? live.text : record.text,
      detail: (live.detail?.length || 0) > (record.detail?.length || 0) ? live.detail : record.detail,
      images: (live.images?.length || 0) > (record.images?.length || 0) ? live.images : record.images,
    })
  }
  return [...[...canonical.values()].flatMap(item => [...(before.get(item.id) || []), item]), ...pending]
}

const itemTime = (value?: number | string | null) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined

function isActivityError(message: Message) {
  return message.kind === 'error' || message.failed === true || message.status === 'failed' || message.status === 'declined' ||
    (typeof message.exitCode === 'number' && message.exitCode !== 0)
}

const TranscriptClock = memo(function TranscriptClock({ timestamp, label }: { timestamp?: number | null; label: string }) {
  const milliseconds = itemTime(timestamp)
  if (!milliseconds) return null
  const date = new Date(milliseconds)
  if (Number.isNaN(date.getTime())) return null
  const today = new Date()
  const dateLabel = date.toDateString() !== today.toDateString()
    ? (date.getFullYear() === today.getFullYear() ? messageDateFormatter : messageYearFormatter).format(date) + ' '
    : ''
  return <time className="session-message-time" dateTime={date.toISOString()} title={label + ' ' + messageFullFormatter.format(date)}>
    {dateLabel}{messageTimeFormatter.format(date)}
  </time>
})

function formatElapsed(seconds: number) {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const remainder = seconds % 60
  return [hours && `${hours} 小时`, minutes && `${minutes} 分钟`, (remainder || !seconds) && `${remainder} 秒`].filter(Boolean).join(' ')
}

function ReplyFooter({ message, streaming, turn }: { message: Message; streaming: boolean; turn?: TurnTiming }) {
  const itemStart = itemTime(message.startedAt)
  const itemEnd = itemTime(message.completedAt)
  const turnEnd = !streaming && !turn?.active ? turn?.completedAt : undefined
  const duration = !streaming && turn && !turn.active && !turn.hasProcess ? turn.durationSeconds : undefined
  const time = itemEnd ?? turnEnd ?? itemStart
  if (!time && (streaming || !message.text.trim())) return null
  return <footer className="session-message-actions">
    {duration !== undefined && <span>用时 {formatElapsed(duration)}</span>}
    {duration !== undefined && time && <span aria-hidden="true">·</span>}
    <TranscriptClock timestamp={time} label={itemEnd ? '回复完成' : turnEnd ? '轮次结束' : '回复开始'} />
    {!streaming && message.text.trim() && <CopyButton value={message.text} title="复制回复" />}
  </footer>
}

function updateRun(previous: Run, event: Event): Run {
  const run = { ...previous, threadId: event.sessionId || event.thread?.id || previous.threadId, turnId: event.turnId || previous.turnId,
    previousSessionId: event.previousSessionId || previous.previousSessionId, continuity: event.continuity || previous.continuity }
  const time: MessageTime = {
    turnId: run.turnId, startedAt: itemTime(event.startedAt), completedAt: itemTime(event.completedAt),
    turnStartedAt: event.turnStartedAt, turnCompletedAt: event.turnCompletedAt, turnDurationMs: event.turnDurationMs,
  }
  if (time.turnStartedAt != null || time.turnCompletedAt != null || time.turnDurationMs != null) {
    run.timing = {
      startedAt: time.turnStartedAt ?? run.timing?.startedAt,
      completedAt: time.turnCompletedAt ?? run.timing?.completedAt,
      durationMs: time.turnDurationMs ?? run.timing?.durationMs,
    }
  }
  const requestId = event.id === undefined ? undefined : String(event.id)
  if (event.type === 'request' && requestId && event.method && !run.requests.some(request => request.id === requestId)) {
    run.requests = [...run.requests, { id: requestId, method: event.method, params: event.params || {} }]
  }
  if (event.type === 'requestResolved') run.requests = run.requests.filter(request => request.id !== requestId)
  if ((event.type === 'activity' || event.type === 'userMessage') && event.item && typeof event.item.id === 'string' && typeof event.item.text === 'string') {
    run.messages = upsertMessage(run.messages, { ...time, ...event.item, id: event.item.id, text: event.item.text, role: event.type === 'userMessage' ? 'user' : 'activity' })
  }
  if (event.type === 'message' && event.itemId) {
    const text = event.text ?? (typeof event.delta === 'string' ? event.delta : '')
    run.messages = upsertMessage(run.messages, { id: event.itemId, role: 'assistant', text, phase: event.phase, streaming: !event.final && !time.completedAt, ...time }, event.text == null && !event.final && !!event.delta)
  }
  if (event.type === 'status' && event.status) {
    run.status = event.status
    run.error = event.error
    run.sendStage = event.sendStage
    if (event.status !== 'running') run.requests = []
    if (event.output && event.itemId) {
      run.messages = upsertMessage(run.messages, { id: event.itemId, role: 'assistant', text: event.output, phase: event.phase, streaming: false, ...time })
    }
    if (event.status !== 'running' && run.timing) {
      const { startedAt, completedAt, durationMs } = run.timing
      run.messages = run.messages.map(message => message.turnId === run.turnId ? {
        ...message,
        turnStartedAt: startedAt ?? message.turnStartedAt,
        turnCompletedAt: completedAt ?? message.turnCompletedAt,
        turnDurationMs: durationMs ?? message.turnDurationMs,
      } : message)
    }
  }
  return run
}

type MarkdownSourceNode = {
  type: string
  position?: { start: { offset?: number }; end: { offset?: number } }
  children?: MarkdownSourceNode[]
}

function remarkMathDelimiters(this: Processor) {
  const parse = this.parser
  if (!parse) return

  this.parser = (source, file) => {
    const parsed = parse(source, file)
    if (!(source.includes('\\(') && source.includes('\\)')) && !(source.includes('\\[') && source.includes('\\]'))) return parsed
    const protectedNodes = new Set(['code', 'inlineCode', 'math', 'inlineMath', 'html', 'link', 'image', 'definition'])
    const convert = (text: string) => text.replace(/\\\\|\\\[([\s\S]+?)\\\]|\\\(([^\r\n]+?)\\\)/g, (original, display?: string, inline?: string) => {
      const contents = (display ?? inline)?.trim()
      if (!contents) return original
      const minWidth = display !== undefined ? 2 : 1
      const width = (contents.match(/\$+/g) ?? []).reduce((largest, run) => Math.max(largest, run.length + 1), minWidth)
      const delimiter = '$'.repeat(width)
      return display !== undefined
        ? '\n\n' + delimiter + '\n' + contents + '\n' + delimiter + '\n\n'
        : delimiter + contents + delimiter
    })
    let normalized = ''
    let offset = 0
    function preserve(node: MarkdownSourceNode) {
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      if (protectedNodes.has(node.type) && start !== undefined && end !== undefined) {
        normalized += convert(source.slice(offset, start)) + source.slice(start, end)
        offset = end
      } else {
        node.children?.forEach(preserve)
      }
    }
    preserve(parsed)
    normalized += convert(source.slice(offset))
    return normalized === source ? parsed : parse(normalized, file)
  }
}

export function Markdown({ text, openFile, onFileContextMenu, imageSource, imageDirectory, visualizationSource, changedLines, sourcePositions, tableTools }: {
  text: string; openFile?: (path: string) => void; onFileContextMenu?: FileContextMenu; imageSource?: ImageSource;
  imageDirectory?: string; visualizationSource?: ImageSource; changedLines?: number[]; sourcePositions?: boolean; tableTools?: boolean
}) {
  const openReference = useRef(openFile)
  openReference.current = openFile
  const contextReference = useRef(onFileContextMenu)
  contextReference.current = onFileContextMenu
  const visual = text.includes(visualizationMarker) ? visualizationSource : undefined
  const visualReference = useRef(visual)
  visualReference.current = visual
  const canOpenFile = !!openFile
  const components = useMemo<Components>(() => ({
    figure: ({ node, children }) => {
      const { dataVisualization: path, dataTitle, dataWide } = node?.properties || {}
      if (typeof path !== 'string') return <figure>{children}</figure>
      const source = visualReference.current?.(path, imageDirectory)
      if (source?.kind !== 'html') return <span>无法定位图表文件</span>
      return <InlineVisualization key={artifactKey(source)} source={source} title={typeof dataTitle === 'string' ? dataTitle : undefined}
        wide={dataWide === true} openFile={canOpenFile ? () => openReference.current?.(path) : undefined}
        context={event => contextReference.current?.(path, event)} />
    },
    a: ({ children, href, node }) => {
      const linked = <LinkedImageContext.Provider value>{children}</LinkedImageContext.Provider>
      const withImage = node?.children.some(child => child.type === 'element' && child.tagName === 'img')
      const label = typeof children === 'string' ? children : undefined
      const chat = resolveChatHref(href)
      if (chat) return <a href={href} onClick={event => {
        event.preventDefault()
        window.dispatchEvent(new CustomEvent(openChatLinkEvent, { detail: chat }))
      }}>{linked}</a>
      const knowledge = resolveKnowledgeHref(href)
      if (knowledge) return <a href="#" onClick={event => {
        event.preventDefault()
        window.dispatchEvent(new CustomEvent(openKnowledgeEvent, { detail: knowledge }))
      }}>{linked}</a>
      if (href && localPath(href) && canOpenFile) {
        const open = (path: string) => openReference.current?.(path)
        const context = (path: string, event: ArtifactContextEvent) => contextReference.current?.(path, event)
        const link = <a href="#" {...artifactContextTrigger(event => context(href, event))}
          onClick={event => { event.preventDefault(); open(href) }}>{linked}</a>
        // Codex often emits a normal file link for a generated image.
        const source = imageSource?.(href, imageDirectory)
        if (source?.kind !== 'image' || withImage) return link
        return <span className="inline-artifact-captioned">
          <InlineArtifactImage reference={href} label={label}
            source={source} openFile={open} onFileContextMenu={context} />
          {link}
        </span>
      }
      const link = <a href={href} target="_blank" rel="noreferrer" onClick={href && /^https?:\/\//i.test(href) ? event => {
        event.preventDefault()
        void pocket.openLink(href).catch(() => {})
      } : undefined}>{linked}</a>
      return href && webImageLink(href) && !withImage ? <span className="inline-artifact-captioned">
        <InlineArtifactImage reference={href} label={label} />{link}
      </span> : link
    },
    img: ({ alt, src, title }) => typeof src === 'string' && src ? <InlineArtifactImage reference={src}
      label={alt} title={title} source={imageSource?.(src, imageDirectory)}
      openFile={canOpenFile ? path => openReference.current?.(path) : undefined}
      onFileContextMenu={(path, event) => contextReference.current?.(path, event)} /> : null,
    code: ({ className, children }) => !className && typeof children === 'string' && canOpenFile && isInlineArtifactReference(children)
      ? <button type="button" className="session-inline-link" {...artifactContextTrigger(event => contextReference.current?.(children, event))}
        onClick={() => openReference.current?.(children)}><code>{children}</code></button>
      : <code className={className}>{children}</code>,
    table: ({ children }) => tableTools ? <PreviewTable>{children}</PreviewTable> : <div className="session-table-scroll" tabIndex={0} role="region" aria-label="表格">
      <table>{children}</table>
    </div>,
    pre: ({ node }) => {
      const code = node?.children.find(child => child.type === 'element' && child.tagName === 'code')
      const value = code?.type === 'element' ? code.children.flatMap(child => child.type === 'text' ? [child.value] : []).join('') : ''
      const classNames = code?.type === 'element' && Array.isArray(code.properties.className) ? code.properties.className : []
      const language = classNames.find(item => typeof item === 'string' && item.startsWith('language-'))?.toString().slice('language-'.length)
      const block = <ChatCodeBlock value={value} language={language} />
      return node?.properties.dataDocumentChanged ? <div data-document-changed>{block}</div> : block
    },
  }), [canOpenFile, imageDirectory, imageSource, tableTools])

  const positions = useMemo(() => sourcePositions ? () => (tree: unknown) => {
    type Node = { type: string; children?: Node[]; position?: { start: { line: number } }; properties?: Record<string, unknown> }
    function visit(node: Node) {
      const line = node.position?.start.line
      if (line && node.type === 'element' && node.properties) node.properties.dataMarkdownLine = line
      node.children?.forEach(visit)
    }
    visit(tree as Node)
  } : undefined, [sourcePositions])
  const review = useMemo(() => changedLines?.length ? () => markDocumentChanges(changedLines) : undefined, [changedLines])
  return useMemo(() => <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath, ...(visual ? [remarkVisualizations] : []), remarkMathDelimiters]}
    rehypePlugins={[rehypeMarkdownDetails, ...(positions ? [positions] : []), ...(review ? [review] : []), [rehypeKatex, { trust: false, strict: 'ignore', maxSize: 20, maxExpand: 500 }]]}
    urlTransform={(url, key) => key === 'href' && (resolveKnowledgeHref(url) || resolveChatHref(url)) ? url
      : key === 'src' && isInlineImageData(url) ? url
      : (key === 'href' || key === 'src') && localPath(url) && canOpenFile ? url : defaultUrlTransform(url)}
    components={components}>{text}</ReactMarkdown>, [canOpenFile, components, positions, review, text, visual])
}

function ChatCodeBlock({ value, language }: { value: string; language?: string }) {
  const [wrapped, setWrapped] = useState(true)
  const [numbered, setNumbered] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const lineCount = value.split('\n').length - Number(value.endsWith('\n'))
  const long = lineCount > 22 || value.length > 1600
  const block = useRef<HTMLPreElement>(null)
  const [highlight, setHighlight] = useState<{ source: string; language: string; html: string }>()
  useEffect(() => {
    if (!language || /^(?:text|plain(?:text)?)$/i.test(language) || value.length > 48000 || !block.current) return
    let active = true
    let timer: number | undefined
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return
      observer.disconnect()
      timer = window.setTimeout(() => {
        void import('highlight.js/lib/common').then(({ default: highlighter }) => {
          if (active && highlighter.getLanguage(language)) {
            const html = highlighter.highlight(value, { language, ignoreIllegals: true }).value
            setHighlight({ source: value, language, html })
          }
        }).catch(() => { /* The original code remains readable. */ })
      }, 150)
    })
    observer.observe(block.current)
    return () => { active = false; observer.disconnect(); window.clearTimeout(timer) }
  }, [value, language])
  const html = highlight?.source === value && highlight.language === language ? highlight.html : undefined
  return <div className="session-code">
    <div className="session-code-label"><span>{language || '代码'}</span>
      <button type="button" className="session-icon-button" aria-label="代码自动换行" aria-pressed={wrapped && !numbered}
        title={numbered ? '关闭行号后可自动换行' : wrapped ? '按原始行宽显示' : '自动换行'} disabled={numbered} onClick={() => setWrapped(!wrapped)}><WrapText size={14} /></button>
      <button type="button" className="session-icon-button" aria-label="代码行号" aria-pressed={numbered}
        title={numbered ? '隐藏行号' : '显示行号'} onClick={() => setNumbered(!numbered)}><ListOrdered size={14} /></button>
      <CopyButton value={value} title="复制代码" />
    </div>
    <pre ref={block} tabIndex={0} data-wrap={wrapped && !numbered} data-limited={long && !expanded}
      aria-label={language ? `${language} 代码` : '代码'}>
      {numbered && <span className="session-code-line-numbers" aria-hidden="true">{Array.from({ length: lineCount }, (_, index) => index + 1).join('\n')}</span>}
      {html === undefined
        ? <code className={language ? `language-${language}` : undefined}>{value}</code>
        : <code className={`language-${language}`} dangerouslySetInnerHTML={{ __html: html }} />}
    </pre>
    {long && <button type="button" className="session-inline-link session-code-expand" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? '收起代码' : '展开代码'} · {lineCount} 行</button>}
  </div>
}

function CopyButton({ value, title }: { value: string; title: string }) {
  const [copied, setCopied] = useState(false)
  const reset = useRef<number>(undefined)
  useEffect(() => () => window.clearTimeout(reset.current), [])
  return <button className="session-icon-button session-copy-button" type="button" title={copied ? '已复制' : title} aria-label={copied ? '已复制' : title} onClick={async () => {
    try {
      await pocket.copyText(value)
      setCopied(true)
      window.clearTimeout(reset.current)
      reset.current = window.setTimeout(() => setCopied(false), 1200)
    } catch { setCopied(false) }
  }}>{copied ? <Check size={14} /> : <Copy size={14} />}</button>
}

function MessageImages({ images, openFile, onFileContextMenu, imageSource }: {
  images?: Image[]; openFile: (source: string) => void; onFileContextMenu?: FileContextMenu; imageSource?: ImageSource
}) {
  if (!images?.length) return null
  return <div className="session-message-images">{images.map((image, index) =>
    <InlineArtifactImage key={index} reference={image.source} source={imageSource?.(image.source)}
      label={image.kind === 'local' ? shortPath(image.source) : '会话图片 ' + (index + 1)}
      openFile={openFile} onFileContextMenu={onFileContextMenu} />)}</div>
}

const ActivityCard = memo(function ActivityCard({ message, openFile, onFileContextMenu, imageSource, rowId, focused, resultOnly }: {
  message: Message; openFile: (path: string, cwd?: string) => void; rowId?: string; focused?: boolean; resultOnly?: boolean
  onFileContextMenu?: (path: string, event: ArtifactContextEvent, cwd?: string) => void
  imageSource?: (path: string, cwd?: string) => ArtifactSource | undefined
}) {
  const failed = isActivityError(message)
  const title = message.kind === 'error' ? '错误' : activityLabel(message.kind) + (failed ? '失败' : '')
  const output = !resultOnly && [message.text, message.detail].filter(Boolean).join('\n\n')
  const open = (path: string) => openFile(path, message.cwd)
  const resolve = (path: string) => imageSource?.(path, message.cwd)
  const context = (path: string, event: ArtifactContextEvent) => onFileContextMenu?.(path, event, message.cwd)
  return <article tabIndex={-1} className={`session-activity-item ${failed ? 'session-activity-error' : ''}`}
    data-session-row={rowId} data-session-message={message.id} data-evidence-focused={focused || undefined}>
    <header>
      {failed ? <CircleAlert size={14} /> : message.kind === 'plan' ? <ListOrdered size={14} /> : resultOnly ? <ImagePlus size={14} /> : <Terminal size={13} />}
      <strong>{title}</strong>
      {failed && typeof message.exitCode === 'number' && <small>退出码 {message.exitCode}</small>}
      <TranscriptClock timestamp={message.completedAt ?? message.startedAt} label="活动时间" />
      {output && <CopyButton value={output} title="复制活动输出" />}
    </header>
    {message.kind === 'plan' && message.text ? <div className="session-message-body"><Markdown text={message.text} openFile={open}
      imageSource={imageSource} imageDirectory={message.cwd} onFileContextMenu={context} /></div>
      : output && <pre>{output}</pre>}
    <MessageImages images={message.images} openFile={open} imageSource={resolve} onFileContextMenu={context} />
  </article>
})

const processActionLabels: Partial<Record<ProcessActionKind, string>> = {
  command: '运行了命令', file: '编辑了文件', read: '读取了文件', list: '查看了目录', search: '搜索了内容',
  tool: '使用了工具',
}

function ProcessActions({ actions, running, reveal, children }: {
  actions: ProcessActionKind[]; running: boolean; reveal: boolean; children: () => ReactNode
}) {
  const [opened, setOpened] = useState(false)
  const labels = actions.map(action => processActionLabels[action]).filter(label => label !== undefined)
  const ActionIcon = actions.includes('file') ? Pencil : actions.includes('search') ? Search
    : actions.includes('read') || actions.includes('list') ? FileText : Terminal
  return <details className="session-process-actions" onToggle={event => { if (event.currentTarget.open) setOpened(true) }}>
    <summary>
      <ActionIcon size={14} aria-hidden="true" />
      <span>{(running ? labels.map(label => label.replace('了', '')) : labels).join(' · ') || '执行详情'}</span>
      {running && <LoaderCircle size={12} className="session-spin" aria-label="运行中" />}
      <ChevronRight size={12} className="session-turn-chevron" aria-hidden="true" />
    </summary>
    {(opened || reveal) && <div className="session-process-output">{children()}</div>}
  </details>
}

const agentActionLabels: Record<string, string> = {
  spawnAgent: '派出 Agent', sendInput: '向 Agent 发送了消息', resumeAgent: '恢复了 Agent', closeAgent: '关闭了 Agent', wait: '等待 Agent',
}

function AgentActivity({ message, names, onOpen, focused }: {
  message: Message; names: ReadonlyMap<string, string>; onOpen: (id: string) => void; focused: boolean
}) {
  const agents = message.nativeAgents?.map(agent => agent.name ? agent : { ...agent, name: names.get(agent.id) })
  const action = message.agentAction && agentActionLabels[message.agentAction]
  return <div className="session-process-agent" tabIndex={-1} data-session-message={message.id}
    data-evidence-focused={focused || undefined}>
    {(action || !agents?.length) && <span className="session-agent-action"><Bot size={14} aria-hidden="true" />{action || '子 Agent 活动'}</span>}
    <NativeAgentBadges agents={agents} onOpen={onOpen} />
  </div>
}

function RunningTime({ startedAt }: { startedAt: number }) {
  const elapsed = () => Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
  const [seconds, setSeconds] = useState(elapsed)
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(elapsed()), 1000)
    return () => window.clearInterval(timer)
  }, [startedAt])
  return <span>已用时 {formatElapsed(seconds)}</span>
}

type TurnDetails = { messages: Message[]; cursor?: string | null; loading?: boolean; error?: string; visited: Set<string> }
const detailsKey = (marker: Message) => (marker.turnCursor ? 'live:' : 'done:') + marker.turnId

function TurnProcess({ rowId, active, startedAt, durationSeconds, count, reveal, marker, detail, load, children }: {
  rowId: string; active: boolean; startedAt?: number; durationSeconds?: number; count: number; reveal: boolean; children: () => ReactNode
  marker?: Message; detail?: TurnDetails; load: (marker: Message) => void
}) {
  const [opened, setOpened] = useState(false)
  return <details className="session-turn-process" data-session-row={rowId} open={active}
    onToggle={event => {
      const open = event.currentTarget.open
      setOpened(open)
      if (open && !active && marker && !detail && !marker.turnCursor) load(marker)
    }}>
    <summary>
      {active ? <><LoaderCircle size={13} aria-hidden="true" className="session-spin" /><span>正在处理</span>
        {startedAt !== undefined && <RunningTime key={startedAt} startedAt={startedAt} />}</>
        : <span>{durationSeconds === undefined ? marker ? '执行详情' : `${count} 项活动` : `用时 ${formatElapsed(durationSeconds)}`}</span>}
      <ChevronRight className="session-turn-chevron" size={14} aria-hidden="true" />
    </summary>
    {(active || opened || reveal) && <div className="session-turn-steps">
      {marker && (detail?.loading ? <span role="status">正在读取本轮步骤…</span>
        : detail?.error ? <span role="alert">{detail.error} <button className="session-inline-link" type="button" onClick={() => load(marker)}>重试</button></span>
        : (detail ? detail.cursor : marker.turnCursor) ? <button className="session-inline-link" type="button" onClick={() => load(marker)}>加载本轮更早的步骤</button>
        : detail && !count ? <span>本轮没有其他执行步骤</span> : null)}
      {children()}
    </div>}
  </details>
}

type ChatActor = ReturnType<typeof chatActor>
type TranscriptRow = Extract<TurnTimelineRow<Message>, { kind: 'message' }> |
  (Extract<TurnTimelineRow<Message>, { kind: 'process' }> & { marker?: Message; steps: ReturnType<typeof buildProcessTimeline<Message>> })
type TranscriptFiles = {
  openFile: (path: string, cwd?: string) => void
  contextMenu: (path: string, event: ArtifactContextEvent, cwd?: string) => void
  imageSource: ImageSource
  attachedImages: (message: Message) => Image[] | undefined
}

const TranscriptMessage = memo(function TranscriptMessage({ message, rowId, inProcess, streaming, focused, actor, turn, files, sending }: {
  message: Message; rowId?: string; inProcess: boolean; streaming: boolean; focused: boolean; actor: ChatActor; turn?: TurnTiming; files: TranscriptFiles
  sending?: string
}) {
  const user = message.role === 'user'
  const open = (path: string) => files.openFile(path, message.cwd)
  const context = (path: string, event: ArtifactContextEvent) => files.contextMenu(path, event, message.cwd)
  return <article className={`session-message session-message-${message.role}${inProcess ? ' session-process-update' : ''}`} tabIndex={-1}
    data-session-row={rowId} data-session-message={message.id} data-evidence-focused={focused || undefined}>
    {!user && !inProcess && <div className="session-message-author">
      <AgentAvatar identity={actor.identity} icon={actor.icon} size={21} />
      <strong>{actor.name}</strong>
    </div>}
    <div className="session-message-body"><Markdown text={message.text || ''} openFile={open}
      visualizationSource={message.role === 'assistant' ? files.imageSource : undefined}
      imageSource={files.imageSource} imageDirectory={message.cwd} onFileContextMenu={context} />
      <MessageImages images={files.attachedImages(message)} openFile={open} imageSource={path => files.imageSource(path, message.cwd)} onFileContextMenu={context} />
    </div>
    {user ? <footer className="session-message-actions">
      {sending ? <span className="session-working" role="status"><LoaderCircle size={12} className="session-spin" aria-hidden="true" />{sending}</span> : <>
      <TranscriptClock timestamp={message.startedAt ?? message.completedAt ?? message.turnStartedAt}
        label={message.startedAt || message.completedAt ? '消息时间' : '轮次开始'} />
      {!!message.text.trim() && <CopyButton value={message.text} title="复制提示" />}
      </>}
    </footer> : !inProcess && <ReplyFooter message={message} streaming={streaming} turn={turn} />}
  </article>
}, (before, next) => before.message === next.message && before.rowId === next.rowId && before.inProcess === next.inProcess &&
  before.streaming === next.streaming && before.focused === next.focused && before.actor === next.actor && before.files === next.files && before.sending === next.sending &&
  before.turn?.active === next.turn?.active && before.turn?.completedAt === next.turn?.completedAt &&
  before.turn?.durationSeconds === next.turn?.durationSeconds && before.turn?.hasProcess === next.turn?.hasProcess)

const ChatTranscriptRows = memo(function ChatTranscriptRows({ rows, actor, names, streamingIds, focusMessage, revealMessage, files, openRelated, details, loadDetails }: {
  details: ReadonlyMap<string, TurnDetails>; loadDetails: (marker: Message) => void
  rows: TranscriptRow[]; actor: ChatActor; names: ReadonlyMap<string, string>; streamingIds: ReadonlySet<string>
  focusMessage?: string; revealMessage?: string; files: TranscriptFiles; openRelated: (id: string) => void
}) {
  function renderMessage(message: Message, rowId?: string, turn?: TurnTiming, inProcess = false) {
    const focused = focusMessage === message.id
    if (inProcess && (message.nativeAgents?.length || message.kind === 'subAgentActivity' || message.kind === 'collabAgentToolCall')) {
      return <AgentActivity key={message.id} message={message} names={names} onOpen={openRelated} focused={focused} />
    }
    if (message.role === 'activity') return <ActivityCard key={message.id} rowId={rowId} message={message} focused={focused}
      resultOnly={inProcess && message.kind !== 'plan'} openFile={files.openFile} imageSource={files.imageSource} onFileContextMenu={files.contextMenu} />
    return <TranscriptMessage key={message.id} message={message} rowId={rowId} turn={turn} inProcess={inProcess} focused={focused}
      actor={actor} files={files} streaming={streamingIds.has(message.id) && !message.completedAt} />
  }
  return <>{rows.map(row => row.kind === 'process'
    ? <TurnProcess key={row.id} rowId={row.id} active={row.active} startedAt={row.startedAt}
      marker={row.marker} detail={row.marker && details.get(detailsKey(row.marker))} load={loadDetails}
      durationSeconds={row.durationSeconds} count={row.steps.length} reveal={!!revealMessage && row.messages.some(message => message.id === revealMessage)}>
      {() => row.steps.map(step => step.kind === 'actions'
        ? <ProcessActions key={step.id} actions={step.actions} running={row.active && step.running}
          reveal={!!revealMessage && step.messages.some(message => message.id === revealMessage)}>
          {() => step.messages.map(message => renderMessage(message))}
        </ProcessActions>
        : renderMessage(step.message, undefined, undefined, true))}
    </TurnProcess>
    : renderMessage(row.message, row.id, row.turn))}</>
})

export function RequestCard({ request, reply }: { request: Request; reply: (response: Record<string, unknown>) => Promise<void> }) {
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [failure, setFailure] = useState('')
  const questions = Array.isArray(request.params.questions) ? request.params.questions as Question[] : []
  const permissions = request.method.includes('/permissions/')
  const elicitation = request.method === 'mcpServer/elicitation/request'
  const legacy = request.method === 'applyPatchApproval' || request.method === 'execCommandApproval'
  const reason = typeof request.params.reason === 'string' ? request.params.reason : typeof request.params.message === 'string' ? request.params.message : ''
  const command = typeof request.params.command === 'string' ? request.params.command : Array.isArray(request.params.command) ? request.params.command.join(' ') : ''
  const requestedPermissions = request.params.permissions
  const actions = Array.isArray(request.params.availableDecisions) ? request.params.availableDecisions : ['accept', 'decline', 'cancel']
  const decide = async (response: Record<string, unknown>) => {
    setSubmitting(true); setFailure('')
    try { await reply(response) } catch (error) { setFailure(errorText(error)); setSubmitting(false) }
  }
  return <div className="session-request">
    <div className="session-request-head"><ShieldCheck size={16} /> <strong>{questions.length || elicitation ? 'Codex 需要你的回答' : permissions ? '权限请求' : '操作需要确认'}</strong></div>
    {reason && <p>{reason}</p>}
    {command && <pre>{command}</pre>}
    {permissions && requestedPermissions != null && <pre>{JSON.stringify(requestedPermissions, null, 2)}</pre>}
    {elicitation && <p>请在原 Codex 客户端填写此 MCP 表单。</p>}
    {questions.map(question => <fieldset className="session-question" key={question.id}>
      <legend>{question.header || question.question}</legend>
      {question.header && <p>{question.question}</p>}
      {question.options?.map(option => <button className={answers[question.id] === option.label ? 'selected' : ''} key={option.label}
        type="button" onClick={() => setAnswers(old => ({ ...old, [question.id]: option.label }))}>
        <strong>{option.label}</strong>{option.description && <small>{option.description}</small>}
      </button>)}
      {(!question.options?.length || question.isOther) && <input aria-label={question.question} type={question.isSecret ? 'password' : 'text'}
        placeholder="输入回答…" value={question.options?.some(option => option.label === answers[question.id]) ? '' : answers[question.id] || ''}
        onChange={event => setAnswers(old => ({ ...old, [question.id]: event.target.value }))} />}
    </fieldset>)}
    {failure && <small role="alert" className="session-error-text">{failure}</small>}
    <div className="session-request-actions">
      {questions.length > 0
        ? <button className="session-primary" type="button" disabled={submitting || questions.some(question => !answers[question.id]?.trim())}
          onClick={() => void decide({ answers: Object.fromEntries(questions.map(question => [question.id, { answers: [answers[question.id]] }])) })}>提交回答</button>
        : permissions
          ? <>
              <button className="session-quiet" type="button" disabled={submitting} onClick={() => void decide({ permissions: {}, scope: 'turn' })}>拒绝</button>
              <button className="session-primary" type="button" disabled={submitting || !requestedPermissions} onClick={() => void decide({ permissions: requestedPermissions, scope: 'turn' })}>本轮允许</button>
            </>
          : elicitation
            ? <button className="session-quiet" type="button" disabled={submitting} onClick={() => void decide({ action: 'cancel' })}>取消请求</button>
            : [
              { id: 'cancel', label: '停止本轮' }, { id: 'decline', label: '拒绝' }, { id: 'accept', label: '允许一次' },
            ].filter(action => actions.includes(action.id)).map(action => {
              const legacyDecision = action.id === 'accept' ? 'approved' : action.id === 'cancel' ? 'abort' : { denied: { rejection: 'User declined.' } }
              return (
              <button className={action.id === 'accept' ? 'session-primary' : 'session-quiet'} type="button" key={action.id}
                onClick={() => void decide({ decision: legacy ? legacyDecision : action.id })} disabled={submitting}>{action.label}</button>
              )
            })}
    </div>
  </div>
}

export default function Sessions(props: SessionsProps) {
  return <HostSessions key={sessionScope(props.host, props.paneId)} {...props} />
}

function rememberCatalogPage(pages: SessionCatalogPages, key: string, snapshot: CatalogSnapshot) {
  pages.delete(key)
  pages.set(key, snapshot)
  const oldest = pages.keys().next().value
  if (pages.size > 80 && oldest !== undefined) pages.delete(oldest)
}

function ProjectSessionChats({ path, regionId, term, version, recent, load, renderChat, pages, pageKey }: {
  path: string
  regionId: string
  term: string
  version: number
  recent: Thread[]
  load: (path: string, term: string, after?: string) => Promise<CatalogSnapshot>
  renderChat: (item: Thread, tab?: OpenChatEntry) => ReactNode
  pages: SessionCatalogPages
  pageKey: string
}) {
  const [page, setPage] = useState(() => pages.get(pageKey))
  const [pending, setPending] = useState(!page)
  const [error, setError] = useState<{ message: string; after?: string }>()
  const generation = useRef(0)
  const loading = useRef(false)
  const hasLoaded = useRef(false)
  const read = useCallback(async (after?: string) => {
    if (loading.current) return
    const request = ++generation.current
    loading.current = true
    setPending(true)
    setError(undefined)
    try {
      const result = await load(path, term, after)
      if (generation.current !== request) return
      const current = pages.get(pageKey)
      const next = { threads: appendCatalogThreads(after ? current?.threads || [] : [], result.threads), nextCursor: result.nextCursor }
      rememberCatalogPage(pages, pageKey, next)
      setPage(next)
    } catch (failure) {
      if (generation.current === request) setError({ message: errorText(failure), after })
    } finally {
      if (generation.current === request) {
        loading.current = false
        setPending(false)
      }
    }
  }, [load, pageKey, pages, path, term])
  useEffect(() => {
    if (hasLoaded.current || !pages.has(pageKey)) void read()
    hasLoaded.current = true
    return () => { generation.current += 1; loading.current = false }
  }, [pageKey, pages, read, version])

  const chats = page?.threads ?? recent
  return <div className="session-project-chats" id={regionId}>
    {/* Only the open-tabs section supplies a tab. Don't forward the array index. */}
    {chats.map(item => renderChat(item))}
    {pending && <div className="session-list-note" role="status"><LoaderCircle size={14} className="session-spin" />读取会话…</div>}
    {error && <div className="session-list-note session-error-text" role="alert"><span>{error.message}</span>
      <button type="button" className="session-inline-link" onClick={() => void read(error.after)}>重试</button></div>}
    {!pending && !error && !chats.length && <p className="session-list-note">{term ? '未找到匹配会话' : '暂无会话'}</p>}
    {!pending && !error && page?.nextCursor && <button type="button" className="session-list-more"
      onClick={() => void read(page.nextCursor || undefined)}>加载更多会话</button>}
  </div>
}

function HostSessions({
  host, visible = true, activePane = true, agent, workspaceAssistant, references = [], wakes, workContext, externalDraft, onExternalDraftApplied, initialDirectory, openThreadId, openRequestId, nativeRequests = [], paneId, compact: isCompact = false, sidebarHidden,
  requestedEvidence, onEvidenceHandled, onOpenRelatedThread, linkedWork, taskChatChoices, focusTaskComposer, chatActivity, unreadChats, onActivityObserved, reportTurnsBySession,
  onOpenInSplit, onOpenInWindow, onNewChatAt, onSelectionChange, onDirectoryChange, onOpenArtifact, catalogTarget, catalogAgents, catalogNavigation, onCatalogNavigation, catalogPages, onCatalogOpen, onCatalogNew, onToggleSidebar, onCreateWork, onPlanWork, onSaveAgent, onCreateWorkflow,
  openChats, onOpenChatTab, onCloseChatTab, onPinChatTab, onCloseProjectChatTabs, onMarkChatsRead, onChatChanged, onAddChatToKnowledge,
}: SessionsProps) {
  const alias = host.alias || undefined
  const scope = sessionScope(host, paneId)
  const externalCatalog = catalogTarget !== undefined
  const overlayList = !externalCatalog && (isCompact || sidebarHidden === true)
  const defaultListOpen = sidebarHidden === undefined ? !isCompact : !sidebarHidden
  const listId = useId()
  const { width: listWidth, divider: listDivider } = useResizableSidebar({
    initial: 228, label: '调整会话侧栏宽度', storageKey: 'pocket.sessions.sidebar.' + (paneId || 'primary'),
  })
  const [selectedId, setSelectedId] = useState(() => openThreadId || readPreference(scope, 'selection'))
  const [threads, setThreads] = useState<Thread[]>([])
  const [threadCursor, setThreadCursor] = useState<string | null>(null)
  const [selectedThread, setSelectedThread] = useState<Thread | null>(null)
  const [localCatalogNavigation, setLocalCatalogNavigation] = useState(initialCatalogNavigation)
  const [localCatalogPages] = useState<SessionCatalogPages>(() => new Map())
  const pages = catalogPages ?? localCatalogPages
  const { query, view: listView, expandedProjects, openCollapsed } = catalogNavigation ?? localCatalogNavigation
  const catalogKey = JSON.stringify([host.id, alias, query.trim()])
  const updateCatalogNavigation = onCatalogNavigation ?? setLocalCatalogNavigation
  const setQuery = (query: string) => updateCatalogNavigation(current => ({ ...current, query }))
  const setListView = (view: CatalogView) => updateCatalogNavigation(current => ({ ...current, view }))
  const [catalogTerm, setCatalogTerm] = useState('')
  const [directory, setDirectory] = useState(() => (!openThreadId && !workContext?.continueWorkId ? readPreference(scope, 'directory') : '') || initialDirectory || host.cwd || '')
  const [modelCatalog, setModelCatalog] = useState<{ key: string; models: NativeModel[] }>()
  const modelCatalogKey = JSON.stringify([host.id, alias])
  const models = modelCatalog?.key === modelCatalogKey ? modelCatalog.models : emptyModels
  const [draftModel, setDraftModel] = useState(agent?.model || '')
  const [draftEffort, setDraftEffort] = useState(agent?.effort || '')
  const [draftTier, setDraftTier] = useState(agent?.tier || '')
  const [nativeDetails, setNativeDetails] = useState<SessionDetails>()
  const [settingsPending, setSettingsPending] = useState<string>()
  const [compacting, setCompacting] = useState<string>()
  const [drafts, setDrafts] = useState(() => readDrafts(scope))
  const [attachments, setAttachments] = useState<Record<string, Attachment[]>>(() => savedDraftInputs(scope).attachments || {})
  const [importingImages, setImportingImages] = useState<Record<string, number>>({})
  const [imageDrag, setImageDrag] = useState(false)
  const [draftSkills, setDraftSkills] = useState<Record<string, SkillReference[]>>(() =>
    savedDraftInputs(scope).skills || {})
  const [skillQuery, setSkillQuery] = useState<string>()
  const composerToolsId = useId()
  const [history, setHistory] = useState<Message[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [artifactCursor, setArtifactCursor] = useState<string>()
  const [catalogBusy, setCatalogBusy] = useState<false | 'head' | 'more'>(false)
  const [showReferences, setShowReferences] = useState(false)
  const [referenceQuery, setReferenceQuery] = useState('')
  const [referenceIds, setReferenceIds] = useState(() => readStored<Record<string, string[]>>(scope, 'references', {}))
  const [stoppedDrafts, setStoppedDrafts] = useState(() => readStored<Record<string, StoppedDraft[]>>(scope, 'stopped', {}))
  const [hasCachedHistory, setHasCachedHistory] = useState(false)
  const [connectionError, setConnectionError] = useState('')
  const [cacheDate, setCacheDate] = useState<number>()
  const [historyError, setHistoryError] = useState<{ missing: boolean; message: string }>()
  const [historyBusy, setHistoryBusy] = useState(false)
  const [historySettled, setHistorySettled] = useState(false)
  const [evidenceFeedback, setEvidenceFeedback] = useState<{ threadId: string; text: string }>()
  const [evidenceMarker, setEvidenceMarker] = useState<{ threadId: string; messageId: string }>()
  const [find, setFind] = useState<{ threadId: string; query: string; index: number; prompts: boolean; bookmarks?: boolean }>()
  const findInput = useRef<HTMLInputElement>(null)
  const [messageMenu, setMessageMenu] = useState<{ anchor: MenuAnchor; message: Message; threadId: string }>()
  const bookmarksKey = 'pocket.chat.bookmarks.' + host.id
  const branchKey = 'pocket.chat.branches.' + host.id
  const [bookmarks, setBookmarks] = useState(() => loadLocalWork<Record<string, Record<string, string>>>(bookmarksKey, {}))
  const [bookmarkDraft, setBookmarkDraft] = useState<{ threadId: string; id: string; text: string }>()
  const [branches, setBranches] = useState(() => loadLocalWork<{ from: { id: string; cwd: string; title?: string }; to: { id: string; cwd: string; title?: string } }[]>(branchKey, []))
  const [forking, setForking] = useState(false)
  const [catalogSelection, setCatalogSelection] = useState<ReadonlySet<string>>(new Set())
  const lastCatalogPick = useRef<string>(undefined)
  const [closedOpenGroups, setClosedOpenGroups] = useState<ReadonlySet<string>>(new Set())
  const [catalogError, setCatalogError] = useState<CatalogError>()
  const catalogFailures = useRef(0)
  const recentActivity = useRef<(() => void) | undefined>(undefined)
  const [chatError, setChatError] = useState('')
  const [notice, setNotice] = useState('')
  const [workComposerBusy, setWorkComposerBusy] = useState(false)
  const [catalogVersion, setCatalogVersion] = useState(0)
  const [runs, setRuns] = useState<Record<string, Run>>({})
  const [pendingSend, setPendingSend] = useState<{ key: string; message: Message; queue: boolean }>()
  const launching = !!pendingSend
  const submittingMessage = useRef(false)
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [queuePending, setQueuePending] = useState<string>()
  const queueRead = useRef(0)
  const [queueDrag, setQueueDrag] = useState<{ threadId: string; source: string; target?: string }>()
  const [queuePreview, setQueuePreview] = useState<{ threadId: string; item: QueueItem }>()
  const [queueMerge, setQueueMerge] = useState<{ threadId: string; item: QueueItem }>()
  const [expandedComposer, setExpandedComposer] = useState(false)
  const [selectedQuote, setSelectedQuote] = useState<{ threadId: string; text: string; messageId?: string }>()
  const [interruptTarget, setInterruptTarget] = useState<{ threadId: string; turnId: string; item: QueueItem }>()
  const [goal, setGoal] = useState<Goal | null>(null)
  const [goalBusy, setGoalBusy] = useState(false)
  const goalVersion = useRef(0)
  const goalMutation = useRef(false)
  const goalDialogThread = useRef('')
  const [goalBudget, setGoalBudget] = useState('')
  const initialGoalBudget = useRef('')
  const [goalDirectory, setGoalDirectory] = useState('')
  const [menu, setMenu] = useState(false)
  const [contextMenu, setContextMenu] = useState<CatalogMenu | null>(null)
  const [threadTarget, setThreadTarget] = useState<{ thread: Thread; host: HostProfile } | null>(null)
  const [dialog, setDialog] = useState<'directory' | 'goal' | 'clear-goal' | 'rename' | 'delete' | 'image' | 'cache' | 'clear-queue' | null>(null)
  const [cacheUsage, setCacheUsage] = useState<{ current?: CacheUsage; all?: CacheUsage }>({})
  const [clearAll, setClearAll] = useState(false)
  const [dialogInput, setDialogInput] = useState('')
  const [dialogError, setDialogError] = useState('')
  const [dialogBusy, setDialogBusy] = useState(false)
  const [preview, setPreview] = useState<FilePreview | 'loading' | null>(null)
  const [previewSource, setPreviewSource] = useState<FileSource | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [savingFile, setSavingFile] = useState(false)
  const [download, setDownload] = useState<DownloadState | null>(null)
  const [listOpen, setListOpen] = useState(defaultListOpen)
  const receivesCatalog = externalCatalog ? !!catalogTarget : visible && listOpen
  const [otherDrafts, setOtherDrafts] = useState<ReadonlySet<string>>(new Set())
  const draftSignature = useRef('')
  useEffect(() => {
    if (!receivesCatalog) return
    const sync = () => setOtherDrafts(catalogDraftKeys())
    const crossWindow = (event: StorageEvent) => { if (!event.key || event.key.startsWith(draftStoragePrefix)) sync() }
    sync()
    window.addEventListener(draftChanged, sync)
    window.addEventListener('storage', crossWindow)
    return () => { window.removeEventListener(draftChanged, sync); window.removeEventListener('storage', crossWindow) }
  }, [receivesCatalog])
  const presentation = useRef({ visible, receivesCatalog })
  presentation.current = { visible, receivesCatalog }
  const activityObserver = useRef(onActivityObserved)
  activityObserver.current = onActivityObserved
  const focusedTaskRequest = useRef<string | number>(undefined)
  const storedPositions = useRef<Record<string, ScrollPosition> | null>(null)
  const readPositions = storedPositions.current ??= readStored<Record<string, ScrollPosition>>(scope, 'positions', {})
  const [atBottom, setAtBottom] = useState(() => !readPositions[selectedId])
  const followsLiveEnd = useRef(atBottom)
  const lastTranscriptScroll = useRef({ top: 0, end: 0 })
  const transcriptInputUntil = useRef(0)
  const [dictation, setDictation] = useState<Dictation | null>(null)
  const transcript = useRef<HTMLDivElement>(null)
  const transcriptInner = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const promptHistory = useRef<{ key: string; entries: string[]; index: number }>(undefined)
  const listSearch = useRef<HTMLInputElement>(null)
  const listToggle = useRef<HTMLButtonElement>(null)
  const selectionCallback = useRef(onSelectionChange)
  const directoryCallback = useRef(onDirectoryChange)
  const runBook = useRef<Record<string, Run>>({})
  const openingWork = useRef(false)
  const earlyEvents = useRef(new Map<string, Event[]>())
  const selection = useRef(selectedId)
  const historyGeneration = useRef(0)
  const latestHistoryRequest = useRef<{ generation: number; followUp: boolean }>(undefined)
  const activeHistoryCache = useRef<{ id: string; at: number }>(undefined)
  useEffect(() => () => { historyGeneration.current += 1 }, [])
  const olderLoaded = useRef(false)
  const pagesLoaded = useRef(0)
  const latestHistoryLoaded = useRef(false)
  const latestHistoryAt = useRef(0)
  const pendingPosition = useRef<ScrollPosition | undefined>(readPositions[selectedId])
  const positionWriter = useMemo(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    function flush() {
      if (timer === undefined) return
      clearTimeout(timer)
      timer = undefined
      writePreference(scope, 'positions', JSON.stringify(readPositions))
    }
    return { flush, queue() { timer ??= setTimeout(flush, 160) } }
  }, [readPositions, scope])
  useEffect(() => {
    const hidden = () => { if (document.hidden) positionWriter.flush() }
    window.addEventListener('pagehide', positionWriter.flush)
    document.addEventListener('visibilitychange', hidden)
    return () => {
      positionWriter.flush()
      window.removeEventListener('pagehide', positionWriter.flush)
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [positionWriter])
  const submitted = useRef(new Map<string, StoppedDraft>())
  const stopped = useRef(new Set<string>())
  const errorRow = useRef<HTMLDetailsElement>(null)
  const olderLoading = useRef(false)
  const olderAnchor = useRef<HistoryAnchor | null>(null)
  const consumedCursors = useRef(new Set<string>())
  const automaticCursor = useRef<string | null>(null)
  const evidenceSearch = useRef<{ key: string; cursors: Set<string>; done: boolean }>(undefined)
  const evidencePinned = useRef(false)
  const historyReadFailed = useRef(false)
  const threadGeneration = useRef(0)
  const connectedCatalog = useRef<string | undefined>(undefined)
  const previewGeneration = useRef(0)
  const cacheGeneration = useRef(0)
  const dictationDraft = useRef('')
  const downloadId = useRef('')
  const appliedExternal = useRef('')
  const pendingEdits = useRef(new Map<string, { id: string; key: string }>())
  const draftStored = useRef(false)

  const thread = selectedThread?.id === selectedId ? selectedThread : threads.find(item => item.id === selectedId)
  const parentThreadId = thread?.parentThreadId
  const cwd = thread?.cwd || directory
  const evidence = requestedEvidence?.threadId === selectedId ? requestedEvidence : undefined
  const focusMessage = evidenceMarker?.threadId === selectedId ? evidenceMarker.messageId : undefined
  const evidenceText = evidenceFeedback?.threadId === selectedId ? evidenceFeedback.text
    : evidence && (evidenceSearch.current?.key !== evidence.key || !evidenceSearch.current.done) ? '正在定位聊天记录…' : undefined
  const draftKey = selectedId || 'new'
  const sending = pendingSend?.key === draftKey ? pendingSend : undefined
  const draft = drafts[draftKey] || ''
  const preparationWorkspace = workContext?.workspaceId
  const preparationLocation = workContext?.assistantLocation
  const canPrepareChat = !thread?.archived && thread?.canAcceptDirectInput !== false && thread?.status !== 'active'
  useEffect(() => {
    if (!visible || !activePane || !selectedId || !preparationWorkspace || !canPrepareChat) return
    const options = { id: selectedId, host: alias, agentId: agent?.id, workContext: {
      workspaceId: preparationWorkspace, hostId: host.id, assistantLocation: preparationLocation,
    } }
    let disposed = false
    let timer: number | undefined
    const prepare = async () => {
      const ready = await pocket.prepareCodexChat(options).catch(() => false)
      if (!disposed && !ready) timer = window.setTimeout(prepare, 15_000)
    }
    void prepare()
    return () => {
      disposed = true
      window.clearTimeout(timer)
    }
  }, [visible, activePane, selectedId, preparationWorkspace, preparationLocation, alias, agent?.id, host.id, canPrepareChat])
  useEffect(() => {
    if (!visible || !activePane || !selectedId) return
    const focusDraft = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; hostId: string }>).detail
      if (detail?.id === selectedId && detail.hostId === host.id) composer.current?.focus({ preventScroll: true })
    }
    window.addEventListener('pocket:focus-chat-draft', focusDraft)
    return () => window.removeEventListener('pocket:focus-chat-draft', focusDraft)
  }, [activePane, host.id, selectedId, visible])
  const followUp = !selectedId && workContext?.continueWorkId
    ? references.find(entry => entry.id === 'task:' + workContext.continueWorkId) : undefined
  const chosenReferences = (referenceIds[draftKey] || []).flatMap((id) => references.find((entry) => entry.id === id) || [])
  const recoverable = stoppedDrafts[draftKey]?.[0]
  const attached = attachments[draftKey] || []
  const [quickAttachment, setQuickAttachment] = useState<ArtifactSource>()
  const images = attached.map(item => item.source)
  const skills = draftSkills[draftKey] || []
  const observed = nativeDetails?.id === selectedId ? nativeDetails : undefined
  const profile: ModelSettings = { model: thread?.model, effort: thread?.effort, tier: thread?.tier, ...observed?.settings }
  const contextUsage = observed && 'contextUsage' in observed ? observed.contextUsage : thread?.contextUsage
  const model = selectedId ? profile.model || '' : draftModel
  const effort = selectedId ? profile.effort || '' : draftEffort
  const tier = selectedId ? profile.tier || '' : draftTier
  const catalogModel = models.find(item => item.model === model || item.id === model)
  const selectedModel = catalogModel || (!selectedId && !model ? models.find(item => item.isDefault) : undefined)
  const modelValue = model ? catalogModel?.model || catalogModel?.id || model : ''
  const reasoningEfforts = selectedModel?.supportedReasoningEfforts || []
  const serviceTiers = modelTiers(selectedModel)
  const openRuns = useMemo(() => Object.values(runs).filter(run => selectedId
    ? run.threadId === selectedId
    : run.pendingNew && !run.threadId), [runs, selectedId])
  const running = openRuns.find(run => run.status === 'running')
  const streamingIds = useMemo(() => new Set(running?.messages.filter(message => message.streaming).map(message => message.id)), [running])
  const externalActive = isActive(thread?.status)
  const currentTurnId = running?.turnId || thread?.activeTurnId
  const processing = externalActive || !!running?.turnId || host.id === 'demo' && !!running
  const busy = !!running || launching || externalActive
  const selectedActivity = selectedId ? chatActivity?.get(chatActivityKey(alias, selectedId)) : undefined
  const showRunning = selectedActivity ?? (externalActive || !!running?.turnId)
  const queueOnly = thread?.access === 'queueOnly'
  const requestedWorkId = selectedId && selectedId === openThreadId ? workContext?.executionWorkId : undefined
  const workTargetKey = JSON.stringify([selectedId, openRequestId, requestedWorkId])
  const [workTarget, setWorkTarget] = useState<{ key: string; id?: string }>()
  const taskTargets = useMemo(() => selectedId ? taskChatChoices?.(host.id, selectedId) || [] : [], [host.id, selectedId, taskChatChoices])
  const defaultWorkId = workContext && !queueOnly ? defaultTaskChatTarget(taskTargets, requestedWorkId) : undefined
  const workTargetId = workTarget?.key === workTargetKey ? workTarget.id : defaultWorkId
  const workLinks = useMemo(() => selectedId && linkedWork?.(selectedId, historyError?.missing === true, cwd, workTargetId),
    [selectedId, linkedWork, historyError?.missing, cwd, workTargetId])
  const sessionWakes = useMemo(() => selectedId && wakes?.(selectedId, cwd), [selectedId, wakes, cwd])
  const targetTask = taskTargets.find(task => task.id === workTargetId)
  const workTargetError = workTargetId && (!targetTask ? '原任务已换绑会话。' : queueOnly ? '此连接暂不能跟踪任务执行。' : undefined)
  const canControl = !historyError && thread?.canAcceptDirectInput !== false && !queueOnly
  const updatingSettings = settingsPending === selectedId
  const compactBusy = compacting === selectedId
  const canTune = canControl && !connectionError && !launching && (!busy || !!currentTurnId) && !updatingSettings && !compactBusy
  const canCompact = !!selectedId && canTune && !busy
  const canSubmit = !connectionError && !historyError && !importingImages[draftKey] && thread?.canAcceptDirectInput !== false && !launching && !updatingSettings && !compactBusy &&
    (!busy || !!selectedId) && (!queueOnly || !images.length && !skills.length) && !workTargetError
  const hasDraft = !!draft.trim() || !!images.length || !!skills.length || !!chosenReferences.length
  const offersQueue = !!selectedId && (busy || queueOnly)
  const separateTurn = busy && (workTargetId ? !targetTask?.running || !currentTurnId || currentTurnId !== targetTask.turnId :
    taskTargets.some(task => task.running && (!task.turnId || !currentTurnId || currentTurnId === task.turnId)))
  const { mode: sendMode, toggle: toggleSendMode } = useFollowUpMode(queueOnly || separateTurn)
  const canSteer = offersQueue && busy && !separateTurn && canControl && canSubmit && hasDraft
  const modeLabel = sendMode === 'steer' ? '立即发送' : '排队'
  const modeHint = queueOnly ? '该会话目前仅支持排队发送文字' : separateTurn ? '这条消息会在新的轮次处理' : sendMode === 'steer'
    ? '执行时直接引导当前轮次，点击切换为排队'
    : '执行时等到下一轮发送，点击切换为立即发送'
  const uncertainCount = queue.filter(item => item.uncertain && !item.editable).length
  const nativeQueue = queue.filter(item => !item.uncertain)
  const canReorderQueue = canControl && !connectionError && !queuePending && nativeQueue.length > 1
  const requests = [...new Map([
    ...nativeRequests.filter(event => (event.host || undefined) === alias && event.sessionId === selectedId && event.id && event.method)
      .map(event => ({ id: String(event.id), method: event.method || '', params: event.params || {} })),
    ...openRuns.flatMap(run => run.requests),
  ].map(request => [request.id, request])).values()]
  useEffect(() => {
    const view = transcript.current
    if (!view) return
    const updateQuote = () => {
      const current = document.getSelection()
      const articleBody = (node: Node | null | undefined) => (node instanceof Element ? node : node?.parentElement)
        ?.closest('.session-message > .session-message-body')
      const body = articleBody(current?.anchorNode)
      const text = body && view.contains(body) && body === articleBody(current?.focusNode) ? current?.toString().trim() : ''
      const messageId = body?.closest<HTMLElement>('[data-session-message]')?.dataset.sessionMessage
      setSelectedQuote(previous => text
        ? previous?.text === text && previous.threadId === selectedId && previous.messageId === messageId ? previous : { threadId: selectedId, text, messageId }
        : previous ? undefined : previous)
    }
    document.addEventListener('selectionchange', updateQuote)
    return () => document.removeEventListener('selectionchange', updateQuote)
  }, [selectedId])

  const latestRunError = sending ? undefined : openRuns.at(-1)?.error
  const reportTextCache = useRef(new WeakMap<Message, Message>())
  const reportTurns = selectedId ? reportTurnsBySession?.get(workReportSessionKey(host.id, selectedId)) : undefined
  const detailsRef = useRef(new Map<string, TurnDetails>())
  const [details, setDetails] = useState(detailsRef.current)
  const loadDetails = useCallback(async (marker: Message) => {
    const id = selection.current
    const turnId = marker.turnId
    const key = detailsKey(marker)
    const previous = detailsRef.current.get(key)
    if (!id || !turnId || previous?.loading || previous && !previous.error && !previous.cursor) return
    const generation = historyGeneration.current
    const cursor = previous?.cursor ?? marker.turnCursor
    const update = (state: TurnDetails) => {
      if (generation !== historyGeneration.current || selection.current !== id) return
      detailsRef.current = new Map(detailsRef.current).set(key, state)
      setDetails(detailsRef.current)
    }
    const base = previous ?? { messages: [], visited: new Set<string>(), cursor }
    update({ ...base, loading: true, error: undefined })
    try {
      const page = await pocket.readRunDetails({ id, host: alias, turnId, cursor, limit: 80 })
      if (page.thread.id !== id) throw new Error('本轮记录与当前会话不匹配。')
      const visited = new Set(base.visited)
      if (cursor) visited.add(cursor)
      const next = page.nextCursor
      update({
        messages: uniqueMessages([...page.messages.filter(item => item.turnId === turnId), ...base.messages]),
        cursor: next && !visited.has(next) ? next : null, visited,
      })
    } catch (error) {
      update({ ...base, loading: false, error: errorText(error) })
    }
  }, [alias])
  const allMessages = useMemo(() => {
    const summary = openRuns.reduce(mergeRunMessages, history)
    // Keep the summary's prompt, final answer and any already streamed items.
    // The per-turn endpoint returns these again alongside the hidden steps.
    const ids = details.size ? new Set(summary.map(message => message.id)) : undefined
    const merged = ids ? summary.flatMap(message => {
      if (message.kind !== 'turnHistory') return [message]
      const page = details.get(detailsKey(message))
      return page ? [message, ...page.messages.filter(item => !ids.has(item.id))] : [message]
    }) : summary
    if (!reportTurns?.size) return merged
    return merged.map(message => {
      if (message.role !== 'assistant' || !message.turnId || !reportTurns.has(message.turnId)) return message
      const cached = reportTextCache.current.get(message)
      if (cached) return cached
      const text = taskReportText(message, true)
      const display = text === message.text ? message : { ...message, text }
      reportTextCache.current.set(message, display)
      return display
    })
  }, [history, openRuns, reportTurns, details])
  const transcriptRows = useMemo(() => {
    const terminalTurnIds = new Set<string>()
    const turnTimes = new Map<string, RunTiming>()
    for (const run of openRuns) {
      if (!run.turnId) continue
      if (run.timing) turnTimes.set(run.turnId, run.timing)
      if (run.status !== 'running') terminalTurnIds.add(run.turnId)
    }
    return buildTurnTimeline(allMessages, {
      activeTurnId: running?.turnId || (externalActive ? thread?.activeTurnId : undefined),
      running: processing,
      terminalTurnIds,
      turnTimes,
    }).map(row => {
      if (row.kind !== 'process') return row
      const marker = row.messages.find(item => item.kind === 'turnHistory')
      return { ...row, marker, steps: buildProcessTimeline(marker ? row.messages.filter(item => item !== marker) : row.messages) }
    })
  }, [allMessages, openRuns, running, externalActive, processing, thread?.activeTurnId])
  const nativeAgentNames = useMemo(() => {
    const names = new Map<string, string>()
    for (const thread of threads) {
      if (thread.agentNickname) names.set(thread.id, thread.agentNickname)
    }
    for (const message of allMessages) {
      for (const agent of message.nativeAgents ?? []) {
        if (agent.name) names.set(agent.id, agent.name)
      }
    }
    return names
  }, [allMessages, threads])
  const catalogAgent = selectedId ? catalogAgents?.get(host.id + ':' + selectedId) : undefined
  const speakingAgent = catalogAgent?.chat && catalogAgent.chat.sessionId === selectedId ? catalogAgent : agent || catalogAgent
  // Status, usage and model changes don't change the author of the transcript.
  const replyActor = useMemo(() => chatActor(thread, speakingAgent), [
    thread?.id, thread?.agentNickname, thread?.agentRole, thread?.parentThreadId,
    speakingAgent?.name, speakingAgent?.id, speakingAgent?.icon,
  ])
  const currentFind = find?.threadId === selectedId ? find : undefined
  const matchingMessages = useMemo(() => {
    const query = currentFind?.query.trim().normalize('NFKC').toLocaleLowerCase()
    if (!query && !currentFind?.prompts && !currentFind?.bookmarks) return []
    return allMessages.filter(message => (message.role === 'user' || !currentFind?.prompts && message.role === 'assistant') &&
      (!currentFind?.bookmarks || Object.hasOwn(bookmarks[selectedId] || {}, message.id)) &&
      (!query || message.text?.normalize('NFKC').toLocaleLowerCase().includes(query)))
  }, [allMessages, bookmarks, currentFind?.bookmarks, currentFind?.prompts, currentFind?.query, selectedId])
  const matchIndex = matchingMessages.length && currentFind
    ? (currentFind.index % matchingMessages.length + matchingMessages.length) % matchingMessages.length : 0
  const matchingMessageId = matchingMessages[matchIndex]?.id
  const revealMessage = useMemo(() => {
    if (!evidence) return matchingMessageId || focusMessage
    if (evidence.messageId && allMessages.some(message => message.id === evidence.messageId)) return evidence.messageId
    if (!evidence.turnId) return focusMessage
    const turn = allMessages.filter(message => message.turnId === evidence.turnId)
    return turn.find(message => message.role === 'assistant' && message.phase === 'final_answer')?.id || turn[0]?.id
  }, [allMessages, evidence, focusMessage, matchingMessageId])

  useEffect(() => {
    if (!visible || !activePane || !selectedId) return
    function findShortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || (!event.metaKey && !event.ctrlKey) ||
          event.key.toLowerCase() !== 'f' || document.querySelector('[role="dialog"][aria-modal="true"]')) return
      event.preventDefault()
      setFind(current => current?.threadId === selectedId ? current : { threadId: selectedId, query: '', index: 0, prompts: false })
      requestAnimationFrame(() => findInput.current?.select())
    }
    window.addEventListener('keydown', findShortcut)
    return () => window.removeEventListener('keydown', findShortcut)
  }, [activePane, selectedId, visible])

  useLayoutEffect(() => {
    if (!matchingMessageId || !visible) return
    const view = transcript.current
    const match = view && [...view.querySelectorAll<HTMLElement>('[data-session-message]')]
      .find(node => node.dataset.sessionMessage === matchingMessageId)
    if (!match || !view) return
    pendingPosition.current = undefined
    evidencePinned.current = true
    followsLiveEnd.current = false
    setAtBottom(false)
    view.scrollTop += match.getBoundingClientRect().top - view.getBoundingClientRect().top - 16
  }, [matchingMessageId, visible])
  useEffect(() => {
    if (selectedId) rememberKnowledgeBacklinks(allMessages, { hostId: host.id, id: selectedId, directory: cwd })
  }, [allMessages, selectedId, host.id, cwd])
  const latestResponse = !busy && allMessages.at(-1)?.role === 'assistant' && allMessages.at(-1)?.phase !== 'commentary' ? allMessages.at(-1) : undefined
  const suggestions = useMemo(() => {
    if (!latestResponse?.text) return []
    const text = latestResponse.text
    const nextSection = text.split(/^(?:#{1,6}\s*)?(?:\*\*)?(?:下一步|后续建议|Next steps?|Suggested follow-ups?)(?:\*\*)?[:：]?\s*$/im)[1]
    const actions = nextSection?.split(/^#{1,6}\s+/m)[0].split('\n').flatMap((line) => {
      const action = /^\s*(?:[-*+]|\d+[.)、])\s+(.{4,110})$/.exec(line)?.[1]
      return action ? [action.replaceAll('**', '').trim()] : []
    }) || []
    return [...new Set(actions)].slice(0, 3)
  }, [latestResponse])
  const { sourceFor, gallery, documents, collection, attachedImages } = useSessionArtifacts({
    messages: allMessages, cwd, host: alias, cacheHost: host.id, id: selectedId || undefined, olderCursor: artifactCursor,
  })
  const transcriptCallbacks = useRef({ inspectFile, showFileActions, attachedImages, openRelatedThread })
  transcriptCallbacks.current = { inspectFile, showFileActions, attachedImages, openRelatedThread }
  const transcriptFiles = useMemo<TranscriptFiles>(() => ({
    openFile: (path, cwd) => void transcriptCallbacks.current.inspectFile(path, cwd),
    contextMenu: (path, event, cwd) => transcriptCallbacks.current.showFileActions(path, event, cwd),
    imageSource: sourceFor,
    attachedImages: message => transcriptCallbacks.current.attachedImages(message),
  }), [sourceFor])
  const openTranscriptAgent = useCallback((id: string) => transcriptCallbacks.current.openRelatedThread(id), [])
  const fileActions = useArtifactContextMenu({
    resolve: sourceFor,
    open: onOpenArtifact && ((source, options) => onOpenArtifact(source, source.kind === 'image' ? gallery : documents, {
      ...options, collection, context: { ...options.context, chatTitle: thread?.title },
    })),
    onError: setChatError,
  })
  function showFileActions(path: string, event: ArtifactContextEvent, directory?: string) {
    const source = sourceFor(path, directory)
    if (source) fileActions.showSourceMenu(source, event)
  }

  const observeThread = useCallback((id: string, patch: Omit<SessionDetails, 'id'>) => {
    if (selection.current !== id) return
    setNativeDetails(current => {
      const previous = current?.id === id ? current : undefined
      return {
        ...previous, ...patch, id,
        settings: patch.settings ? { ...previous?.settings, ...patch.settings } : previous?.settings,
      }
    })
  }, [])

  const refreshHistory = useCallback(async function requestHistory(id: string, older?: string, followUp = false,
    restoreCached: boolean | { backgroundReadAt: number } = false) {
    if (selection.current !== id || older && olderLoading.current) return
    const backgroundReadAt = typeof restoreCached === 'object' ? restoreCached.backgroundReadAt : undefined
    const background = backgroundReadAt !== undefined
    if (background && latestHistoryLoaded.current && latestHistoryAt.current >= backgroundReadAt) return
    const readingStarted = performance.now()
    const readStartedAt = Date.now()
    const generation = historyGeneration.current
    const cacheVersion = cacheGeneration.current
    const pending = latestHistoryRequest.current
    const pendingLatest = !older && pending?.generation === generation ? pending : undefined
    const latest = older || pendingLatest || background ? undefined : { generation, followUp: false }
    if (latest) latestHistoryRequest.current = latest
    if (older) { olderLoading.current = true; setHistoryBusy(true) }
    const currentRead = () => generation === historyGeneration.current && selection.current === id
    const entry: CacheEntry = { host: host.id, id, kind: 'history', ...(older ? { key: older } : {}) }
    let authoritative = false
    let hydrated = false
    let cachedIds = new Set<string>()
    const apply = (result: HistorySnapshot, source: 'server' | 'cache' | 'background' = 'server') => {
      if (!currentRead()) return
      const fromCache = source === 'cache'
      const observedAt = source === 'server' ? readStartedAt : result.readStartedAt ?? result.cachedAt ?? 0
      if (!older && latestHistoryLoaded.current && (observedAt < latestHistoryAt.current ||
          source !== 'server' && observedAt === latestHistoryAt.current)) return
      let messages = uniqueMessages(result.messages)
      if (!fromCache) {
        const native = new Map(messages.map(message => [message.id, message]))
        // Completed turn summaries intentionally omit the streamed process.
        // Retaining those events forever would reinsert them on every refresh.
        const summarized = new Set(messages.filter(item => item.kind === 'turnHistory' && !item.turnCursor).map(item => item.turnId))
        let reconciled = false
        for (const run of Object.values(runBook.current)) {
          if (run.status === 'running' || run.threadId !== id) continue
          const confirmedIds = new Set(run.confirmedIds)
          for (const live of run.messages) {
            const stored = native.get(live.id)
            if (!stored && live.turnId && summarized.has(live.turnId) &&
              (live.role === 'activity' || live.role === 'assistant' && live.phase === 'commentary')) {
              confirmedIds.add(live.id)
              continue
            }
            if (!stored || confirmedIds.has(live.id) || stored.role === 'assistant' && stored.text.length < live.text.length) continue
            native.set(live.id, { ...definedMessageFields(live), ...definedMessageFields(stored), id: stored.id, role: stored.role, text: stored.text })
            confirmedIds.add(live.id)
          }
          const prompt = run.prompt && messages.some(message => confirmsPrompt(message, run)) ? undefined : run.prompt
          if (prompt === run.prompt && confirmedIds.size === (run.confirmedIds?.size || 0)) continue
          reconciled = true
          if (!prompt && confirmedIds.size === run.messages.length) {
            if (!run.error) delete runBook.current[run.id]
            else runBook.current[run.id] = { ...run, prompt, messages: [], confirmedIds: undefined }
          } else {
            runBook.current[run.id] = {
              ...run, prompt, confirmedIds,
              messages: run.messages.map(item => confirmedIds.has(item.id) ? { id: item.id, role: item.role, text: '' } : item),
            }
          }
        }
        messages = [...native.values()]
        if (reconciled) setRuns({ ...runBook.current })
      }
      if (!older) {
        setSelectedThread(previous => sameSnapshotValue(previous, result.thread) ? previous : result.thread)
        latestHistoryLoaded.current = true
        latestHistoryAt.current = observedAt
        setHasCachedHistory(fromCache)
        setCacheDate(fromCache ? result.cachedAt : undefined)
      }
      if (!fromCache && !older) {
        activityObserver.current?.(alias, [result.thread], readingStarted - Math.max(0, readStartedAt - observedAt))
        setConnectionError('')
        setHistoryError(undefined)
        historyReadFailed.current = false
      }
      if (!fromCache && !older && result.nextCursor) {
        setArtifactCursor(previous => previous || result.nextCursor || undefined)
      }
      if (older) {
        if (transcript.current && !followsLiveEnd.current && !olderAnchor.current) {
          olderAnchor.current = captureHistoryAnchor(transcript.current)
        }
        olderLoaded.current = true
        if (!consumedCursors.current.has(older)) pagesLoaded.current += 1
        consumedCursors.current.add(older)
        const nextCursor = result.nextCursor
        setCursor(nextCursor && !consumedCursors.current.has(nextCursor) ? nextCursor : null)
        setHistory(current => {
          const remaining = fromCache ? current : current.filter(item => !cachedIds.has(item.id))
          const remainingIds = new Set(remaining.map(item => item.id))
          const preceding = messages.filter(item => !remainingIds.has(item.id))
          if (fromCache) cachedIds = new Set(preceding.map(item => item.id))
          return [...preceding, ...remaining]
        })
      } else {
        // A cached item offset from a previous release cannot page a turn summary.
        if (!olderLoaded.current) setCursor(fromCache && !result.nextCursor?.startsWith('turns:') ? null : result.nextCursor || null)
        setHistory(current => {
          if (!olderLoaded.current) return retainHistoryRows(current, messages)
          const latestIds = new Set(messages.map(item => item.id))
          const overlap = current.findIndex(item => latestIds.has(item.id))
          return retainHistoryRows(current, uniqueMessages([...(overlap < 0 ? current : current.slice(0, overlap)), ...messages]))
        })
      }
      if (source !== 'server' && !older && !olderLoading.current) setHistoryBusy(false)
      if (source === 'background') setHistorySettled(true)
      return messages
    }
    // Background downloads can be newer than the history already in this pane.
    const cached = (older || restoreCached) ? disk.cacheRead?.(entry).then(value => {
      if (authoritative || cacheVersion !== cacheGeneration.current || !currentRead() || !value) return
      const snapshot = value as HistorySnapshot
      if (snapshot.thread?.id !== id || !Array.isArray(snapshot.messages)) return
      if (background && (snapshot.readStartedAt ?? 0) < backgroundReadAt) return
      hydrated = true
      apply(snapshot, background ? 'background' : 'cache')
    }, () => {}) : undefined
    if (background) { await cached; return }
    if (pendingLatest) {
      pendingLatest.followUp ||= followUp
      await cached
      return
    }
    try {
      const result = await pocket.readThread({ id, host: alias, cursor: older, limit: 70, deferProfile: true, conversation: true })
      authoritative = true
      if (currentRead()) historyReadFailed.current = false
      const messages = apply(result)
      if (messages && cacheVersion === cacheGeneration.current && (older || presentation.current.visible)) {
        const now = Date.now()
        const active = isActive(result.thread.status)
        const previous = activeHistoryCache.current
        const saveActive = active && !older && (previous?.id !== id || now - previous.at >= 20_000) &&
          messages.some(message => (message.role === 'user' || message.role === 'assistant') && message.text.trim())
        if (saveActive) activeHistoryCache.current = { id, at: now }
        if (older || !active || saveActive) void disk.cacheWrite?.({ ...entry, value: { ...result, messages, cachedAt: now, readStartedAt } }).catch(() => {})
      }
    } catch (error) {
      await cached
      if (currentRead()) {
        historyReadFailed.current = true
        if (!latestHistoryLoaded.current) setHasCachedHistory(hydrated || olderLoaded.current)
        const message = errorText(error)
        const missing = message.includes('[POCKET_THREAD_UNAVAILABLE]')
        if (older) setChatError(message.replace(/\[POCKET_THREAD_UNAVAILABLE\]\s*/, ''))
        else if (alias && !missing && /connection|network|broken pipe|ssh:|permission denied|timed? out|host key|无法连接共享 Codex/i.test(message)) {
          setHistoryError(undefined)
          setConnectionError(message.replace(/\[POCKET_CONNECTION_UNAVAILABLE\]\s*/, ''))
        } else {
          setConnectionError('')
          setHistoryError({ missing, message: message.replace(/\[POCKET_THREAD_UNAVAILABLE\]\s*/, '') })
        }
      }
    } finally {
      if (latest && latestHistoryRequest.current === latest) latestHistoryRequest.current = undefined
      if (currentRead()) {
        if (older) olderLoading.current = false
        if (!olderLoading.current) setHistoryBusy(false)
        if (!older) setHistorySettled(true)
        if (latest?.followUp && presentation.current.visible) void requestHistory(id)
      }
    }
  }, [alias, host.id])

  useEffect(() => {
    if (!selectedId) return
    return pocket.onChatHistoryUpdated(({ id, hostId, host: sourceHost, readStartedAt }) => {
      if (id === selectedId && hostId === host.id && sourceHost === alias) {
        void refreshHistory(id, undefined, false, { backgroundReadAt: readStartedAt })
      }
    })
  }, [alias, host.id, refreshHistory, selectedId])

  const select = useCallback((id: string) => {
    if (selection.current === id) return
    promptHistory.current = undefined
    if (dictationDraft.current) {
      dictationDraft.current = ''
      setDictation(null)
      void voice.cancelDictation?.().catch(() => {})
    }
    selection.current = id
    historyGeneration.current += 1
    latestHistoryLoaded.current = false
    latestHistoryAt.current = 0
    olderLoaded.current = false
    pagesLoaded.current = 0
    pendingPosition.current = readPositions[id]
    setConnectionError('')
    setHistoryError(undefined)
    setHasCachedHistory(false)
    setCacheDate(undefined)
    olderLoading.current = false
    olderAnchor.current = null
    consumedCursors.current.clear()
    automaticCursor.current = null
    historyReadFailed.current = false
    evidencePinned.current = false
    setSelectedId(id)
    setSelectedThread(null)
    setNativeDetails(undefined)
    setChatError('')
    setNotice('')
    setHistory([])
    detailsRef.current = new Map()
    setDetails(detailsRef.current)
    setHistorySettled(false)
    setEvidenceFeedback(undefined)
    setEvidenceMarker(undefined)
    setCursor(null)
    setArtifactCursor(undefined)
    setQueue([])
    queueRead.current += 1
    setQueueDrag(undefined)
    setContextMenu(null)
    goalVersion.current += 1
    setGoal(null)
    followsLiveEnd.current = !pendingPosition.current
    lastTranscriptScroll.current = { top: 0, end: 0 }
    transcriptInputUntil.current = 0
    setAtBottom(followsLiveEnd.current)
  }, [readPositions])

  function openRelatedThread(id: string) {
    if (onOpenRelatedThread) onOpenRelatedThread(id, cwd)
    else select(id)
  }

  useEffect(() => { if (openThreadId) select(openThreadId) }, [openThreadId, openRequestId, select])
  useEffect(() => { setListOpen(defaultListOpen) }, [isCompact, sidebarHidden, defaultListOpen])
  useEffect(() => {
    if (overlayList && listOpen) listSearch.current?.focus()
  }, [overlayList, listOpen])
  useEffect(() => { selectionCallback.current = onSelectionChange }, [onSelectionChange])
  useEffect(() => { directoryCallback.current = onDirectoryChange }, [onDirectoryChange])
  useEffect(() => { directoryCallback.current?.(cwd) }, [cwd, scope])
  useEffect(() => {
    if (selection.current !== selectedId) return
    selectionCallback.current?.(selectedId ? { id: selectedId, directory: cwd, title: thread?.title } : undefined)
  }, [selectedId, cwd, thread?.title])
  useEffect(() => {
    writePreference(scope, 'selection', selectedId)
  }, [scope, selectedId])
  useEffect(() => {
    if (!visible) return
    if (!selectedId) { setHistoryBusy(false); return }
    let disposed = false
    if (!latestHistoryLoaded.current) setHistoryBusy(true)
    void refreshHistory(selectedId, undefined, false, true)
    const version = goalVersion.current
    void pocket.getGoal({ id: selectedId, host: alias }).then(result => {
      if (!disposed && selection.current === selectedId && goalVersion.current === version) setGoal(result)
    }, () => {})
    return () => { disposed = true }
  }, [alias, selectedId, refreshHistory, visible])
  const loadThreads = useCallback(async (after?: string, keepPages = false) => {
    const readingStarted = performance.now()
    const generation = ++threadGeneration.current
    const cacheVersion = cacheGeneration.current
    const term = query.trim()
    const previous = pages.get(catalogKey)
    const entry: CacheEntry = { host: host.id, id: 'catalog', kind: 'catalog', ...(after ? { key: after } : {}) }
    let authoritative = false
    const apply = (snapshot: CatalogSnapshot) => {
      if (generation !== threadGeneration.current) return
      const page = mergeCatalogPage(after || keepPages ? previous : undefined, snapshot, after, authoritative ? Date.now() : undefined)
      // Preview cached pages without folding unverified rows into the base of a retry.
      if (authoritative || !after) rememberCatalogPage(pages, catalogKey, page)
      setThreads(page.threads)
      setThreadCursor(page.nextCursor || null)
      setCatalogTerm(term)
    }
    setCatalogBusy(after ? 'more' : 'head')
    setCatalogError(undefined)
    const cached = (after ? !term : !previous) ? disk.cacheRead?.(entry).then(value => {
      if (!value || authoritative || cacheVersion !== cacheGeneration.current) return
      const snapshot = value as CatalogSnapshot
      if (!Array.isArray(snapshot.threads)) return
      apply(term ? {
        threads: snapshot.threads.filter(item => [item.title, item.cwd].some(value => value?.toLocaleLowerCase().includes(term.toLocaleLowerCase()))),
      } : snapshot)
    }, () => {}) : undefined
    try {
      const result = await pocket.listThreads({ host: alias, query: term || undefined, limit: 40, cursor: after })
      authoritative = true
      if (generation === threadGeneration.current) {
        catalogFailures.current = 0
        activityObserver.current?.(alias, result.threads, readingStarted)
      }
      apply(result)
      if (!term && cacheVersion === cacheGeneration.current && generation === threadGeneration.current) {
        void disk.cacheWrite?.({ ...entry, value: result }).catch(() => {})
      }
    } catch (error) {
      await cached
      if (generation === threadGeneration.current) {
        const message = errorText(error)
        const retryAt = transientConnection.test(message)
          ? Date.now() + Math.min(60_000, 3_000 * 2 ** catalogFailures.current++) : undefined
        setCatalogError({ message, after, retryAt })
      }
    } finally {
      if (generation === threadGeneration.current) setCatalogBusy(false)
    }
  }, [alias, catalogKey, host.id, pages, query])
  const loadProjectChats = useCallback(async (path: string, term: string, after?: string) => {
    const started = performance.now()
    const page = await pocket.listThreads({ host: alias, query: term || undefined, cwd: path, limit: 40, cursor: after })
    activityObserver.current?.(alias, page.threads, started)
    return page
  }, [alias])
  useEffect(() => {
    if (!receivesCatalog) { connectedCatalog.current = undefined; return }
    const returning = connectedCatalog.current === undefined
    const changed = connectedCatalog.current !== catalogKey
    const restored = pages.get(catalogKey)
    connectedCatalog.current = catalogKey
    catalogFailures.current = 0
    setCatalogError(undefined)
    if (changed && restored) {
      setThreads(restored.threads)
      setThreadCursor(restored.nextCursor || null)
      setCatalogTerm(query.trim())
      setCatalogBusy(false)
    }
    // Restore immediately. Don't collapse a paginated list on a tab switch.
    const reuse = returning && restored?.verifiedAt && Date.now() - restored.verifiedAt < catalogFreshMs
    const timer = reuse ? undefined : window.setTimeout(() => { void loadThreads(undefined, returning) }, query ? 220 : 0)
    return () => { clearTimeout(timer); threadGeneration.current += 1 }
  }, [catalogKey, catalogVersion, loadThreads, pages, query, receivesCatalog])

  // Only the visible, unfiltered Recent list polls. A page read or a connection
  // retry owns the request until it settles, including when the app regains focus.
  useEffect(() => {
    if (!receivesCatalog || listView !== 'threads' || query.trim() || catalogBusy || catalogError?.retryAt || catalogError?.after) return
    const generation = threadGeneration.current
    const verifiedAt = pages.get(catalogKey)?.verifiedAt
    const refresh = () => {
      if (!document.hidden && generation === threadGeneration.current) void loadThreads(undefined, true)
    }
    const resume = () => {
      if (!verifiedAt || catalogError || Date.now() - verifiedAt >= 3_000) refresh()
    }
    const delay = verifiedAt && !catalogError ? Math.max(0, verifiedAt + catalogFreshMs - Date.now()) : catalogFreshMs
    const timer = window.setTimeout(refresh, delay)
    let activityTimer: number | undefined
    recentActivity.current = () => { activityTimer ??= window.setTimeout(refresh, 400) }
    const unsubscribe = pocket.onSystemResume?.(resume)
    window.addEventListener('focus', resume)
    window.addEventListener('online', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      recentActivity.current = undefined
      unsubscribe?.()
      window.clearTimeout(activityTimer)
      window.clearTimeout(timer)
      window.removeEventListener('focus', resume)
      window.removeEventListener('online', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [receivesCatalog, listView, query, catalogBusy, catalogError, pages, catalogKey, loadThreads, threads])

  useEffect(() => {
    if (!receivesCatalog || catalogBusy || !catalogError?.retryAt) return
    const generation = threadGeneration.current
    const retry = () => {
      if (!document.hidden && threadGeneration.current === generation) void loadThreads(catalogError.after, true)
    }
    const timer = window.setTimeout(retry, Math.max(0, catalogError.retryAt - Date.now()))
    window.addEventListener('online', retry)
    document.addEventListener('visibilitychange', retry)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('online', retry)
      document.removeEventListener('visibilitychange', retry)
    }
  }, [catalogBusy, catalogError, loadThreads, receivesCatalog])

  useEffect(() => {
    if (!visible || connectionError) return
    let disposed = false
    let pending = false
    let requestedAt = -Infinity
    function refreshModels() {
      if (document.hidden || pending || Date.now() - requestedAt < 10_000) return
      requestedAt = Date.now()
      pending = true
      void pocket.listModels({ host: alias, allowCached: true }).then(result => {
        if (!disposed) setModelCatalog(current => current?.key === modelCatalogKey &&
          JSON.stringify(current.models) === JSON.stringify(result) ? current : { key: modelCatalogKey, models: result })
      }, () => {}).finally(() => { pending = false })
    }
    refreshModels()
    const timer = window.setInterval(refreshModels, 30_000)
    window.addEventListener('focus', refreshModels)
    document.addEventListener('visibilitychange', refreshModels)
    return () => {
      disposed = true
      window.clearInterval(timer)
      window.removeEventListener('focus', refreshModels)
      document.removeEventListener('visibilitychange', refreshModels)
    }
  }, [alias, modelCatalogKey, visible, !!connectionError])

  const draftIds = useMemo(() => Object.keys(drafts).filter(key => key !== 'new' && drafts[key]?.trim()).sort().join('\n'), [drafts])
  useEffect(() => {
    draftStored.current = writePreference(scope, 'drafts', JSON.stringify(drafts))
    if (draftIds !== draftSignature.current) {
      draftSignature.current = draftIds
      window.dispatchEvent(new Event(draftChanged))
    }
  }, [drafts, draftIds, scope])

  useEffect(() => {
    if (!externalDraft?.text.trim() || appliedExternal.current === externalDraft.id) return
    const target = openThreadId || draftKey
    appliedExternal.current = externalDraft.id
    setDrafts((old) => ({ ...old, [target]: [old[target], externalDraft.text].filter(Boolean).join('\n\n') }))
    if (externalDraft.image) {
      const source = externalDraft.image
      setAttachments((old) => {
        const prior = old[target] || []
        if (prior.some(image => image.source === source)) return old
        if (prior.length >= 6) return old
        return { ...old, [target]: [...prior, { source, name: '引用图片' }] }
      })
    }
    onExternalDraftApplied?.(externalDraft.id)
    composer.current?.focus()
  }, [externalDraft, draftKey, onExternalDraftApplied, openThreadId])

  useEffect(() => {
    const saved = writePreference(scope, 'draft-inputs', JSON.stringify({ attachments, skills: draftSkills }))
    if (!saved || !draftStored.current || !pendingEdits.current.size) return
    for (const [editId, entry] of pendingEdits.current) {
      pendingEdits.current.delete(editId)
      void pocket.ackQueuedEdit({ id: entry.id, host: alias, editId }).catch(() => {})
    }
  }, [alias, attachments, draftSkills, scope])

  useEffect(() => {
    const unsubscribe = voice.onDictation?.(event => {
      if (!dictationDraft.current) return
      if (event.type === 'error') { setNotice(event.message); return }
      setDictation(current => {
        if (!current) return null
        if (event.type === 'transcript') return { ...current, text: event.text }
        if (event.type === 'meter') return { ...current, level: event.level }
        if (event.type === 'state') return { ...current, state: event.state === 'listening' ? 'listening' : 'review' }
        return current
      })
    })
    return () => {
      unsubscribe?.()
      if (dictationDraft.current) void voice.cancelDictation?.().catch(() => {})
    }
  }, [])

  useEffect(() => pocket.onDownload?.(event => {
    if (event.id !== downloadId.current) return
    setDownload(event.status === 'completed' ? null : event)
  }), [])

  const setDraft = (value: string) => {
    promptHistory.current = undefined
    setDrafts(old => ({ ...old, [draftKey]: value }))
  }

  function recallPrompt(input: HTMLTextAreaElement, direction: 1 | -1) {
    const { value, selectionStart, selectionEnd } = input
    if (input.readOnly || selectionStart !== selectionEnd || (selectionStart !== 0 && selectionStart !== value.length)) return false
    const history = promptHistory.current
    const browsing = history?.key === draftKey && history.entries[history.index] === value ? history : undefined
    if (!browsing && (value || direction < 0)) return false

    let entries = browsing?.entries
    if (!entries) {
      entries = []
      for (let i = allMessages.length - 1; i >= 0; i--) {
        const message = allMessages[i]
        if (message.role !== 'user' || !message.text.trim() || entries[entries.length - 1] === message.text) continue
        entries.push(message.text)
      }
    }
    const index = (browsing?.index ?? -1) + direction
    if (index >= entries.length) return !!browsing
    promptHistory.current = index < 0 ? undefined : { key: draftKey, entries, index }
    const text = index < 0 ? '' : entries[index]
    setDrafts(old => ({ ...old, [draftKey]: text }))
    return true
  }
  const supportsLocalCommand = (text: string) => {
    const command = /^\/(task|tasks|agent|workflow|skills)(?:$|\s)/i.exec(text.trim())?.[1].toLowerCase()
    return command === 'task' && !!onCreateWork || command === 'tasks' && !!onPlanWork ||
      command === 'agent' && !!onSaveAgent || command === 'workflow' && !!onCreateWorkflow || command === 'skills'
  }
  const selectDirectory = (value: string) => {
    setDirectory(value)
    writePreference(scope, 'directory', value)
  }
  // Keep every delta in runBook. Coalesce only React commits, never receipts or final events.
  const streamTimer = useRef<number | undefined>(undefined)
  const publishRuns = useCallback(() => {
    window.clearTimeout(streamTimer.current)
    streamTimer.current = undefined
    setRuns({ ...runBook.current })
  }, [])
  useLayoutEffect(() => {
    if (visible && streamTimer.current !== undefined) publishRuns()
  }, [visible, publishRuns])
  useEffect(() => () => window.clearTimeout(streamTimer.current), [])
  const saveRun = useCallback((run: Run, defer = false) => {
    runBook.current[run.id] = run
    if (!defer) { publishRuns(); return }
    const foreground = presentation.current.visible && !document.hidden
    streamTimer.current ??= window.setTimeout(publishRuns, foreground ? 48 : 250)
  }, [publishRuns])

  const refreshQueue = useCallback(async (id: string) => {
    if (selection.current !== id) return
    const read = ++queueRead.current
    try {
      const items = new Map<string, QueueItem>()
      const cursors = new Set<string>()
      let cursor: string | undefined
      do {
        const page = await pocket.listQueue({ id, host: alias, limit: 100, cursor })
        if (read !== queueRead.current || selection.current !== id) return
        for (const item of page.items) items.set(item.id, item)
        cursor = page.nextCursor || undefined
        if (cursor && cursors.has(cursor)) throw new Error('Codex returned a repeated queue cursor.')
        if (cursor) cursors.add(cursor)
      } while (cursor)
      const entries = [...items.values()]
      const next = [...entries.filter(item => !item.uncertain), ...entries.filter(item => item.uncertain)]
      setQueue(previous => sameSnapshotValue(previous, next) ? previous : next)
    } catch { /* Queue support varies by app-server version. */ }
  }, [alias])

  useEffect(() => {
    if (visible && selectedId) void refreshQueue(selectedId)
    return () => { queueRead.current += 1 }
  }, [refreshQueue, selectedId, visible])

  useEffect(() => {
    if (!visible || !selectedId) return
    let timer = 0
    const unsubscribe = pocket.onSystemResume?.(() => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => { void refreshHistory(selectedId); void refreshQueue(selectedId) }, activePane ? 300 : 900)
    })
    return () => { unsubscribe?.(); window.clearTimeout(timer) }
  }, [activePane, refreshHistory, refreshQueue, selectedId, visible])

  useEffect(() => {
    if (!selectedId || !visible || !connectionError) return
    let stopped = false
    let running = false
    let backoff = 3500
    let timer = 0
    async function reconnect() {
      if (stopped || running || document.hidden) return
      running = true
      window.clearTimeout(timer)
      await refreshHistory(selectedId)
      if (stopped) return
      void refreshQueue(selectedId)
      running = false
      backoff = Math.min(30_000, backoff * 2)
      timer = window.setTimeout(reconnect, backoff)
    }
    function resumeIfVisible() { if (!document.hidden) void reconnect() }
    timer = window.setTimeout(reconnect, backoff)
    window.addEventListener('focus', resumeIfVisible)
    document.addEventListener('visibilitychange', resumeIfVisible)
    return () => {
      stopped = true
      window.clearTimeout(timer)
      window.removeEventListener('focus', resumeIfVisible)
      document.removeEventListener('visibilitychange', resumeIfVisible)
    }
  }, [!!connectionError, refreshHistory, refreshQueue, selectedId, visible])

  useEffect(() => {
    if (!visible || !selectedId || !busy || connectionError || running && !queue.length) return
    let reading = false
    const timer = window.setInterval(() => {
      if (reading || document.hidden) return
      reading = true
      void refreshHistory(selectedId).finally(() => { reading = false })
    }, 1500)
    return () => clearInterval(timer)
  }, [busy, !!connectionError, queue.length, refreshHistory, running?.id, selectedId, visible])

  useEffect(() => {
    if (!visible || !selectedId || !queueOnly) return
    const timer = window.setInterval(() => { if (!document.hidden) void refreshQueue(selectedId) }, 5000)
    return () => clearInterval(timer)
  }, [queueOnly, refreshQueue, selectedId, visible])

  useEffect(() => {
    if (!visible || !selectedId) return
    let disposed = false
    void pocket.activeRuns().then(active => {
      if (disposed) return
      for (const run of active) {
        if ((run.host || undefined) !== alias || run.sessionId !== selectedId || runBook.current[run.id]) continue
        saveRun({
          id: run.id, threadId: run.sessionId, turnId: run.turnId, status: 'running', messages: [], requests: [],
          timing: { startedAt: run.turnStartedAt ?? undefined },
        })
      }
    }, () => {})
    return () => { disposed = true }
  }, [alias, saveRun, selectedId, visible])

  useEffect(() => pocket.onCodexEvent((incoming: Event) => {
    if ((incoming.host || undefined) !== alias) return
    const { receivesCatalog, visible } = presentation.current
    const refreshCatalog = () => { if (receivesCatalog) setCatalogVersion(value => value + 1) }
    if (incoming.type === 'sessionChanged') {
      if (incoming.method === 'thread/started' || incoming.method === 'turn/started' || incoming.method === 'turn/completed') {
        recentActivity.current?.()
      }
      if (incoming.sessionId && incoming.method === 'thread/name/updated') {
        const id = incoming.sessionId
        const name = incoming.params?.threadName ?? incoming.params?.name
        if (typeof name === 'string' && name.trim()) {
          if (receivesCatalog) setThreads(items => items.map(item => item.id === id ? { ...item, title: name, titleState: 'synced' } : item))
          if (selection.current === id) setSelectedThread(item => item?.id === id ? { ...item, title: name, titleState: 'synced' } : item)
        }
        refreshCatalog()
      }
      if (incoming.sessionId && ['thread/archived', 'thread/unarchived', 'thread/deleted'].includes(incoming.method || '')) {
        const id = incoming.sessionId
        if (receivesCatalog) setThreads(items => items.filter(item => item.id !== id))
        if (selection.current === id) {
          if (incoming.method === 'thread/deleted') select('')
          else setSelectedThread(item => item?.id === id ? { ...item, archived: incoming.method === 'thread/archived' } : item)
        }
        refreshCatalog()
      }
      if (!visible || !incoming.sessionId || selection.current !== incoming.sessionId) return
      if (incoming.method === 'thread/pocket-tools/unavailable') {
        setNotice(pocketToolUnavailable)
      }
      if (incoming.method === 'thread/tokenUsage/updated' && incoming.contextUsage !== undefined) {
        observeThread(incoming.sessionId, { contextUsage: incoming.contextUsage })
      }
      if (incoming.method === 'thread/settings/updated' && incoming.settings) {
        observeThread(incoming.sessionId, { settings: incoming.settings })
      }
      if (incoming.method === 'thread/history-profile/updated') {
        observeThread(incoming.sessionId, { settings: incoming.settings, contextUsage: incoming.contextUsage })
      }
      if (incoming.method === 'thread/queue/changed' || incoming.method === 'thread/status/changed') void refreshQueue(incoming.sessionId)
      if (['thread/status/changed', 'thread/name/updated', 'turn/started', 'turn/completed'].includes(incoming.method || '')) {
        void refreshHistory(incoming.sessionId, undefined, true)
      }
      if (incoming.method === 'thread/goal/updated' || incoming.method === 'thread/goal/cleared') {
        const version = ++goalVersion.current
        if (incoming.method === 'thread/goal/cleared') setGoal(null)
        else {
          const value = incoming.params?.goal
          if (value && typeof value === 'object' && 'objective' in value && typeof value.objective === 'string' &&
              'status' in value && typeof value.status === 'string') setGoal({ ...value, objective: value.objective, status: value.status })
          else void pocket.getGoal({ id: incoming.sessionId, host: alias }).then(result => {
            if (selection.current === incoming.sessionId && goalVersion.current === version) setGoal(result)
          }, () => {})
        }
      }
      return
    }
    if (!incoming.runId) return
    const id = incoming.runId
    const known = runBook.current[id]
    const incomingThread = incoming.sessionId || incoming.thread?.id
    if (incoming.type === 'status' && incoming.beforeTurn && submittingMessage.current && incomingThread === selection.current) {
      delete runBook.current[id]
      earlyEvents.current.delete(id)
      setRuns({ ...runBook.current })
      return
    }
    if (!known && (!incomingThread || incomingThread !== selection.current)) {
      if (submittingMessage.current) {
        const buffered = earlyEvents.current.get(id) || []
        buffered.push(incoming)
        earlyEvents.current.set(id, buffered.slice(-120))
        if (earlyEvents.current.size > 32) earlyEvents.current.delete(earlyEvents.current.keys().next().value || '')
      }
      if (incoming.type === 'thread' || incoming.type === 'status' && incoming.status !== 'running') refreshCatalog()
      return
    }
    const base: Run = known || { id, status: 'running', messages: [], requests: [] }
    const run = [...(earlyEvents.current.get(id) || []), incoming].reduce(updateRun, base)
    earlyEvents.current.delete(id)
    const continuing = incoming.type === 'message' && !incoming.final && known?.messages.at(-1)?.id === incoming.itemId
    saveRun(run, continuing)
    if (run.pendingNew && run.threadId && !selection.current) select(run.threadId)
    if (incoming.type === 'thread') {
      refreshCatalog()
      if (incoming.previousSessionId && run.threadId && (known?.prompt || submitted.current.has(run.id)) &&
          incoming.previousSessionId === selection.current) {
        select(run.threadId)
        if (incoming.continuity) setNotice(incoming.continuity)
      }
    }
    if (run.status !== 'running' && incoming.type === 'status') {
      const original = submitted.current.get(run.id)
      const requested = stopped.current.delete(run.id)
      if (original && requested && run.status === 'canceled' && !run.messages.some((message) => message.role === 'assistant' && message.text.trim())) {
        const key = run.threadId || 'new'
        setStoppedDrafts((old) => ({ ...old, [key]: [...(old[key] || []), original] }))
      }
      submitted.current.delete(run.id)
      refreshCatalog()
      if (visible && run.threadId && selection.current === run.threadId) void refreshHistory(run.threadId, undefined, true)
    }
  }), [alias, observeThread, refreshHistory, refreshQueue, saveRun, select])

  useEffect(() => { writePreference(scope, 'stopped', JSON.stringify(stoppedDrafts)) }, [scope, stoppedDrafts])
  useEffect(() => { writePreference(scope, 'references', JSON.stringify(referenceIds)) }, [scope, referenceIds])
  useEffect(() => {
    if (!recoverable || draft || attached.length || skills.length || chosenReferences.length) return
    restoreStopped(recoverable)
  }, [recoverable, draft, attached.length, skills.length, chosenReferences.length, draftKey])

  useLayoutEffect(() => {
    const anchor = olderAnchor.current
    if (!anchor) return
    olderAnchor.current = null
    const { view, row } = anchor
    if (view !== transcript.current || followsLiveEnd.current) return
    if (row && view.contains(row)) {
      view.scrollTop += row.getBoundingClientRect().top - view.getBoundingClientRect().top - anchor.offset
    } else {
      view.scrollTop = anchor.scrollTop + view.scrollHeight - anchor.scrollHeight
    }
  }, [history])

  useLayoutEffect(() => {
    const view = transcript.current
    if (!evidence || !view?.clientHeight || selection.current !== selectedId) return
    if (evidenceSearch.current?.key !== evidence.key) {
      evidenceSearch.current = { key: evidence.key, cursors: new Set(), done: false }
      setEvidenceFeedback(undefined)
      setEvidenceMarker(undefined)
    }
    const search = evidenceSearch.current
    if (search.done) return
    let messageId = evidence.messageId && allMessages.find(message => message.id === evidence.messageId)?.id
    if (!messageId && (!historySettled || historyBusy || olderLoading.current)) return
    const exhausted = search.cursors.size >= MAX_EVIDENCE_PAGES
    const unableToRead = historyReadFailed.current || !!cursor && search.cursors.has(cursor)
    // A link to a command is an explicit request for that turn's details.
    // Don't walk unrelated conversation pages once the turn is in view.
    const marker = !messageId && evidence.turnId && allMessages.find(item => item.turnId === evidence.turnId && item.kind === 'turnHistory')
    if (marker && evidence.messageId) {
      const detail = details.get(detailsKey(marker))
      if (detail?.loading) return
      if (!detail?.error && (!detail || detail.cursor && detail.visited.size < MAX_EVIDENCE_PAGES)) {
        void loadDetails(marker)
        return
      }
    }
    const useTurn = marker || !evidence.messageId || !cursor || exhausted || unableToRead
    if (!messageId && useTurn && evidence.turnId) {
      const turn = allMessages.filter(message => message.turnId === evidence.turnId)
      messageId = turn.find(message => message.role === 'assistant' && message.phase === 'final_answer')?.id ||
        turn.find(message => message.kind !== 'turnHistory')?.id
    }
    if (!messageId && cursor && !exhausted && !unableToRead) {
      search.cursors.add(cursor)
      void refreshHistory(selectedId, cursor)
      return
    }
    const target = messageId && [...view.querySelectorAll<HTMLElement>('[data-session-message]')]
      .find(row => row.dataset.sessionMessage === messageId)
    search.done = true
    if (target && messageId) {
      for (let group = target.closest('details'); group && view.contains(group); group = group.parentElement?.closest('details') ?? null) {
        group.open = true
      }
      pendingPosition.current = undefined
      evidencePinned.current = true
      followsLiveEnd.current = false
      setAtBottom(false)
      target.focus({ preventScroll: true })
      view.scrollTop += target.getBoundingClientRect().top - view.getBoundingClientRect().top - 16
      lastTranscriptScroll.current = { top: view.scrollTop, end: view.scrollHeight - view.clientHeight }
      setEvidenceMarker({ threadId: selectedId, messageId })
      if (evidence.messageId && evidence.messageId !== messageId) {
        setEvidenceFeedback({ threadId: selectedId, text: '已定位对应轮次，未找到指定消息。' })
      }
    } else {
      const text = unableToRead ? '部分聊天记录读取失败，暂时无法定位。'
        : exhausted ? '已搜索 40 页，仍未找到指定记录。可继续加载更早记录。' : '这段聊天中没有找到指定记录。'
      setEvidenceFeedback({ threadId: selectedId, text })
    }
    onEvidenceHandled?.(evidence.key)
  }, [allMessages, cursor, details, evidence, historyBusy, historySettled, loadDetails, onEvidenceHandled, refreshHistory, selectedId])

  useLayoutEffect(() => {
    const saved = pendingPosition.current
    const view = transcript.current
    if (!saved || !view || !view.clientHeight || historyBusy || evidence && !evidenceSearch.current?.done) return
    if (!allMessages.length) return
    const row = [...view.querySelectorAll<HTMLElement>('[data-session-row]')].find((element) => element.dataset.sessionRow === saved.row)
    if (saved.row && !row && cursor && pagesLoaded.current < Math.min(40, saved.pages + 5)) {
      if (automaticCursor.current === cursor) return
      automaticCursor.current = cursor
      void refreshHistory(selectedId, cursor)
      return
    }
    pendingPosition.current = undefined
    if (row) view.scrollTop += row.getBoundingClientRect().top - view.getBoundingClientRect().top - saved.offset
    else view.scrollTop = saved.scrollTop ?? saved.offset
  }, [allMessages, cursor, evidence, historyBusy, refreshHistory, selectedId])

  useLayoutEffect(() => {
    const view = transcript.current
    const inner = transcriptInner.current
    if (!view || !inner) return
    const follow = () => {
      if (followsLiveEnd.current && !pendingPosition.current && view.clientHeight) {
        view.scrollTop = view.scrollHeight
        lastTranscriptScroll.current = { top: view.scrollTop, end: view.scrollHeight - view.clientHeight }
      }
    }
    follow()
    // The scroll extent can change even when the same message is still last.
    // Observe both the transcript and the viewport resized by the composer.
    const observer = new ResizeObserver(follow)
    observer.observe(inner)
    observer.observe(view)
    return () => observer.disconnect()
  }, [selectedId])

  function rememberTranscriptPosition(view: HTMLDivElement, bottom: boolean) {
    if (!selectedId || selection.current !== selectedId || pendingPosition.current || !view.clientHeight) return
    if (bottom && !readPositions[selectedId]) return
    if (bottom) delete readPositions[selectedId]
    else {
      const previous = readPositions[selectedId]
      if (previous?.scrollTop === view.scrollTop && previous.pages === pagesLoaded.current) return
      const { row, offset, scrollTop } = captureHistoryAnchor(view)
      readPositions[selectedId] = {
        row: row instanceof HTMLElement ? row.dataset.sessionRow : undefined,
        offset,
        scrollTop,
        pages: pagesLoaded.current,
      }
    }
    positionWriter.queue()
  }

  function jumpToLatest(focus = false) {
    const view = transcript.current
    if (!view) return
    pendingPosition.current = undefined
    olderAnchor.current = null
    evidencePinned.current = false
    followsLiveEnd.current = true
    setAtBottom(true)
    view.scrollTop = view.scrollHeight
    lastTranscriptScroll.current = { top: view.scrollTop, end: view.scrollHeight - view.clientHeight }
    rememberTranscriptPosition(view, true)
    if (focus) view.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    if (!visible || !activePane || !focusTaskComposer || !openRequestId || !selectedId || selectedId !== openThreadId || evidence ||
        focusedTaskRequest.current === openRequestId || !composer.current) return
    focusedTaskRequest.current = openRequestId
    jumpToLatest()
    composer.current.focus({ preventScroll: true })
  }, [visible, activePane, focusTaskComposer, openRequestId, openThreadId, selectedId, evidence])

  function jumpPrompt(view: HTMLDivElement, direction: number) {
    const prompts = [...view.querySelectorAll<HTMLElement>('.session-message-user')]
    const edge = view.getBoundingClientRect().top + 16
    const rows = direction < 0 ? prompts.reverse() : prompts
    const nearest = rows.find(row => (row.getBoundingClientRect().top - edge) * direction > 2)
    if (!nearest) return
    markTranscriptInput()
    followsLiveEnd.current = false
    setAtBottom(false)
    view.scrollTop += nearest.getBoundingClientRect().top - edge
  }

  function quoteSelection() {
    if (!selectedQuote || selectedQuote.threadId !== selectedId) return
    const quote = selectedQuote.text.split('\n').map(line => '> ' + line).join('\n')
    setDrafts(previous => ({ ...previous, [draftKey]: [previous[draftKey], quote].filter(Boolean).join('\n\n') + '\n\n' }))
    document.getSelection()?.removeAllRanges()
    setSelectedQuote(undefined)
    composer.current?.focus({ preventScroll: true })
  }

  function saveExcerpt(message: Message, threadId: string, text = message.text) {
    if (host.id === 'demo' || !onAddChatToKnowledge || message.streaming || !text.trim()) return
    onAddChatToKnowledge({ id: threadId, hostId: host.id, directory: cwd || '', title: thread?.title || 'Codex 会话',
      excerpt: { messageId: message.id, turnId: message.turnId || undefined, text } })
    document.getSelection()?.removeAllRanges()
    setSelectedQuote(undefined)
  }

  function markTranscriptInput() {
    evidencePinned.current = false
    transcriptInputUntil.current = performance.now() + 300
  }

  function launchNew() {
    if (externalCatalog && onCatalogNew) { onCatalogNew(); return }
    if (overlayList) setListOpen(false)
    select('')
    setChatError('')
    if (!directory) { setDialog('directory'); setDialogInput(''); setDialogError('') }
    composer.current?.focus()
  }

  function closeList() {
    setListOpen(false)
    listToggle.current?.focus()
  }

  function pickThread(item: Thread) {
    if (externalCatalog && onCatalogOpen) { onCatalogOpen({ id: item.id, directory: item.cwd || '', title: item.title }); return }
    if (selection.current !== item.id) {
      select(item.id)
      setSelectedThread(item)
    }
    if (overlayList) closeList()
  }

  function showThreadActions(thread: Thread, trigger: HTMLButtonElement, point?: { clientX: number; clientY: number }, tab?: OpenChatEntry) {
    setMenu(false)
    setContextMenu({ kind: 'chat', host: tab?.host || host, thread, tab, anchor: anchorMenu(trigger, point) })
  }

  function showProjectActions(directory: string, trigger: HTMLButtonElement, point?: { clientX: number; clientY: number }) {
    setContextMenu({ kind: 'project', directory, anchor: anchorMenu(trigger, point) })
  }

  function copyCatalog(value: string) {
    void pocket.copyText(value).catch(error => setChatError(errorText(error)))
  }

  async function createWorkFromDraft(text: string, clearCommand = false) {
    if (!onCreateWork || openingWork.current) return
    openingWork.current = true
    setWorkComposerBusy(true)
    const threadId = selection.current
    try {
      const saved = await onCreateWork({ text: text.trim(), directory: cwd, threadId: threadId || undefined })
      if (saved && clearCommand) {
        setDrafts((previous) => previous[draftKey] === draft ? { ...previous, [draftKey]: '' } : previous)
      }
    } catch (error) {
      if (selection.current === threadId) setChatError(errorText(error))
    } finally {
      openingWork.current = false
      setWorkComposerBusy(false)
    }
  }

  function openWorkComposer() {
    const task = /^\/task(?:\s+([\s\S]*))?$/i.exec(draft.trim())
    void createWorkFromDraft(task ? task[1] || '' : draft, Boolean(task))
  }

  async function createWorkflow(text: string, clearCommand = false) {
    if (!onCreateWorkflow || openingWork.current) return
    const threadId = selection.current
    setChatError('')
    openingWork.current = true
    setWorkComposerBusy(true)
    try {
      const saved = await onCreateWorkflow({ text, directory: cwd, threadId: threadId || undefined })
      if (saved && clearCommand) setDrafts((previous) => previous[draftKey] === draft ? { ...previous, [draftKey]: '' } : previous)
    } catch (error) { if (selection.current === threadId) setChatError(errorText(error)) }
    finally { openingWork.current = false; setWorkComposerBusy(false) }
  }

  async function updateSettings(fields: { model?: string; effort?: string; tier?: string }) {
    if (!selectedId || !canTune) return
    const id = selectedId
    setSettingsPending(id)
    try {
      const { activeTurnUpdate, ...settings } = await pocket.updateThreadSettings({ id, host: alias,
        ...(busy && currentTurnId ? { expectedTurnId: currentTurnId } : {}), ...fields })
      observeThread(id, { settings })
      if (selection.current === id && activeTurnUpdate) {
        setNotice(activeTurnUpdate === 'applied' ? '' : activeTurnUpdate === 'unavailable'
          ? '目标轮次已结束。设置将用于后续轮次。' : '设置已保存。当前轮次未确认更新，后续轮次会使用新设置。')
      }
    } catch (error) {
      if (selection.current === id) setChatError(errorText(error))
    } finally {
      setSettingsPending(current => current === id ? undefined : current)
    }
  }

  function chooseModel(value: string) {
    if (!selectedId) {
      setDraftModel(value)
      setDraftEffort('')
      setDraftTier('')
      return
    }
    const next = models.find(item => (item.model || item.id) === value)
    if (!next || value === modelValue) return
    void updateSettings({
      model: value,
      effort: next.defaultReasoningEffort || undefined,
      ...(modelTiers(next).length ? { tier: 'default' } : {}),
    })
  }

  function saveConversationAsAgent(seed?: string) {
    if (!onSaveAgent) return
    const excerpts = allMessages.filter((message) => ['user', 'assistant'].includes(message.role) && message.text.trim())
      .slice(-12).map((message) => (message.role === 'user' ? '用户：' : 'Codex：') + message.text.trim().slice(0, 1600))
    onSaveAgent({ title: thread?.title || '会话智能体', directory: cwd,
      threadId: selectedId && !historyError && thread?.canAcceptDirectInput !== false ? selectedId : undefined,
      text: [seed || draft.trim(), excerpts.length ? '参考本次会话中已经明确的任务、约定与交付要求：\n\n' + excerpts.join('\n\n') : '']
        .filter(Boolean).join('\n\n').slice(0, 24000) })
  }

  async function submit(event?: FormEvent, mode: 'queue' | 'steer' = sendMode, suggestedText?: string) {
    event?.preventDefault()
    if (importingImages[draftKey] || submittingMessage.current) return
    const draftText = (suggestedText ?? draft).trim()
    const prompt = [draftText, ...chosenReferences.map(({ text }) => text)].filter(Boolean).join('\n\n')
    const command = /^\/([a-z][a-z\d-]*)(?:\s+([\s\S]*))?$/i.exec(draftText)
    const name = command?.[1].toLowerCase()
    if (name === 'task' && onCreateWork) {
      await createWorkFromDraft(command?.[2] || '', true)
      return
    }
    if (name === 'tasks' && onPlanWork) {
      onPlanWork({ text: command?.[2] || '', directory: cwd, threadId: selection.current || undefined })
      return
    }
    if (name === 'agent' && onSaveAgent) { saveConversationAsAgent(command?.[2]); return }
    if (name === 'workflow' && onCreateWorkflow) {
      await createWorkflow(command?.[2] || '', true)
      return
    }
    if (name === 'compact') {
      if (command?.[2]) setChatError('/compact 无需参数。')
      else if (await compact()) setDrafts(previous => previous[draftKey] === draft ? { ...previous, [draftKey]: '' } : previous)
      return
    }
    if (name === 'goal') {
      if (workspaceAssistant) { setChatError('可用任务或工作流持续推进，在此直接描述要交办的目标。'); return }
      await submitGoalCommand(command?.[2]?.trim() || '', suggestedText === undefined)
      return
    }
    if (name === 'skills') {
      if (queueOnly) { setChatError('当前连接仅支持文字，可以用 $skill-name 指定 Codex Skill。'); return }
      if (!canControl) return
      setChatError('')
      setSkillQuery(command?.[2]?.trim() || '')
      if (suggestedText === undefined) setDraft('')
      return
    }
    if (!canSubmit || (!hasDraft && !suggestedText)) return
    if (command) {
      if (name === 'help') setDraft('')
      setNotice(onCreateWork ? '可用指令包括 /goal、/compact、/skills、/task、/tasks、/agent 和 /workflow。' : '可用指令包括 /goal、/goal 目标内容、/goal pause、/goal resume、/goal clear、/compact 和 /skills。')
      return
    }
    if (!cwd && !selectedId) { openDialog('directory', directory); return }
    submittingMessage.current = true
    setChatError('')
    setNotice(current => current === pocketToolUnavailable ? '' : current)
    const idOnStart = selection.current
    const sendWorkContext = workContext && { ...workContext, hostId: host.id, executionWorkId: workTargetId }
    const promptItem: Message = { id: 'draft-' + crypto.randomUUID(), role: 'user', text: prompt,
      images: images.map(source => ({ source, kind: source.startsWith('data:') ? 'url' : 'local' })) }
    const throughQueue = !!idOnStart && (busy || queueOnly || mode === 'queue' && queue.some(item => !item.uncertain))
    const pendingQueueSend = throughQueue && (queueOnly || mode === 'queue')
    setPendingSend({ key: draftKey, message: promptItem, queue: pendingQueueSend })
    jumpToLatest()
    const clearSubmitted = () => {
      const input = composer.current
      if (idOnStart === selection.current) promptHistory.current = undefined
      if (idOnStart === selection.current && input?.getClientRects().length &&
          (input.form?.contains(document.activeElement) || document.activeElement === document.body)) {
        input.focus({ preventScroll: true })
      }
      if (!suggestedText) setDrafts(old => ({ ...old, [draftKey]: old[draftKey] === draft ? '' : old[draftKey] || '' }))
      setAttachments(old => ({ ...old, [draftKey]: (old[draftKey] || []).filter(item => !images.includes(item.source)) }))
      setReferenceIds(old => ({ ...old, [draftKey]: (old[draftKey] || []).filter((id) => !chosenReferences.some((item) => item.id === id)) }))
      setDraftSkills(old => ({ ...old, [draftKey]: (old[draftKey] || []).filter((item) => !skills.some((skill) => skill.path === item.path)) }))
      for (const [editId, entry] of pendingEdits.current) {
        if (entry.key !== draftKey) continue
        pendingEdits.current.delete(editId)
        void pocket.ackQueuedEdit({ id: entry.id, host: alias, editId }).catch(() => {})
      }
    }
    try {
      if (throughQueue) {
        const receipt = await pocket.enqueueTurn({ id: idOnStart, host: alias, prompt, images, skills, mode: queueOnly ? 'queue' : mode,
          expectedTurnId: mode === 'steer' ? currentTurnId || undefined : undefined,
          cwd, agentId: agent?.id, workContext: sendWorkContext })
        clearSubmitted()
        if (receipt.status === 'uncertain' && selection.current === idOnStart) {
          setNotice('这条消息已在本地保留，服务器接收状态待核对。重连后会检查队列和聊天记录。')
        }
        void refreshQueue(idOnStart)
        void refreshHistory(idOnStart)
        return
      }
      const nextSettings = idOnStart ? {} : { model: model || undefined, effort: effort || undefined, tier: tier || undefined }
      const result = await pocket.startRun({ prompt, cwd, sessionId: idOnStart || undefined, host: alias, ...nextSettings, images, skills, agentId: agent?.id,
        workContext: sendWorkContext })
      if (result.status === 'uncertain' && idOnStart) {
        clearSubmitted()
        if (selection.current === idOnStart) setNotice('消息接收状态待核对，内容已保存在发送队列。')
        void refreshQueue(idOnStart)
        void refreshHistory(idOnStart)
        return
      }
      submitted.current.set(result.id, { id: result.id, text: draftText, attachments: attached, skills,
        references: chosenReferences.map(({ id }) => id) })
      const known = runBook.current[result.id]
      const initial: Run = {
        ...(known || { id: result.id, status: 'running', messages: [], requests: [] }), threadId: known?.threadId || idOnStart || undefined,
        pendingNew: !idOnStart, prompt: promptItem,
      }
      const run = (earlyEvents.current.get(result.id) || []).reduce(updateRun, initial)
      earlyEvents.current.delete(result.id)
      saveRun(run)
      clearSubmitted()
      if (run.threadId && run.previousSessionId && run.previousSessionId === selection.current) {
        select(run.threadId)
        if (run.continuity) setNotice(run.continuity)
      } else if (!idOnStart && run.threadId && !selection.current) select(run.threadId)
      setAtBottom(true)
    } catch (error) {
      setChatError(errorText(error))
    } finally {
      submittingMessage.current = false
      setPendingSend(undefined)
    }
  }

  function addAttachments(chosen: Attachment[]) {
    if (!chosen.length) return
    setAttachments(old => ({
      ...old,
      [draftKey]: [...new Map([...(old[draftKey] || []), ...chosen].map(item => [item.source, item])).values()].slice(0, 6),
    }))
  }

  async function chooseAttachments() {
    try {
      const chosen = pocket.chooseImageAttachments ? await pocket.chooseImageAttachments() :
        (await pocket.chooseImages()).map(source => ({ name: shortPath(source), source }))
      addAttachments(chosen)
    } catch (error) { setChatError(errorText(error)) }
  }

  async function importImages(files: File[]) {
    if (!canControl || !files.length) return
    const remaining = 6 - attached.length
    const imported: Attachment[] = []
    const problems: string[] = []
    if (files.length > remaining) problems.push('每条消息最多附 6 张图片。')
    setImportingImages(previous => ({ ...previous, [draftKey]: (previous[draftKey] || 0) + 1 }))
    try {
      for (const file of files.slice(0, remaining)) {
        try {
          if (file.size > 32 * 1024 * 1024) throw new Error(file.name + ' 超过 32 MB。')
          imported.push(await pocket.importImageAttachment({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }))
        } catch (error) { problems.push(errorText(error)) }
      }
      addAttachments(imported)
      if (selection.current === selectedId && problems.length) setChatError(problems.join(' '))
    } finally {
      setImportingImages(previous => ({ ...previous, [draftKey]: Math.max(0, previous[draftKey] - 1) }))
    }
  }

  async function inspectFile(path: string, directory = cwd) {
    if (onOpenArtifact) {
      const source = sourceFor(path, directory)
      if (source) {
        onOpenArtifact(source, gallery, { collection, context: { chatTitle: thread?.title } })
        return
      }
    }
    const generation = ++previewGeneration.current
    const cacheVersion = cacheGeneration.current
    const imageData = /^data:(image\/(?:png|jpeg|webp|gif));base64,/i.exec(path)
    if (imageData) {
      setPreviewSource(null)
      setPreviewError('')
      setPreview({ name: '会话图片', path: '', mime: imageData[1], dataUrl: path })
      return
    }
    setPreview('loading')
    setPreviewError('')
    const location = localReferencePath(path, directory, alias)?.replace(/:\d+(?::\d+)?$/, '')
    if (!location) { setPreview(null); return }
    setPreviewSource({ path: location, cwd: directory, host: alias })
    if (!savingFile) setDownload(null)
    const kind = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic)$/i.test(location) ? 'image' : 'file'
    const entry: CacheEntry = { host: host.id, id: selectedId, kind, key: location }
    let authoritative = false
    let hydrated = false
    const cached = selectedId && disk.cacheRead?.(entry).then(value => {
      if (!value || authoritative || generation !== previewGeneration.current || cacheVersion !== cacheGeneration.current) return
      const file = value as FilePreview
      if (!file.name || !file.path) return
      hydrated = true
      setPreview(file)
    }, () => {})
    try {
      const result = await pocket.previewFile({ path: location, cwd: directory, host: alias })
      authoritative = true
      if (generation === previewGeneration.current) setPreview(result)
      if (selectedId && cacheVersion === cacheGeneration.current) void disk.cacheWrite?.({ ...entry, value: result }).catch(() => {})
    } catch (error) {
      await cached
      if (generation === previewGeneration.current) {
        if (!hydrated) setPreview(null)
        setPreviewError(errorText(error) + (hydrated ? ' · 当前显示本地缓存。' : ''))
      }
    }
  }

  function closePreview() { previewGeneration.current += 1; setPreview(null); setPreviewSource(null); setPreviewError('') }

  async function startVoice() {
    composer.current?.focus()
    const fallback = /Windows/i.test(navigator.userAgent)
      ? '可在输入框按 Win+H 使用 Windows 联机语音输入。'
      : '可在输入框使用系统听写快捷键。'
    if (dictation || !voice.startDictation) {
      if (!dictation) setNotice(fallback)
      return
    }
    setNotice('')
    dictationDraft.current = draftKey
    setDictation({ state: 'starting', text: '', level: 0 })
    try {
      if (!await voice.startDictation()) {
        dictationDraft.current = ''
        setDictation(null)
        setNotice(previous => previous || '听写未启动。' + fallback)
      }
    } catch (error) {
      dictationDraft.current = ''
      setDictation(null)
      setNotice(errorText(error))
    }
  }

  function endVoice(keep: boolean) {
    const text = dictation?.text.trim()
    const target = dictationDraft.current
    dictationDraft.current = ''
    setDictation(null)
    if (keep && text && target) {
      setDrafts(old => ({ ...old, [target]: [old[target], text].filter(Boolean).join(' ') }))
      composer.current?.focus()
    } else {
      void voice.cancelDictation?.().catch(error => setNotice(errorText(error)))
    }
  }

  function openDialog(next: typeof dialog, value: string) {
    if (next === 'goal' || next === 'clear-goal') goalDialogThread.current = selection.current
    setMenu(false)
    setDialog(next)
    setDialogInput(value)
    setDialogError('')
  }

  function openThreadDialog(action: 'rename' | 'delete', target: Thread, source = host) {
    setContextMenu(null)
    setThreadTarget({ thread: target, host: source })
    openDialog(action, action === 'rename' ? target.title : '')
  }

  function openGoal(objective = goal?.objective || '', existing = goal) {
    if (!canControl) { setChatError('此会话当前无法设置目标。'); return }
    setGoalDirectory(cwd)
    initialGoalBudget.current = existing?.tokenBudget == null ? '' : String(existing.tokenBudget)
    setGoalBudget(initialGoalBudget.current)
    openDialog('goal', objective)
  }

  function clearGoalCommandDraft() {
    if (/^\/goal(?:\s|$)/i.test(draft.trim())) {
      setDrafts(previous => previous[draftKey] === draft ? { ...previous, [draftKey]: '' } : previous)
    }
  }

  async function submitGoalCommand(argument: string, fromDraft: boolean) {
    if (goalMutation.current || launching) return
    if (!canControl || connectionError) { setChatError('此会话当前无法设置目标。'); return }
    const action = argument.toLowerCase()
    setChatError('')
    if (!argument || action === 'edit') {
      openGoal()
      if (fromDraft) clearGoalCommandDraft()
      return
    }
    if (!selectedId && ['pause', 'resume', 'clear'].includes(action)) {
      setChatError('当前会话没有目标。')
      return
    }
    if (action === 'clear') { openDialog('clear-goal', ''); return }
    if (action === 'pause' || action === 'resume') {
      try {
        if (await changeGoal(action === 'pause' ? 'paused' : 'active') && fromDraft) clearGoalCommandDraft()
      } catch (error) { setChatError(errorText(error)) }
      return
    }
    if (!selectedId && !cwd) { openGoal(argument); return }
    try {
      const existing = selectedId
        ? goal || await pocket.getGoal({ id: selectedId, host: alias })
        : null
      if (selection.current !== selectedId) return
      if (existing) { openGoal(argument, existing); return }
      if (await saveGoal(argument, cwd) && fromDraft) clearGoalCommandDraft()
    } catch (error) { setChatError(errorText(error)) }
  }

  async function saveGoal(objective: string, directory: string, tokenBudget?: number | null) {
    if (goalMutation.current) return false
    if (!canControl) throw new Error('此会话当前无法设置目标。')
    if (!selectedId && !directory) throw new Error('请选择工作目录。')
    goalMutation.current = true
    setGoalBusy(true)
    const version = ++goalVersion.current
    try {
      if (selectedId) {
        const result = await pocket.setGoal({ id: selectedId, host: alias, objective, tokenBudget, workContext, cwd: directory })
        if (selection.current === selectedId && goalVersion.current === version) setGoal(result)
      } else {
        const result = await pocket.startGoal({ cwd: directory, host: alias, objective, tokenBudget,
          workContext, model: model || undefined, effort: effort || undefined, tier: tier || undefined })
        setCatalogVersion(value => value + 1)
        if (!selection.current) {
          selectDirectory(directory)
          select(result.thread.id)
          goalDialogThread.current = result.thread.id
          setSelectedThread(result.thread)
          setGoal(result.goal)
        }
        if (result.error) throw new Error(result.error)
      }
      return true
    } finally {
      goalMutation.current = false
      setGoalBusy(false)
    }
  }

  async function readCacheUsage() {
    if (!disk.cacheStats) return
    setDialogBusy(true)
    setDialogError('')
    try {
      const [all, current] = await Promise.all([
        disk.cacheStats({}), selectedId ? disk.cacheStats({ host: host.id, id: selectedId }) : Promise.resolve(undefined),
      ])
      setCacheUsage({ all, current })
    } catch (error) { setDialogError(errorText(error)) }
    finally { setDialogBusy(false) }
  }

  const openCacheManagement = () => {
    setCacheUsage({})
    setClearAll(false)
    openDialog('cache', '')
    void readCacheUsage()
  }

  async function clearCache(scope: CacheScope) {
    if (!disk.cacheClear) return
    if (!scope.id && !clearAll) { setClearAll(true); return }
    cacheGeneration.current += 1
    invalidateArtifactPrefetch(scope)
    setDialogBusy(true)
    setDialogError('')
    try {
      await disk.cacheClear(scope)
      setClearAll(false)
      await readCacheUsage()
    } catch (error) { setDialogError(errorText(error)) }
    finally { setDialogBusy(false) }
  }

  async function savePreview() {
    if (!previewSource || savingFile) return
    const transferId = crypto.randomUUID()
    downloadId.current = transferId
    setSavingFile(true)
    setDownload(null)
    setPreviewError('')
    try {
      await pocket.saveFile({ ...previewSource, transferId })
    } catch (error) { setPreviewError(errorText(error)) }
    finally { setSavingFile(false) }
  }

  function cancelDownload() {
    if (downloadId.current) void pocket.cancelDownload(downloadId.current).catch(error => setPreviewError(errorText(error)))
  }

  async function compact() {
    setMenu(false)
    if (!canCompact) {
      setNotice('可在空闲的会话中压缩上下文。')
      return false
    }
    const id = selectedId
    setCompacting(id)
    try {
      await pocket.compact({ id, host: alias })
      if (selection.current === id) void refreshHistory(id)
      return true
    } catch (error) {
      if (selection.current === id) setChatError(errorText(error))
      return false
    } finally {
      setCompacting(current => current === id ? undefined : current)
    }
  }

  async function submitDialog(event: FormEvent) {
    event.preventDefault()
    setDialogBusy(true)
    setDialogError('')
    try {
      const input = dialogInput.trim()
      if ((dialog === 'goal' || dialog === 'clear-goal') && goalDialogThread.current !== selection.current) {
        throw new Error('当前会话已切换，请重新打开目标。')
      }
      if (dialog === 'clear-queue' && selectedId && canControl) {
        const pending: QueueItem[] = []
        const cursors = new Set<string>()
        let after: string | undefined
        do {
          const page = await pocket.listQueue({ id: selectedId, host: alias, limit: 100, cursor: after })
          pending.push(...page.items)
          if (!page.nextCursor || cursors.has(page.nextCursor)) break
          cursors.add(page.nextCursor)
          after = page.nextCursor
        } while (after)
        let failed = 0
        for (const item of new Map(pending.map((item) => [item.id, item])).values()) {
          if (item.uncertain && !item.editable) continue
          try { await pocket.deleteQueued({ id: selectedId, host: alias, queuedSubmissionId: item.id }) }
          catch { failed += 1 }
        }
        await refreshQueue(selectedId)
        if (failed) throw new Error(`${failed} 条消息暂未移除，请检查更新后的队列。`)
      }
      if (dialog === 'directory') selectDirectory(input)
      if (dialog === 'image') {
        if (!input.startsWith('/')) { setDialogError('请输入远程主机上的绝对路径。'); return }
        addAttachments([{ name: shortPath(input), source: input }])
      }
      if (dialog === 'goal') {
        const rawBudget = goalBudget.trim()
        const budget = rawBudget ? Number(rawBudget) : null
        if (rawBudget && (!/^\d+$/.test(rawBudget) || !Number.isSafeInteger(budget) || Number(budget) <= 0)) {
          throw new Error('Token 预算必须是正整数。')
        }
        if (await saveGoal(input, goalDirectory.trim(), rawBudget === initialGoalBudget.current ? undefined : budget)) {
          clearGoalCommandDraft()
        }
      }
      if (dialog === 'clear-goal' && await changeGoal()) clearGoalCommandDraft()
      if (dialog === 'rename' && threadTarget) {
        const { thread: target, host: source } = threadTarget
        const { id } = target
        await pocket.renameThread({ id, host: source.alias || undefined, title: input })
        onChatChanged?.({ hostId: source.id, id, title: input })
        if (source.id === host.id) setThreads(items => items.map(item => item.id === id ? { ...item, title: input, titleState: 'synced' } : item))
        if (source.id === host.id && id === selection.current) setSelectedThread(current => ({ ...(current?.id === id ? current : target), title: input, titleState: 'synced' }))
        setCatalogVersion(value => value + 1)
      }
      if (dialog === 'delete' && threadTarget) {
        const { thread: target, host: source } = threadTarget
        const { id } = target
        await pocket.deleteThread({ id, host: source.alias || undefined })
        onChatChanged?.({ hostId: source.id, id, deleted: true })
        if (source.id === host.id) setThreads(items => items.filter(item => item.id !== id))
        if (source.id === host.id && selection.current === id) select('')
        setCatalogVersion(value => value + 1)
      }
      setDialog(null)
    } catch (error) { setDialogError(errorText(error)) }
    finally { setDialogBusy(false) }
  }

  async function changeGoal(status?: 'active' | 'paused' | 'complete') {
    if (!selectedId || !canControl || goalMutation.current) return false
    goalMutation.current = true
    setGoalBusy(true)
    const version = ++goalVersion.current
    try {
      let result = null
      if (status) result = await pocket.setGoal({ id: selectedId, host: alias, status, workContext, cwd })
      else await pocket.clearGoal({ id: selectedId, host: alias })
      if (selection.current === selectedId && goalVersion.current === version) setGoal(result)
      return true
    } finally {
      goalMutation.current = false
      setGoalBusy(false)
    }
  }

  function changeGoalFromButton(status: 'active' | 'paused' | 'complete') {
    setChatError('')
    void changeGoal(status).catch(error => setChatError(errorText(error)))
  }

  function runGoalDialogAction(status: 'active' | 'paused') {
    if (goalDialogThread.current !== selection.current) {
      setDialogError('当前会话已切换，请重新打开目标。')
      return
    }
    setDialogError('')
    void changeGoal(status).then(changed => { if (changed) clearGoalCommandDraft() }, error => setDialogError(errorText(error)))
  }

  function loadEarlier(automatic = false) {
    if (!cursor || !selectedId || historyBusy || olderLoading.current) return
    if (automatic && automaticCursor.current === cursor) return
    automaticCursor.current = cursor
    followsLiveEnd.current = false
    setAtBottom(false)
    void refreshHistory(selectedId, cursor)
  }

  const projectChats = useMemo(() => {
    const grouped = new Map<string, Thread[]>()
    for (const item of threads) {
      if (!item.cwd) continue
      const chats = grouped.get(item.cwd)
      if (chats) chats.push(item)
      else grouped.set(item.cwd, [item])
    }
    if (!catalogTerm) for (const path of expandedProjects) if (!grouped.has(path)) grouped.set(path, [])
    return [...grouped]
  }, [catalogTerm, expandedProjects, threads])
  const stop = () => {
    if (running) stopped.current.add(running.id)
    const result = running ? pocket.cancelRun(running.id) : selectedId && externalActive ? pocket.cancelThread({ id: selectedId, host: alias }) : null
    if (result) void result.then((accepted) => {
      if (!accepted && running) stopped.current.delete(running.id)
    }).catch((error) => {
      if (running) stopped.current.delete(running.id)
      setChatError(errorText(error))
    })
  }

  async function interruptForQueueHead() {
    if (!interruptTarget || !canControl || queuePending || selectedId !== interruptTarget.threadId) return
    const target = interruptTarget
    setQueuePending(target.item.id)
    setDialogError('')
    const runningId = running?.turnId === target.turnId ? running.id : undefined
    if (runningId) stopped.current.add(runningId)
    try {
      const response = await pocket.interruptAndStartQueued({ host: alias, id: target.threadId, expectedTurnId: target.turnId, queuedSubmissionId: target.item.id })
      if (response.note) setNotice(response.note)
      setInterruptTarget(undefined)
    } catch (error) {
      if (runningId) stopped.current.delete(runningId)
      setDialogError(errorText(error))
      await refreshQueue(target.threadId)
    } finally {
      setQueuePending(undefined)
      void refreshQueue(target.threadId)
      void refreshHistory(target.threadId)
    }
  }

  function restoreStopped(entry: StoppedDraft) {
    setDrafts(old => ({ ...old, [draftKey]: [old[draftKey], entry.text].filter(Boolean).join('\n\n') }))
    setAttachments(old => ({ ...old, [draftKey]: [...(old[draftKey] || []), ...entry.attachments].filter((item, index, list) => list.findIndex(({ source }) => item.source === source) === index) }))
    setDraftSkills(old => ({ ...old, [draftKey]: [...(old[draftKey] || []), ...entry.skills].filter((item, index, list) => list.findIndex(({ path }) => item.path === path) === index) }))
    setReferenceIds(old => ({ ...old, [draftKey]: [...new Set([...(old[draftKey] || []), ...(entry.references || [])])] }))
    setStoppedDrafts(old => ({ ...old, [draftKey]: (old[draftKey] || []).filter(({ id }) => id !== entry.id) }))
    composer.current?.focus()
  }

  function requestQueueEdit(item: QueueItem) {
    if (hasDraft) setQueueMerge({ threadId: selectedId, item })
    else void editQueueItem(item)
  }

  async function moveQueued(source: string, target: string) {
    if (!selectedId || !canReorderQueue || source === target) return
    const id = selectedId
    const expectedSubmissionIds = nativeQueue.map(item => item.id)
    const from = expectedSubmissionIds.indexOf(source)
    const to = expectedSubmissionIds.indexOf(target)
    if (from < 0 || to < 0) return
    const queuedSubmissionIds = [...expectedSubmissionIds]
    queuedSubmissionIds.splice(from, 1)
    queuedSubmissionIds.splice(to, 0, source)
    setQueuePending(source)
    try {
      await pocket.reorderQueued({ id, host: alias, expectedSubmissionIds, queuedSubmissionIds })
    } catch (error) {
      if (selection.current === id) setChatError(errorText(error))
    } finally {
      await refreshQueue(id)
      setQueuePending(current => current === source ? undefined : current)
    }
  }

  async function editQueueItem(item: QueueItem) {
    if (!selectedId || queuePending || item.uncertain && !item.editable) return
    const id = selectedId
    setQueuePending(item.id)
    try {
      const result = await pocket.editQueued({ id, host: alias, queuedSubmissionId: item.id })
      if (result.status === 'uncertain') {
        if (selection.current === id) setNotice(result.note || '撤回结果待核对。')
        return
      }
      if (!result.editId || pendingEdits.current.has(result.editId)) return
      pendingEdits.current.set(result.editId, { id, key: id })
      setDrafts((old) => ({ ...old, [id]: [old[id], result.text].filter(Boolean).join('\n\n') }))
      setAttachments((old) => ({ ...old, [id]: [...new Map([...(old[id] || []),
        ...(result.images || []).map((source, index) => ({ source, name: source.startsWith('data:') ? '排队图片 ' + (index + 1) : shortPath(source) })),
      ].map((image) => [image.source, image])).values()] }))
      setDraftSkills((old) => ({ ...old, [id]: [...new Map([...(old[id] || []), ...(result.skills || [])]
        .map((skill) => [skill.path, skill])).values()] }))
      if (selection.current === id) composer.current?.focus()
    } catch (error) {
      if (selection.current === id) setChatError(errorText(error))
    } finally {
      await refreshQueue(id)
      setQueuePending((current) => current === item.id ? undefined : current)
    }
  }
  const updateQueued = async (item: QueueItem, promote = false) => {
    if (!selectedId || queuePending || (!canControl && !item.uncertain) ||
      (promote && (!canControl || item.uncertain || updatingSettings || compactBusy || busy && !currentTurnId))) return
    const id = selectedId
    setQueuePending(item.id)
    try {
      if (promote) {
        const result = await pocket.promoteQueued({
          id, host: alias, queuedSubmissionId: item.id,
          expectedTurnId: busy ? currentTurnId || undefined : undefined,
        })
        if (selection.current === id) {
          if (result.note || result.status === 'uncertain') setNotice(result.note || '发送结果待核对，请查看会话记录。')
          void refreshHistory(id)
        }
      } else {
        await pocket.deleteQueued({ id, host: alias, queuedSubmissionId: item.id })
      }
    } catch (error) {
      if (selection.current === id) setChatError(errorText(error))
    } finally {
      await refreshQueue(id)
      setQueuePending(current => current === item.id ? undefined : current)
    }
  }
  const title = thread?.title || (selectedId ? 'Codex 会话' : '新建会话')
  const dialogTitle = dialog === 'directory' ? '工作目录' : dialog === 'goal' ? (goal ? '会话目标' : '设置目标') :
    dialog === 'clear-goal' ? '清除目标' : dialog === 'delete' ? '删除会话' :
      dialog === 'clear-queue' ? '清空待发送消息' : dialog === 'image' ? '添加远程图片' : dialog === 'cache' ? '缓存管理' : '重命名会话'

  const catalogVisible = externalCatalog ? sidebarHidden !== true : listOpen
  // The sidebar only needs to know which chats have drafts, not the text being typed.
  const { catalogRows, firstMatch } = useMemo(() => {
    if (!receivesCatalog) return { catalogRows: null, firstMatch: undefined }
    const localDrafts = new Set(draftIds.split('\n'))
    const search = query.trim().toLowerCase()
    const openMatches = (openChats || []).filter(tab => !search || [tab.title, tab.directory, tab.host.name].some(value => value.toLowerCase().includes(search)))
    const openHere = new Set(openMatches.filter(tab => tab.host.id === host.id).map(tab => tab.id))
    const recentThreads = openCollapsed && query.trim() ? threads : threads.filter(item => !openHere.has(item.id))
    const displayedOpenChats = !openCollapsed && openMatches.length > 0
    const projectOpenGroups = new Map<string, OpenChatEntry[]>()
    for (const tab of openMatches) {
      const key = JSON.stringify([tab.host.id, tab.directory])
      const group = projectOpenGroups.get(key)
      if (group) group.push(tab); else projectOpenGroups.set(key, [tab])
    }
    const selectableCatalogKeys = [...(!openCollapsed ? openMatches : []).map(tab => chatActivityKey(tab.host.alias, tab.id)),
      ...recentThreads.map(thread => chatActivityKey(alias, thread.id))]
    const selectedOpen = openMatches.filter(tab => catalogSelection.has(chatActivityKey(tab.host.alias, tab.id)))
    function renderCatalogChat(item: Thread, tab?: OpenChatEntry) {
      const source = tab?.host || host
      const catalogAgent = catalogAgents?.get(source.id + ':' + item.id)
      const actor = chatActor(item, catalogAgent)
      const snippet = [tab && source.id !== host.id ? source.name : '', actor.identity !== 'Codex' ? actor.name : '',
        item.preview?.trim()].filter(Boolean).join(' · ')
      const selected = tab ? tab.active : item.id === selectedId
      const key = chatActivityKey(source.alias, item.id)
      const running = chatActivity?.get(key) ?? isActive(item.status)
      const unread = !running && unreadChats?.has(key)
      const hasStoredDraft = otherDrafts.has(key) || localDrafts.has(item.id) && source.id === host.id
      return <div className={'session-catalog-row' + (tab ? ' session-open-row' : '')} key={source.id + ':' + item.id}>
        <button type="button" className={`session-thread session-inbox-row ${selected ? 'selected' : ''}`} title={[item.title, actor.name, item.cwd].filter(Boolean).join(' · ')}
          aria-current={selected ? 'true' : undefined} aria-label={item.title + (running ? ' · 执行中' : unread ? ' · 未读结果' : '') + (hasStoredDraft ? ' · 有未发送草稿' : '')}
          data-multi-selected={catalogSelection.has(key) || undefined}
          onClick={event => {
            if (onMarkChatsRead && (event.metaKey || event.ctrlKey || event.shiftKey)) {
              const start = lastCatalogPick.current ? selectableCatalogKeys.indexOf(lastCatalogPick.current) : -1
              const end = selectableCatalogKeys.indexOf(key)
              setCatalogSelection(previous => {
                const next = new Set(previous)
                if (event.shiftKey && start >= 0 && end >= 0) {
                  for (const entry of selectableCatalogKeys.slice(Math.min(start, end), Math.max(start, end) + 1)) next.add(entry)
                } else if (next.has(key)) next.delete(key)
                else next.add(key)
                return next
              })
              lastCatalogPick.current = key
              return
            }
            setCatalogSelection(new Set())
            lastCatalogPick.current = key
            if (tab) onOpenChatTab?.(tab)
            else pickThread(item)
            if (hasStoredDraft) requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('pocket:focus-chat-draft', { detail: { id: item.id, hostId: source.id } })))
          }}
          onContextMenu={event => {
            event.preventDefault()
            showThreadActions(item, event.currentTarget, event, tab)
          }}
          onKeyDown={event => {
            if (!(event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) return
            event.preventDefault()
            showThreadActions(item, event.currentTarget, undefined, tab)
          }}
          draggable={externalCatalog} onDragStart={event => {
            event.dataTransfer.effectAllowed = 'copy'
            event.dataTransfer.setData('application/x-pocket-thread', JSON.stringify({ id: item.id, title: item.title, directory: item.cwd || '', hostId: source.id }))
          }}>
          <span className="session-inbox-avatar" aria-label={actor.name}>
            <AgentAvatar identity={actor.identity} icon={actor.icon} size={26} />
          </span>
          <span className="inbox-row-copy"><strong>{item.title}</strong>{snippet && <small>{snippet}</small>}</span>
          {hasStoredDraft && <Pencil size={12} aria-label="有未发送草稿"><title>有未发送草稿</title></Pencil>}
          {running ? <ChatActivitySpinner size={16} /> : unread ? <span className="session-result-unread" title="有未读结果" aria-hidden="true" /> : null}
          {tab?.pinned ? <Pin size={12} aria-label="已固定" /> : !tab && <time>{threadTime(item.updatedAt)}</time>}
        </button>
        {!!tab && !tab.pinned && onCloseChatTab ? <button type="button" className="session-icon-button session-catalog-actions"
          aria-label={'关闭 ' + item.title + ' 标签页'} title="关闭标签页"
          onClick={() => onCloseChatTab(tab)}><X size={14} /></button> :
          <button type="button" className="session-icon-button session-catalog-actions"
          aria-label={item.title + ' · 会话操作'} title="会话操作" aria-haspopup="menu"
          aria-expanded={contextMenu?.kind === 'chat' && contextMenu.host.id === source.id && contextMenu.thread.id === item.id}
          onClick={(event) => showThreadActions(item, event.currentTarget, undefined, tab)}><Ellipsis size={15} /></button>}
      </div>
    }
    const firstMatch = displayedOpenChats ? () => onOpenChatTab?.(openMatches[0])
      : recentThreads.length ? () => pickThread(recentThreads[0]) : undefined
    const catalogRows = <>
        {catalogSelection.size > 0 && <div className="session-catalog-batch" role="group" aria-label="会话批量操作">
          <small>{catalogSelection.size} 项已选</small>
          <button type="button" className="session-inline-link" onClick={() => { onMarkChatsRead?.(catalogSelection); setCatalogSelection(new Set()) }}>标为已读</button>
          {selectedOpen.some(tab => !tab.pinned) && <>
            <button type="button" className="session-inline-link" onClick={() => { selectedOpen.filter(tab => !tab.pinned).forEach(tab => onPinChatTab?.(tab)); setCatalogSelection(new Set()) }}>固定</button>
            <button type="button" className="session-inline-link" onClick={() => { selectedOpen.filter(tab => !tab.pinned).forEach(tab => onCloseChatTab?.(tab)); setCatalogSelection(new Set()) }}>关闭</button>
          </>}
          <button type="button" className="session-icon-button" aria-label="取消选择" onClick={() => setCatalogSelection(new Set())}><X size={14} /></button>
        </div>}
        {listView === 'projects' ? projectChats.map(([path, recent], index) => {
          const expanded = expandedProjects.has(path)
          const regionId = listId + '-project-' + index
          return <div className="session-project" key={path}>
            <button type="button" className="session-thread session-project-heading" title={path}
              aria-expanded={expanded} aria-controls={expanded ? regionId : undefined}
              aria-haspopup="menu"
              onContextMenu={event => { event.preventDefault(); showProjectActions(path, event.currentTarget, event) }}
              onKeyDown={event => {
                if (!(event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) return
                event.preventDefault()
                showProjectActions(path, event.currentTarget)
              }}
              onClick={() => updateCatalogNavigation(current => {
                const next = new Set(current.expandedProjects)
                if (next.has(path)) next.delete(path)
                else next.add(path)
                return { ...current, expandedProjects: next }
              })}>
              {expanded ? <FolderOpen size={15} /> : <Folder size={15} />}
              <span className="session-project-path">
                <strong>{shortPath(path)}</strong>
                {parentDirectory(path) && <small dir="auto">{parentDirectory(path)}</small>}
              </span>
              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
            {expanded && <ProjectSessionChats key={catalogTerm} path={path} regionId={regionId} term={catalogTerm} version={catalogVersion}
              recent={recent} load={loadProjectChats} renderChat={renderCatalogChat} pages={pages}
              pageKey={JSON.stringify([host.id, alias, catalogTerm, path])} />}
          </div>
        }) : <>
          {!!openMatches.length && <section className="session-open-chats" aria-label="已打开的会话">
            <button type="button" className="session-catalog-section" aria-expanded={!openCollapsed}
              onClick={() => updateCatalogNavigation(current => ({ ...current, openCollapsed: !current.openCollapsed }))}>
              {openCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}<span>已打开</span><small>{openMatches.length}</small>
            </button>
            {!openCollapsed && [...projectOpenGroups].map(([key, group]) => {
              const { host: source, directory } = group[0]
              const collapsed = closedOpenGroups.has(key)
              return <div key={key} className="session-open-project">
                <div className="session-open-project-header">
                  <button type="button" className="session-catalog-section" aria-expanded={!collapsed} title={directory} onClick={() => setClosedOpenGroups(previous => {
                    const next = new Set(previous)
                    if (next.has(key)) next.delete(key); else next.add(key)
                    return next
                  })}>{collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}<span>{shortPath(directory) || source.name}</span><small>{group.length}</small></button>
                  {onCloseProjectChatTabs && group.some(tab => !tab.pinned) && <button type="button" className="session-icon-button" aria-label="关闭项目中未固定的标签页"
                    title="关闭项目中未固定的标签页" onClick={() => onCloseProjectChatTabs(directory, source.id)}><X size={13} /></button>}
                </div>
                {!collapsed && group.map(tab => {
                  const live = tab.host.id === host.id ? threads.find(item => item.id === tab.id) : undefined
                  return renderCatalogChat({ ...live, id: tab.id, title: tab.title, cwd: tab.directory }, tab)
                })}
              </div>
            })}
          </section>}
          {!!recentThreads.length && !!openMatches.length && <h3 className="session-catalog-section session-recent-heading">最近记录</h3>}
          {recentThreads.map(item => renderCatalogChat(item))}
        </>}
        {!(listView === 'projects' ? projectChats.length : recentThreads.length || openMatches.length) && !catalogBusy && !catalogError &&
          <p className="session-list-note">{query ? '未找到匹配会话' : listView === 'projects' ? '暂无项目会话' : '暂无会话'}</p>}
    </>
    return { catalogRows, firstMatch }
  }, [receivesCatalog, draftIds, query, openChats, host, openCollapsed, threads, alias, catalogSelection, catalogAgents,
    selectedId, chatActivity, unreadChats, otherDrafts, onMarkChatsRead, onOpenChatTab, onCloseChatTab, onPinChatTab,
    onCloseProjectChatTabs, contextMenu, externalCatalog, onCatalogOpen, overlayList, select, listView, projectChats,
    expandedProjects, listId, updateCatalogNavigation, catalogTerm, catalogVersion, loadProjectChats, pages, closedOpenGroups,
    catalogBusy, catalogError])

  const catalogAlert = catalogError && <div className="session-list-note session-error-text" role="alert">
    <span title={catalogError.message}>{catalogError.retryAt ? '连接中断，将自动重试' : catalogError.message}</span>
    <button type="button" className="session-inline-link" onClick={() => void loadThreads(catalogError.after, true)}>重试</button>
  </div>
  const catalog = receivesCatalog && <aside className="session-list" id={listId} aria-label="会话列表" onKeyDown={event => {
      if (overlayList && event.key === 'Escape') { event.stopPropagation(); closeList() }
    }}>
      <div className="session-list-heading"><h2>会话</h2>
        <div className="session-list-actions">
          <button type="button" className="session-icon-button" title="刷新会话列表" aria-label="刷新会话列表" disabled={!!catalogBusy}
            onClick={() => listView === 'threads' ? void loadThreads(undefined, true) : setCatalogVersion(value => value + 1)}>
            <RefreshCw size={15} className={catalogBusy ? 'session-spin' : undefined} />
          </button>
          <button type="button" className="session-icon-button session-new-icon" title="新建会话" aria-label="新建会话" onClick={launchNew}><Plus size={17} /></button>
          {overlayList && <button type="button" className="session-icon-button" title="收起列表" aria-label="收起列表" onClick={closeList}><X size={16} /></button>}
        </div>
      </div>
      <div className="session-search"><Search size={15} /><input ref={listSearch} aria-label="搜索会话" placeholder="搜索会话…" value={query}
        onChange={event => setQuery(event.target.value)} onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
              !query.trim() || catalogBusy || catalogTerm !== query.trim() || listView !== 'threads') return
          event.preventDefault()
          firstMatch?.()
        }} />
        {query && <button type="button" className="session-icon-button" title="清除会话搜索" aria-label="清除会话搜索"
          onClick={() => { setQuery(''); listSearch.current?.focus() }}><X size={13} /></button>}
      </div>
      <div className="session-list-tabs">
        <button type="button" className={listView === 'threads' ? 'selected' : ''} aria-pressed={listView === 'threads'} onClick={() => setListView('threads')}>最近</button>
        <button type="button" className={listView === 'projects' ? 'selected' : ''} aria-pressed={listView === 'projects'} onClick={() => setListView('projects')}>项目</button>
      </div>
      {!catalogError?.after && catalogAlert}
      <div className="session-list-scroll">
        {catalogRows}
        {catalogBusy && (catalogBusy === 'more' || !threads.length) && <div className="session-list-note"><LoaderCircle size={14} className="session-spin" /> 读取会话…</div>}
        {catalogError?.after && catalogAlert}
        {threadCursor && !catalogBusy && !catalogError && <button className="session-list-more" type="button" onClick={() => void loadThreads(threadCursor)}>
          {listView === 'projects' ? '加载更多项目' : '加载更多'}
        </button>}
      </div>
      <div className="session-list-footer"><Terminal size={14} /><span>{host.name}</span>
        {disk.cacheStats && <button className="session-icon-button" type="button" aria-label="缓存管理" title="缓存管理"
          onClick={openCacheManagement}><Database size={14} /></button>}
      </div>
    </aside>

  return <section className={[
    'sessions', isCompact && 'sessions-compact', overlayList && 'sessions-overlay-list', (externalCatalog || !listOpen) && 'sessions-hide-list',
  ].filter(Boolean).join(' ')} aria-label="Codex 会话" style={{ '--sidebar-width': `${listWidth}px` } as CSSProperties}>
    {overlayList && listOpen && <div className="session-list-scrim" aria-hidden="true" onMouseDown={closeList} />}
    {externalCatalog ? catalogTarget && createPortal(catalog, catalogTarget) : catalog}
    {!externalCatalog && listOpen && listDivider}
    {fileActions.menu}
    {contextMenu && (() => {
      const choose = (action: () => void) => {
        setContextMenu(null)
        contextMenu.anchor.trigger.focus({ preventScroll: true })
        action()
      }
      return <ActionMenu anchor={contextMenu.anchor} className="session-menu session-context-menu"
        label={contextMenu.kind === 'project' ? '项目操作' : '会话操作'} close={() => setContextMenu(null)}>
        {contextMenu.kind === 'project' ? <>
          <button type="button" role="menuitem" onClick={() => choose(() => copyCatalog(contextMenu.directory))}><Copy size={14} />复制项目路径</button>
          {onNewChatAt && <button type="button" role="menuitem" onClick={() => choose(() => onNewChatAt(contextMenu.directory))}><Plus size={14} />在项目中开始会话</button>}
        </> : (() => {
          const { thread: target, host: source, tab } = contextMenu
          const directory = target.cwd || ''
          const data = { id: target.id, title: target.title, directory, hostId: source.id }
          const canModify = target.access !== 'queueOnly'
          const running = chatActivity?.get(chatActivityKey(source.alias, target.id)) ?? isActive(target.status)
          return <>
            {onOpenInSplit && <button type="button" role="menuitem" onClick={() => choose(() => onOpenInSplit(target.id, directory, source.id))}><PanelRightOpen size={14} />在右侧分栏打开</button>}
            {onOpenInWindow && <button type="button" role="menuitem" onClick={() => choose(() => onOpenInWindow(target.id, directory, source.id))}><ExternalLink size={14} />在新窗口打开</button>}
            {onAddChatToKnowledge && source.id !== 'demo' && <button type="button" role="menuitem" onClick={() => choose(() => onAddChatToKnowledge(data))}><BookOpen size={14} />添加到资料库…</button>}
            <hr />
            <button type="button" role="menuitem" onClick={() => choose(() => copyCatalog('[会话](' + chatHref(data) + ')'))}><Link2 size={14} />复制会话链接</button>
            {directory && <button type="button" role="menuitem" onClick={() => choose(() => copyCatalog(directory))}><Copy size={14} />复制工作目录</button>}
            {tab && onPinChatTab && <button type="button" role="menuitem" onClick={() => choose(() => onPinChatTab(tab))}>
              {tab.pinned ? <PinOff size={14} /> : <Pin size={14} />}{tab.pinned ? '取消固定标签页' : '固定标签页'}
            </button>}
            {tab && !tab.pinned && onCloseChatTab && <button type="button" role="menuitem" onClick={() => choose(() => onCloseChatTab(tab))}><X size={14} />关闭标签页</button>}
            <hr />
            <button type="button" role="menuitem" disabled={!canModify} onClick={() => choose(() => openThreadDialog('rename', target, source))}><Pencil size={14} />重命名</button>
            <button type="button" role="menuitem" className="session-danger" disabled={!canModify || running}
              onClick={() => choose(() => openThreadDialog('delete', target, source))}><Trash2 size={14} />删除会话</button>
          </>
        })()}
      </ActionMenu>
    })()}
    <main className="session-main">
      <header className="session-header">
        {(!externalCatalog || onToggleSidebar) && <button className="session-icon-button session-toggle-list" ref={listToggle} type="button"
          title={catalogVisible ? '隐藏会话列表' : '显示会话列表'} aria-label={catalogVisible ? '隐藏会话列表' : '显示会话列表'}
          aria-controls={!externalCatalog || catalogTarget ? listId : undefined} aria-expanded={catalogVisible}
          onClick={() => externalCatalog ? onToggleSidebar?.() : setListOpen(value => !value)}><PanelLeft size={16} /></button>}
        <div className="session-header-text">
          {(!workspaceAssistant || showRunning) && <div className="session-heading-line">
            {!workspaceAssistant && replyActor.identity !== 'Codex' && <span className="session-heading-actor" title={replyActor.name}>
              <AgentAvatar identity={replyActor.identity} icon={replyActor.icon} size={20} /><span>{replyActor.name}</span><ChevronRight size={12} />
            </span>}
            {!workspaceAssistant && <h1 title={title}>{title}</h1>}
            {showRunning && <ChatActivitySpinner size={15} />}
          </div>}
          <div className="session-heading-meta">
          <button type="button" title={cwd || '选择工作目录'} className="session-directory" disabled={!!selectedId}
            onClick={() => openDialog('directory', directory)}><Folder size={13} /><span>{cwd || '选择工作目录'}</span>{!selectedId && <ChevronDown size={12} />}</button>
          {selectedId && cwd && <CopyButton value={cwd} title="复制工作目录" />}
          {parentThreadId && parentThreadId !== selectedId && <button type="button" className="session-inline-link session-parent-thread"
            onClick={() => openRelatedThread(parentThreadId)}><ArrowLeft size={13} /> 返回父会话</button>}
          {thread?.titleState && <small className="session-title-state">{thread.titleState === 'preview' ? '暂用标题' : '已同步至 Codex'}</small>}
          </div>
        </div>
        {selectedId && <div className="session-top-actions">
          <CopyButton value={selectedId} title="复制会话 ID" />
          <div className="session-menu-anchor"><button className="session-icon-button" type="button" aria-label="会话操作"
            aria-expanded={menu} onClick={() => setMenu(value => !value)}><Ellipsis size={20} /></button>
            {menu && <div className="session-menu">
              {onOpenInSplit && <button type="button" onClick={() => { setMenu(false); onOpenInSplit(selectedId, cwd) }}>
                <PanelRightOpen size={14} /> 在另一分栏打开
              </button>}
              {onOpenInWindow && <button type="button" onClick={() => { setMenu(false); onOpenInWindow(selectedId, cwd) }}>
                <ExternalLink size={14} /> 在新窗口打开
              </button>}
              {onAddChatToKnowledge && host.id !== 'demo' && <button type="button" onClick={() => {
                setMenu(false)
                onAddChatToKnowledge({ id: selectedId, hostId: host.id, title, directory: cwd })
              }}><BookOpen size={14} />添加到资料库…</button>}
              <button type="button" disabled={!thread || queueOnly} onClick={() => thread && openThreadDialog('rename', thread)}><Pencil size={14} />重命名</button>
              {!workspaceAssistant && <button type="button" disabled={!canControl} onClick={() => openGoal()}><Target size={14} /> Goal · {goal ? '管理目标' : '设置目标'}</button>}
              <button type="button" disabled={!canCompact} onClick={() => void compact()}><Minimize2 size={14} /> 压缩上下文 <small>/compact</small></button>
              {disk.cacheStats && <button type="button" onClick={openCacheManagement}><Database size={14} /> 缓存管理</button>}
              {!workspaceAssistant && <button type="button" className="session-danger" disabled={!thread || busy || queueOnly}
                onClick={() => thread && openThreadDialog('delete', thread)}><Trash2 size={14} />删除会话</button>}
            </div>}
          </div>
        </div>}
      </header>
      {workLinks}
      {selectedId && branches.some(row => row.from.id === selectedId || row.to.id === selectedId) && <details className="session-wakes session-branches">
        <summary><GitBranch size={13} />关联分支</summary>
        {branches.flatMap(({ from, to }) => from.id === selectedId ? [to] : to.id === selectedId ? [from] : []).map(row =>
          <button key={row.id} type="button" className="session-inline-link" onClick={() => onOpenRelatedThread?.(row.id, row.cwd)}>{row.title || '打开关联会话'}</button>)}
      </details>}
      {currentFind && <div className="session-find" role="search" aria-label="查找聊天记录">
        <Search size={15} />
        <input ref={findInput} aria-label="查找聊天记录" value={currentFind.query} placeholder={currentFind.prompts ? '查找用户提问' : '在会话中查找'}
          onChange={event => setFind({ ...currentFind, query: event.target.value, index: 0 })}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            if (event.key === 'Enter') { event.preventDefault(); setFind({ ...currentFind, index: matchIndex + (event.shiftKey ? -1 : 1) }) }
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setFind(undefined); transcript.current?.focus({ preventScroll: true }) }
          }} />
        <span role="status">{matchingMessages.length ? `${matchIndex + 1} / ${matchingMessages.length}` : currentFind.query.trim() ? '暂无匹配' : ''}</span>
        <button type="button" className="session-icon-button" aria-label="上一条匹配" disabled={!matchingMessages.length}
          onClick={() => setFind({ ...currentFind, index: matchIndex - 1 })}><ArrowUp size={14} /></button>
        <button type="button" className="session-icon-button" aria-label="下一条匹配" disabled={!matchingMessages.length}
          onClick={() => setFind({ ...currentFind, index: matchIndex + 1 })}><ArrowDown size={14} /></button>
        <button type="button" className="session-inline-link" aria-pressed={currentFind.prompts}
          onClick={() => setFind({ ...currentFind, prompts: !currentFind.prompts, index: 0 })}>只看提问</button>
        <button type="button" className="session-inline-link" aria-pressed={!!currentFind.bookmarks}
          onClick={() => setFind({ ...currentFind, bookmarks: !currentFind.bookmarks, index: 0 })}>只看书签</button>
        {(currentFind.prompts || currentFind.bookmarks) && !!matchingMessages.length && <select aria-label={currentFind.bookmarks ? '消息书签' : '用户提问目录'}
          value={matchIndex} onChange={event => setFind({ ...currentFind, index: Number(event.target.value) })}>
          {matchingMessages.map((message, index) => <option key={message.id} value={index}>{[
            message.startedAt && messageDateFormatter.format(message.startedAt), bookmarks[selectedId]?.[message.id] || message.text.replace(/\s+/g, ' ').slice(0, 70) || '图片消息',
          ].filter(Boolean).join(' · ')}</option>)}
        </select>}
        {cursor && <button type="button" className="session-inline-link" disabled={historyBusy} onClick={() => loadEarlier()}>查找更早记录</button>}
        <button type="button" className="session-icon-button" aria-label="关闭会话查找"
          onClick={() => { setFind(undefined); transcript.current?.focus({ preventScroll: true }) }}><X size={14} /></button>
      </div>}
      {evidenceText && <div className="session-evidence-feedback" role="status">{evidenceText}
        {evidenceFeedback?.threadId === selectedId && <button type="button" className="session-icon-button"
          aria-label="关闭定位提示" onClick={() => setEvidenceFeedback(undefined)}><X size={13} /></button>}
      </div>}
      {goal && <div className="session-goal"><Target size={15} /><strong>{goalLabels[goal.status] || goal.status}</strong><span title={goal.objective}>{goal.objective}</span>
        <button type="button" className="session-inline-link" disabled={!canControl || goalBusy} onClick={() => openGoal()}>编辑</button>
        {goal.status === 'active' && <button type="button" className="session-inline-link" disabled={!canControl || goalBusy} onClick={() => changeGoalFromButton('paused')}>暂停</button>}
        {['paused', 'blocked', 'usageLimited', 'budgetLimited'].includes(goal.status) && <button type="button" className="session-inline-link" disabled={!canControl || goalBusy} onClick={() => changeGoalFromButton('active')}>继续</button>}
        {goal.tokenBudget != null && <small className="session-goal-usage" title="已用 Token / Token 预算">{tokenFormatter.format(goal.tokensUsed ?? 0)} / {tokenFormatter.format(goal.tokenBudget)}</small>}
        {goal.status !== 'complete' && <button type="button" className="session-inline-link" disabled={!canControl || goalBusy} onClick={() => changeGoalFromButton('complete')}>完成</button>}
        <button type="button" className="session-icon-button" aria-label="清除目标" title="清除目标" disabled={!canControl || goalBusy} onClick={() => openDialog('clear-goal', '')}><X size={13} /></button>
      </div>}
      <div key={selectedId} className="session-transcript" ref={transcript} tabIndex={0} aria-label="聊天记录"
        data-follow-live-end={atBottom} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
        onContextMenu={event => {
          if (!selectedId || event.defaultPrevented || !(event.target instanceof HTMLElement) ||
              event.target.closest('a, button, img') || !document.getSelection()?.isCollapsed) return
          const row = event.target.closest<HTMLElement>('[data-session-message]')
          const message = row && allMessages.find(item => item.id === row.dataset.sessionMessage)
          if (!row || !message || message.streaming || !['user', 'assistant'].includes(message.role)) return
          event.preventDefault()
          setMessageMenu({ anchor: anchorMenu(row, event), message, threadId: selectedId })
        }}
        onPointerDownCapture={markTranscriptInput}
        onClickCapture={event => {
          if ((event.target as Element).closest('.session-turn-process:not([open]) > summary')) {
            followsLiveEnd.current = false
            setAtBottom(false)
          }
        }}
        onTouchMoveCapture={markTranscriptInput}
        onScroll={event => {
          const view = event.currentTarget
          if (view.hasAttribute('data-reading-resize') || pendingPosition.current || selection.current !== selectedId || !view.clientHeight) return
          if (view.scrollTop > 1) automaticCursor.current = null
          const end = view.scrollHeight - view.clientHeight
          const previous = lastTranscriptScroll.current
          const movedUp = view.scrollTop < previous.top - 1 &&
            (Math.abs(end - previous.end) <= 1 || performance.now() < transcriptInputUntil.current)
          lastTranscriptScroll.current = { top: view.scrollTop, end }
          const nearEnd = end - view.scrollTop <= LIVE_END_TOLERANCE
          // A resize can clamp scrollTop before the new height settles. Treat
          // upward displacement during that shift as reading only after input.
          const bottom = !evidencePinned.current && (nearEnd || (followsLiveEnd.current && !movedUp))
          followsLiveEnd.current = bottom
          setAtBottom(bottom)
          rememberTranscriptPosition(view, bottom)
          if (movedUp && view.scrollTop < 180 && performance.now() < transcriptInputUntil.current) loadEarlier(true)
        }}
        onWheel={event => {
          if (event.ctrlKey || event.metaKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
          markTranscriptInput()
          if (event.deltaY > 0) automaticCursor.current = null
          if (event.deltaY < 0 && event.currentTarget.scrollTop < 180) loadEarlier(true)
        }}
        onKeyDown={event => {
          if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.target === event.currentTarget &&
              (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
            event.preventDefault()
            jumpPrompt(event.currentTarget, event.key === 'ArrowUp' ? -1 : 1)
            return
          }
          if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) markTranscriptInput()
          if (event.target !== event.currentTarget || event.currentTarget.scrollTop > 1) return
          if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || event.key === ' ' && event.shiftKey) loadEarlier(true)
        }}>
        <div className="session-transcript-inner" ref={transcriptInner}>
          {cursor && <button type="button" className="session-earlier" disabled={historyBusy} onClick={() => loadEarlier()}> {historyBusy ? '正在读取…' : '加载更早对话'}</button>}
          {!allMessages.length && (historyBusy || !busy || historyError || connectionError) && (historyBusy
            ? <div className="session-empty" role="status"><LoaderCircle size={24} className="session-spin" /><p>正在读取会话记录</p></div>
            : <div className="session-empty"><div className="session-empty-icon"><Bot size={28} strokeWidth={1.65} /></div>
              <h2>{historyError?.missing ? '原会话记录不可用' : historyError || connectionError ? '暂时无法读取会话' : workspaceAssistant ? '有什么事要交办？' : selectedId ? '这段会话还没有消息' : '开始一段 Codex 会话'}</h2>
              <p>{historyError?.missing ? '当前 Codex 服务找不到这段会话。' : historyError || connectionError ? '草稿会保留，可重试读取。' : workspaceAssistant ? '可以直接修改任务、安排自动化、运行工作流或更新项目资料。' : selectedId ? '输入消息，继续在当前工作目录中处理任务。' : '从一个问题或任务开始。'}</p>
              {!selectedId && !cwd && <button type="button" className="session-quiet" onClick={() => openDialog('directory', directory)}><FolderOpen size={15} /> 选择工作目录</button>}
            </div>)}
          <ChatTranscriptRows rows={transcriptRows} actor={replyActor} names={nativeAgentNames} streamingIds={streamingIds}
            details={details} loadDetails={loadDetails}
            focusMessage={matchingMessageId || focusMessage} revealMessage={revealMessage} files={transcriptFiles} openRelated={openTranscriptAgent} />
          {sending && <TranscriptMessage message={sending.message} actor={replyActor} files={transcriptFiles}
            inProcess={false} streaming={false} focused={false}
            sending={running?.sendStage === 'workspace' ? '正在连接工作台，连接后自动发送…' : sending.queue ? '正在加入队列…' : '正在发送…'} />}
          {!sending && running && !processing && <div className="session-working" role="status">
            <LoaderCircle size={15} className="session-spin" aria-hidden="true" />
            {running.sendStage === 'workspace' ? '正在连接工作台，连接后自动发送…' : '正在发送…'}
          </div>}
          {requests.map(request => <RequestCard key={request.id} request={request} reply={async response => {
            await pocket.respondToRequest({ host: alias, id: request.id, response })
            const run = Object.values(runBook.current).find(item => item.requests.some(entry => entry.id === request.id))
            if (run) saveRun({ ...run, requests: run.requests.filter(item => item.id !== request.id) })
          }} />)}
          {suggestions.length > 0 && <div className="session-suggested-actions" aria-label="回复建议的后续操作">{suggestions.map((action) =>
            <button type="button" className="session-quiet" key={action} disabled={!canSubmit}
              title="点击发送，Shift 点击先编辑" onClick={(event) => {
                const text = '请继续处理这一步：' + action
                if (event.shiftKey || hasDraft) {
                  setDraft([draft, text].filter(Boolean).join('\n\n'))
                  composer.current?.focus()
                } else void submit(undefined, sendMode, text)
              }}>{action}</button>)}</div>}
          {processing && (!historyBusy || allMessages.length > 0) && !historyError && !connectionError && (requests.length > 0 || !transcriptRows.some(row => row.kind === 'process' && row.active)) &&
            <div className="session-working"><LoaderCircle size={15} className="session-spin" /> {requests.length ? 'Codex 等待你的输入' : 'Codex 正在处理'}</div>}
          {latestRunError && <button className="session-inline-link" type="button" onClick={() => { if (errorRow.current) { errorRow.current.open = true; errorRow.current.scrollIntoView({ block: 'nearest' }) } }}>查看执行错误</button>}
        </div>
      </div>
      {(!atBottom && allMessages.length > 0 || selectedQuote?.threadId === selectedId) && <div className="session-reading-actions">
        {thread?.canAcceptDirectInput !== false && selectedQuote?.threadId === selectedId && <button className="session-quiet" type="button"
          onPointerDown={event => event.preventDefault()} onClick={quoteSelection}>引用所选文字</button>}
        {onAddChatToKnowledge && host.id !== 'demo' && selectedQuote?.threadId === selectedId && selectedQuote.messageId &&
          <button className="session-quiet" type="button" onPointerDown={event => event.preventDefault()} onClick={() => {
            const message = allMessages.find(item => item.id === selectedQuote.messageId)
            if (message) saveExcerpt(message, selectedQuote.threadId, selectedQuote.text)
          }}><BookOpen size={14} />保存所选文字…</button>}
        {!atBottom && allMessages.length > 0 && <button type="button" className="session-to-bottom" title="回到最新消息"
          aria-label="回到最新消息" onClick={event => jumpToLatest(event.detail === 0)}><ArrowDown size={16} /></button>}
      </div>}
      {quickAttachment && <QuickFilePreview source={quickAttachment} onClose={() => setQuickAttachment(undefined)} />}
      {messageMenu?.threadId === selectedId && messageMenu && <ActionMenu className="work-action-menu" label="消息操作" anchor={messageMenu.anchor} close={() => setMessageMenu(undefined)}>
        <button type="button" role="menuitem" onClick={() => {
          const { message, threadId } = messageMenu
          const href = chatHref({ hostId: host.id, id: threadId, directory: cwd || '', messageId: message.id, turnId: message.turnId || undefined })
          setMessageMenu(undefined)
          void pocket.copyText('[聊天消息](' + href + ')').catch(error => setChatError(errorText(error)))
        }}><Link2 size={15} />复制消息链接</button>
        {onAddChatToKnowledge && host.id !== 'demo' && messageMenu.message.role !== 'activity' && messageMenu.message.text.trim() &&
          <button type="button" role="menuitem" onClick={() => {
            saveExcerpt(messageMenu.message, messageMenu.threadId)
            setMessageMenu(undefined)
          }}><BookOpen size={15} />保存这条消息…</button>}
        {messageMenu.message.role === 'user' && messageMenu.message.text && <button type="button" role="menuitem" onClick={() => {
          const { text, images } = messageMenu.message
          setMessageMenu(undefined)
          setDrafts(previous => ({ ...previous, [draftKey]: [previous[draftKey], text].filter(Boolean).join('\n\n') }))
          addAttachments((images || []).filter(image => image.kind === 'local' || /^data:image\//i.test(image.source))
            .map((image, index) => ({ source: image.source, name: image.kind === 'local' ? shortPath(image.source) : '历史图片 ' + (index + 1) })))
          composer.current?.focus({ preventScroll: true })
        }}><Copy size={15} />复制到当前草稿</button>}
        <button type="button" role="menuitem" onClick={() => {
          const { threadId, message } = messageMenu
          setBookmarkDraft({ threadId, id: message.id, text: bookmarks[threadId]?.[message.id] ?? '' })
          setMessageMenu(undefined)
        }}>{Object.hasOwn(bookmarks[selectedId] || {}, messageMenu.message.id) ? '编辑书签备注…' : '添加消息书签…'}</button>
        {Object.hasOwn(bookmarks[selectedId] || {}, messageMenu.message.id) && <button type="button" role="menuitem" onClick={() => {
          const { threadId, message } = messageMenu
          const index = loadLocalWork<Record<string, Record<string, string>>>(bookmarksKey, {})
          if (index[threadId]) delete index[threadId][message.id]
          saveLocalWork(bookmarksKey, index)
          setBookmarks(index)
          setMessageMenu(undefined)
        }}>移除消息书签</button>}
        {messageMenu.message.turnId && messageMenu.message.turnId !== currentTurnId && canControl && host.id !== 'demo' && onOpenRelatedThread && <button type="button" role="menuitem" disabled={forking} onClick={async () => {
          const { message, threadId } = messageMenu
          if (!message.turnId || forking) return
          setMessageMenu(undefined)
          setForking(true)
          try {
            const fork = await pocket.forkThreadAtTurn({ host: alias, id: threadId, turnId: message.turnId,
              workContext: workContext && { workspaceId: workContext.workspaceId, hostId: host.id } })
            const next = [{ from: { id: threadId, cwd, title }, to: { id: fork.id, cwd: fork.cwd || cwd, title: fork.title } }, ...branches].slice(0, 200)
            saveLocalWork(branchKey, next)
            setBranches(next)
            onOpenRelatedThread(fork.id, fork.cwd)
          } catch (error) { setChatError(errorText(error)) }
          finally { setForking(false) }
        }}><GitBranch size={15} />从这一轮创建分支</button>}
      </ActionMenu>}
      {bookmarkDraft?.threadId === selectedId && bookmarkDraft && <Dialog title="消息书签" onClose={() => setBookmarkDraft(undefined)}>
        <form className="form-stack" onSubmit={event => {
          event.preventDefault()
          const { threadId, id, text } = bookmarkDraft
          const index = loadLocalWork<Record<string, Record<string, string>>>(bookmarksKey, {})
          index[threadId] = { ...index[threadId], [id]: text.trim() }
          saveLocalWork(bookmarksKey, index)
          setBookmarks(index)
          setBookmarkDraft(undefined)
        }}>
          <label>个人备注<input value={bookmarkDraft.text} placeholder="可留空" maxLength={140} autoFocus
            onChange={event => setBookmarkDraft({ ...bookmarkDraft, text: event.target.value })} /></label>
          <div className="form-actions"><button type="submit" className="button primary">保存书签</button></div>
        </form>
      </Dialog>}
      <div className="session-composer-area">
        {sessionWakes}
        {!selectedId && workContext?.continueWorkId && <div className="session-connection-state" role="status">
          <ClipboardPlus size={14} /><span title={followUp?.text}>将带入任务记录和执行结论 · {followUp?.label || '关联任务'}</span>
        </div>}
        {(hasCachedHistory || connectionError || historyError || queueOnly) && <div className="session-connection-state" role="status">
          {hasCachedHistory && <span>正在查看本地缓存{cacheDate ? ' · ' + messageFullFormatter.format(cacheDate) : ''}</span>}
          {connectionError && <span title={connectionError}>SSH 会话断开，正在重连。草稿保留在本机。 <button className="session-inline-link" type="button" onClick={() => { void refreshHistory(selectedId); void refreshQueue(selectedId) }}>立即重连</button></span>}
          {historyError && <span title={historyError.message}>{historyError.missing ? '原会话记录不可用' : '读取会话记录失败'}，草稿会保留 <button className="session-inline-link" type="button" onClick={() => void refreshHistory(selectedId)}>重试</button></span>}
          {queueOnly && <span>当前连接仅支持排队发送文字</span>}
        </div>}
        {recoverable && <div className="session-error session-notice" role="status">
          <span>尚未收到回复的消息可以恢复，当前草稿会保留。</span>
          <button className="session-inline-link" type="button" onClick={() => restoreStopped(recoverable)}>合并到草稿</button>
        </div>}
        {latestRunError && <details className="session-run-error" ref={errorRow}>
          <summary><CircleAlert size={14} /> 本轮执行失败</summary><pre>{latestRunError}</pre>
        </details>}
        {chatError && <div className="session-error" role="alert"><CircleAlert size={15} /><span>{chatError}</span><button className="session-icon-button" type="button" aria-label="关闭错误"
          onClick={() => { setChatError(''); const latest = openRuns.at(-1); if (latest?.error) saveRun({ ...latest, error: undefined }) }}><X size={14} /></button></div>}
        {notice && <div className="session-error session-notice" role="status"><Info size={15} /><span>{notice}</span><button className="session-icon-button" type="button" aria-label="关闭提示" onClick={() => setNotice('')}><X size={14} /></button></div>}
        {download && savingFile && !preview && !previewSource && !previewError && <DownloadProgress transfer={download} cancel={cancelDownload} />}
        {queue.length > 0 && <section key={selectedId} className="session-queue" aria-label="待处理消息">
          <div className="session-queue-header"><ListPlus size={14} /> 待处理消息 <strong>{queue.length}</strong>
            {uncertainCount > 0 && <small className="session-queue-uncertain">{uncertainCount} 条待核对</small>}
            {canControl && <div className="session-queue-tools">
              <button type="button" className="session-inline-link" disabled={!!queuePending || !queue.some((item) => !item.uncertain || item.editable)}
                onClick={() => openDialog('clear-queue', '')}>清空队列</button>
              {busy && host.id !== 'demo' && nativeQueue[0] && <button type="button" className="session-inline-link"
                disabled={!currentTurnId || !!queuePending || !!connectionError}
                onClick={() => {
                  if (!selectedId || !currentTurnId) return
                  setDialogError('')
                  setInterruptTarget({ threadId: selectedId, turnId: currentTurnId, item: nativeQueue[0] })
                }}>停止本轮并执行队首</button>}
            </div>}
          </div>
          <ul className="session-queue-list">{queue.map((item, index) => <li key={item.id} className="session-queue-row"
            data-drop-target={queueDrag?.target === item.id && queueDrag.source !== item.id || undefined}
            onDragOver={(event) => {
              if (!canReorderQueue || item.uncertain || queueDrag?.threadId !== selectedId) return
              event.preventDefault()
              if (queueDrag.target !== item.id) setQueueDrag({ ...queueDrag, target: item.id })
            }}
            onDrop={(event) => {
              if (!canReorderQueue || item.uncertain || queueDrag?.threadId !== selectedId) return
              event.preventDefault()
              setQueueDrag(undefined)
              void moveQueued(queueDrag.source, item.id)
            }}>
            {canControl && !item.uncertain && nativeQueue.length > 1 && <button type="button" className="session-icon-button session-queue-handle"
              aria-label={`调整第 ${index + 1} 条消息的位置`} title="拖动排序，或按上、下方向键移动"
              aria-keyshortcuts="ArrowUp ArrowDown" draggable={canReorderQueue} aria-disabled={!canReorderQueue}
              onKeyDown={(event) => {
                const target = event.key === 'ArrowUp' ? nativeQueue[index - 1] : event.key === 'ArrowDown' ? nativeQueue[index + 1] : undefined
                if (!target) return
                event.preventDefault()
                void moveQueued(item.id, target.id)
              }}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('application/x-codex-pocket-queue', item.id)
                setQueueDrag({ threadId: selectedId, source: item.id })
              }}
              onDragEnd={() => setQueueDrag(undefined)}><GripVertical size={14} /></button>}
            {item.text ? <button type="button" className="session-inline-link session-queue-preview"
              aria-label={`预览第 ${index + 1} 条待处理消息`} title={item.text} onClick={() => setQueuePreview({ threadId: selectedId, item })}>{item.text}</button>
              : <span>{item.attachmentCount} 个附件</span>}
            {item.text && item.attachmentCount > 0 && <small className="session-queue-attachments">{item.attachmentCount} 个附件</small>}
            <div className="session-queue-actions">
              {item.text && <CopyButton value={item.text} title="复制待处理消息" />}
              {item.uncertain && !item.editable ? <small role="status">发送待核对</small> : !item.uncertain && canControl && <button type="button" className="session-inline-link"
                disabled={!!queuePending || !!connectionError || updatingSettings || compactBusy || busy && !currentTurnId} onClick={() => void updateQueued(item, true)}>
                {busy ? '引导本轮' : '立即开始'}
              </button>}
              {(item.editable || !item.uncertain && canControl) && <button type="button" className="session-inline-link"
                disabled={!!queuePending} onClick={() => requestQueueEdit(item)}>{item.editable ? '恢复草稿' : '编辑'}</button>}
              {(canControl || item.uncertain) && <button className="session-icon-button" type="button" disabled={!!queuePending}
                aria-label={item.uncertain ? '移除待核对记录' : '移除排队消息'} onClick={() => void updateQueued(item)}><X size={13} /></button>}
            </div>
          </li>)}</ul>
        </section>}
        {dictation && <div className="session-dictation">
          <div className="session-dictation-text">
            <Mic size={16} />
            <div>
              <strong>{dictation.state === 'starting' ? '正在启动听写' : dictation.state === 'listening' ? '正在听写' : '确认听写文字'}</strong>
              {dictation.text && <p>{dictation.text}</p>}
            </div>
            {dictation.state === 'listening' && <div className="session-voice-meter" role="meter" aria-label="麦克风音量" aria-valuemin={0} aria-valuemax={1} aria-valuenow={dictation.level}>
              <i style={{ width: `${Math.min(dictation.level, 1) * 100}%` }} />
            </div>}
          </div>
          <div className="session-dictation-actions">
            <button type="button" className="session-quiet" onClick={() => endVoice(false)}>取消</button>
            {dictation.state === 'listening' && <button type="button" className="session-quiet" onClick={() => void voice.stopDictation?.().catch(error => setNotice(errorText(error)))}>停止</button>}
            {dictation.state === 'review' && <button type="button" className="session-primary" disabled={!dictation.text.trim()} onClick={() => endVoice(true)}>加入草稿</button>}
          </div>
        </div>}
        <form className="session-composer" data-image-drop={imageDrag || undefined} aria-busy={!!sending} onSubmit={event => void submit(event)}
          onDragOver={event => {
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            event.stopPropagation()
            event.dataTransfer.dropEffect = canControl && !sending ? 'copy' : 'none'
            setImageDrag(canControl && !sending)
          }}
          onDragLeave={event => {
            if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setImageDrag(false)
          }}
          onDrop={event => {
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            event.stopPropagation()
            setImageDrag(false)
            if (!canControl || sending) return
            const files = Array.from(event.dataTransfer.files).filter(file => file.type.startsWith('image/'))
            if (!files.length) { setChatError('请拖入图片文件。'); return }
            composer.current?.focus({ preventScroll: true })
            void importImages(files)
          }}>
          {!selectedId && !!agent?.starters?.length && <div className="session-agent-starters" aria-label="会话开场白">
            {agent.starters.map((starter) => <button className="session-quiet" type="button" key={starter.label}
              title={starter.prompt} onClick={() => { setDraft([draft, starter.prompt].filter(Boolean).join('\n\n')); composer.current?.focus() }}>{starter.label}</button>)}
          </div>}
          {!sending && (chosenReferences.length > 0 || skills.length > 0) && <details className="session-reference-review">
            <summary>本轮引用预览</summary>
            {chosenReferences.map(reference => <section key={reference.id}>
              <strong>{reference.label}</strong><button type="button" className="session-inline-link" onClick={() =>
                setReferenceIds(previous => ({ ...previous, [draftKey]: (previous[draftKey] || []).filter(id => id !== reference.id) }))}>移除</button>
              <pre>{reference.text}</pre>
            </section>)}
            {skills.map(skill => <p key={skill.path}>Skill · {skill.name} <code>{skill.path}</code></p>)}
          </details>}
          {!sending && !!chosenReferences.length && <div className="session-attachments">{chosenReferences.map((reference) => <span key={reference.id} title={reference.text}>
            <FileText size={13} />{reference.label}<button className="session-icon-button" type="button" aria-label={'移除 ' + reference.label}
              onClick={() => setReferenceIds((previous) => ({ ...previous, [draftKey]: (previous[draftKey] || []).filter((id) => id !== reference.id) }))}><X size={13} /></button>
          </span>)}</div>}
          {!sending && !!skills.length && <div className="session-attachments">{skills.map((skill) => <span key={skill.path} title={skill.path}>
            <FileText size={13} /> ${skill.name}<button className="session-icon-button" type="button" aria-label={'移除 Skill ' + skill.name}
              onClick={() => setDraftSkills((old) => ({ ...old, [draftKey]: (old[draftKey] || []).filter((item) => item.path !== skill.path) }))}><X size={13} /></button></span>)}</div>}
          {(!!taskTargets.length || workTargetId || !sending && (!!attached.length || !!importingImages[draftKey])) && <div className="session-composer-header">
            {(!!taskTargets.length || workTargetId) && <div className="session-work-target">
              <label title={targetTask?.title || '选择这条消息是否继续看板任务'}>
                <ClipboardPlus size={14} aria-hidden="true" />
                <select aria-label="消息关联任务" value={workTargetId || ''} onChange={event => {
                  setWorkTarget({ key: workTargetKey, id: event.target.value || undefined })
                  setChatError('')
                }}>
                  <option value="">普通聊天</option>
                  {workTargetId && !targetTask && <option value={workTargetId} disabled>任务会话已变化</option>}
                  {taskTargets.map(task => <option key={task.id} value={task.id} disabled={queueOnly}>
                    继续 {task.label}{taskTargets.length > 1 ? ' · ' + task.title : ''}
                  </option>)}
                </select>
              </label>
            </div>}
            {!sending && (!!attached.length || !!importingImages[draftKey]) && <div className="session-image-attachments" role="group" aria-label="待发送图片">
              {attached.map((item, index) => {
                const source: ArtifactSource = { path: item.source, cwd, cacheHost: 'local', kind: 'image' }
                return <div className="session-attachment-thumbnail" key={index}>
                  <InlineArtifactImage reference={item.thumbnail || item.source} source={source} label={item.name} title={item.name}
                    openFile={() => setQuickAttachment(source)} />
                  <button className="session-attachment-remove" type="button" aria-label={`移除 ${item.name}`}
                    onClick={() => setAttachments(old => ({ ...old, [draftKey]: (old[draftKey] || []).filter(image => image.source !== item.source) }))}><X size={13} /></button>
                </div>
              })}
              {!!importingImages[draftKey] && <small role="status">正在准备图片…</small>}
            </div>}
            {workTargetError && <small className="session-work-target-error" role="status">{workTargetError}可切换为普通聊天。</small>}
          </div>}
          <textarea aria-label="消息" aria-keyshortcuts="ArrowUp ArrowDown" ref={composer} rows={3} data-expanded={expandedComposer} placeholder={thread?.canAcceptDirectInput === false ? '此子代理会话可查看历史' : queueOnly ? '输入文字，加入远端 Codex 队列…' : busy ? '输入下一条消息…' : targetTask ? '给 ' + targetTask.label + ' 补充执行要求…' : followUp ? '继续追问这项任务…' : '给 ' + replyActor.name + ' 发消息…'}
            readOnly={!!sending || thread?.canAcceptDirectInput === false} value={sending ? '' : draft}
            onPaste={event => {
              if (!canControl || sending) return
              const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'))
              if (!files.length) return
              if (!event.clipboardData.getData('text/plain')) event.preventDefault()
              void importImages(files)
            }}
            onChange={event => setDraft(event.target.value)} onKeyDown={event => {
              if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                if (!event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey &&
                    recallPrompt(event.currentTarget, event.key === 'ArrowUp' ? 1 : -1)) event.preventDefault()
                return
              }
              if (event.key !== 'Enter' || event.shiftKey) return
              const allowed = event.altKey
                ? canSteer && !event.metaKey && !event.ctrlKey
                : canSubmit && hasDraft || !importingImages[draftKey] && supportsLocalCommand(draft)
              if (!allowed) return
              event.preventDefault()
              void submit(undefined, event.altKey ? 'steer' : sendMode)
            }} />
          {!sending && <KnowledgeMention key={draftKey} value={draft} change={setDraft} workspaceId={workContext?.workspaceId} hostId={host.id} directory={thread?.cwd || directory} />}
          <div className="session-composer-controls">
            <button type="button" className="session-icon-button session-tools-trigger" title="附件与更多操作"
              aria-label="附件与更多操作" popoverTarget={composerToolsId}><Plus size={18} /></button>
            <div key={selectedId} id={composerToolsId} popover="auto" className="session-menu session-composer-tools"
              aria-label="附件与更多操作" onClick={event => {
                if ((event.target as HTMLElement).closest('button')) event.currentTarget.hidePopover()
              }}>
              <button type="button" disabled={queueOnly} onClick={() => void chooseAttachments()}><ImagePlus size={15} />添加本机图片</button>
              {alias && <button type="button" disabled={queueOnly} onClick={() => openDialog('image', '')}><FolderOpen size={15} />输入远程图片路径</button>}
              <button type="button" disabled={!canControl} onClick={() => setSkillQuery('')}><Layers3 size={15} />Codex Skills</button>
              {references.length > 0 && <button type="button" disabled={thread?.canAcceptDirectInput === false}
                onClick={() => { setReferenceQuery(''); setShowReferences(true) }}><FileText size={15} />附上项目或任务资料</button>}
              {(onCreateWork || onSaveAgent || onCreateWorkflow) && <hr />}
              {onCreateWork && <button type="button" disabled={workComposerBusy} onClick={openWorkComposer}><ClipboardPlus size={15} />创建任务</button>}
              {onSaveAgent && <button type="button" title="从这次聊天保存为常驻 Agent" disabled={!selectedId && !draft.trim()}
                onClick={() => saveConversationAsAgent()}><Bot size={15} />存为常驻 Agent</button>}
              {onCreateWorkflow && <button type="button" disabled={workComposerBusy || !draft.trim()} onClick={() => {
                const command = /^\/workflow\s+([\s\S]+)$/i.exec(draft.trim())
                void createWorkflow(command?.[1] || draft.trim(), !!command)
              }}><GitBranch size={15} />从草稿创建工作流</button>}
            </div>
            {(expandedComposer || draft.includes('\n')) && <button type="button" className="session-icon-button"
              aria-label={expandedComposer ? '收起输入区' : '展开输入区'} aria-pressed={expandedComposer}
              title={expandedComposer ? '收起输入区' : '展开输入区'}
              onClick={() => { setExpandedComposer(!expandedComposer); composer.current?.focus({ preventScroll: true }) }}>
              {expandedComposer ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </button>}
            <button type="button" className={`session-icon-button ${dictation ? 'session-recording' : ''}`} title="听写" aria-label="听写" disabled={!!dictation} onClick={() => void startVoice()}><Mic size={16} /></button>
            {!workspaceAssistant && <button type="button" className={`session-goal-button ${goal?.status === 'active' ? 'active' : ''}`}
              title="Goal · 会话目标" aria-label="Goal · 会话目标" disabled={!canControl || goalBusy || launching} onClick={() => openGoal()}><Target size={15} /><span>Goal</span></button>}
            <span className="session-composer-divider" />
            <label className="session-select" title="模型"><Cpu size={14} /><select aria-label="模型" value={modelValue} disabled={!models.length || !canTune}
              onChange={event => chooseModel(event.target.value)}>
              <option value="" disabled={!!selectedId}>{selectedId ? '模型未知' : '跟随 Codex 模型'}</option>
              {modelValue && !catalogModel && <option value={modelValue}>{modelValue}</option>}
              {models.map(item => <option key={item.id} value={item.model || item.id}>{item.displayName || item.model || item.id}</option>)}
            </select><ChevronDown size={12} /></label>
            {(!!selectedId || !!reasoningEfforts.length) && <label className="session-select" title="推理强度"><select aria-label="推理强度" value={effort}
              disabled={!canTune || !reasoningEfforts.length}
              onChange={event => selectedId ? void updateSettings({ effort: event.target.value }) : setDraftEffort(event.target.value)}>
              <option value="" disabled={!!selectedId}>{selectedId ? '强度未知' : '默认强度'}</option>
              {effort && !reasoningEfforts.some(item => item.reasoningEffort === effort) && <option value={effort}>{effortLabels[effort] || effort}</option>}
              {reasoningEfforts.map(item => <option value={item.reasoningEffort} key={item.reasoningEffort}>{effortLabels[item.reasoningEffort] || item.reasoningEffort}</option>)}
            </select><ChevronDown size={12} /></label>}
            {(!!selectedId || !!serviceTiers.length) && <label className="session-select" title="速度档位"><Zap size={13} />
              <select aria-label="速度档位" value={tier} disabled={!canTune || !serviceTiers.length}
                onChange={event => selectedId ? void updateSettings({ tier: event.target.value }) : setDraftTier(event.target.value)}>
                <option value="" disabled={!!selectedId}>默认</option>
                {tier && !serviceTiers.some(item => item.id === tier) && <option value={tier}>{tierLabel(tier)}</option>}
                {serviceTiers.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
            </select><ChevronDown size={12} /></label>}
            <div className="session-composer-spacer" />
            <div className="session-send-actions">
              <ContextMeter usage={contextUsage} />
              <button type="button" className="session-compact-button" title={canCompact ? '压缩上下文 /compact' : '空闲时可压缩上下文'}
                aria-label="压缩上下文" disabled={!canCompact} onClick={() => void compact()}>
                {compactBusy ? <LoaderCircle size={15} className="session-spin" /> : <Minimize2 size={15} />}<span>压缩</span>
              </button>
              <button type="button" className="session-send-mode" aria-label={'发送模式：' + modeLabel}
                title={modeHint} data-mode={sendMode} disabled={!canControl || separateTurn} onClick={() => {
                  toggleSendMode()
                  composer.current?.focus({ preventScroll: true })
                }}>
                {sendMode === 'steer' ? <CornerDownRight size={14} /> : <ListOrdered size={14} />}
                {modeLabel}
              </button>
              {busy && !queueOnly && <button className="session-send session-stop" type="button" title="停止本轮" aria-label="停止本轮"
                disabled={!running && !externalActive} onClick={stop}><Square size={14} fill="currentColor" /></button>}
              <button className="session-send" type="submit" title={sending ? '正在发送' : offersQueue ? modeLabel + ' · Enter' : '发送 · Enter'}
                aria-label={sending ? '正在发送' : '发送'} aria-keyshortcuts={canSteer ? 'Enter Alt+Enter' : 'Enter'}
                disabled={!canSubmit || !hasDraft}>{sending ? <LoaderCircle size={17} className="session-spin" /> : <ArrowUp size={18} />}</button>
            </div>
          </div>
        </form>
        {showReferences && <Dialog title="引用项目或任务" onClose={() => setShowReferences(false)}>
          <div className="form-stack session-reference-picker">
            <input autoFocus aria-label="筛选可引用的项目或任务" placeholder="筛选项目或任务" value={referenceQuery} onChange={(event) => setReferenceQuery(event.target.value)} />
            {references.filter(({ label }) => label.toLowerCase().includes(referenceQuery.trim().toLowerCase())).slice(0, 30).map((reference) => {
              const chosen = referenceIds[draftKey]?.includes(reference.id)
              return <details key={reference.id}>
                <summary>{reference.label}</summary><pre>{reference.text}</pre>
                <button className="button secondary compact" type="button" disabled={chosen} onClick={() =>
                  setReferenceIds((previous) => ({ ...previous, [draftKey]: [...(previous[draftKey] || []), reference.id] }))}>{chosen ? '已引用' : '附上这段内容'}</button>
              </details>
            })}
            <button className="button primary compact" type="button" onClick={() => setShowReferences(false)}>完成</button>
          </div>
        </Dialog>}
        {skillQuery !== undefined && <CodexSkillPicker key={draftKey + ':' + cwd} host={alias} cwd={cwd} query={skillQuery} selected={skills}
          onClose={() => setSkillQuery(undefined)} onChoose={skill => {
            setDraftSkills(old => ({ ...old, [draftKey]: [...(old[draftKey] || []), skill] }))
            setSkillQuery(undefined)
            requestAnimationFrame(() => composer.current?.focus({ preventScroll: true }))
          }} />}
        <div className="session-composer-footer"><span><Terminal size={12} /> {host.id === 'demo' ? '离线演示' : alias ? 'SSH · Codex CLI' : '本机 · Codex CLI'}</span><span><Command size={11} /> Enter {offersQueue ? modeLabel : '发送'}，Shift + Enter 换行{busy && canControl && sendMode === 'queue' && '，Alt + Enter 立即发送'}</span></div>
      </div>
    </main>
    {queuePreview?.threadId === selectedId && <Dialog title="待处理消息" onClose={() => setQueuePreview(undefined)}>
      <div className="form-stack">
        <pre className="session-queue-preview-text" tabIndex={0}>{queuePreview.item.text}</pre>
        {queuePreview.item.attachmentCount > 0 && <small>{queuePreview.item.attachmentCount} 个附件</small>}
        <div className="dialog-actions"><CopyButton value={queuePreview.item.text} title="复制待处理消息" />
          <button type="button" className="button secondary" onClick={() => setQueuePreview(undefined)}>关闭预览</button></div>
      </div>
    </Dialog>}
    {queueMerge?.threadId === selectedId && <Dialog title="把待处理消息加入现有草稿" onClose={() => setQueueMerge(undefined)}>
      <div className="form-stack"><p>输入区已有草稿。取回消息会把它追加到现有草稿，两段内容将一起保留。</p>
        <div className="dialog-actions">
          <button type="button" className="button secondary" onClick={() => setQueueMerge(undefined)}>取消</button>
          <button type="button" className="button primary" disabled={!!queuePending} onClick={() => {
            setQueueMerge(undefined)
            void editQueueItem(queueMerge.item)
          }}>取回并合并</button>
        </div>
      </div>
    </Dialog>}
    {interruptTarget && <Dialog title="停止本轮并执行队首" onClose={() => { if (!queuePending) setInterruptTarget(undefined) }}>
      <div className="form-stack">
        <p>Codex 会停止当前轮次，并尝试开始处理这条已排队的消息。</p>
        <blockquote>{interruptTarget.item.text || `含 ${interruptTarget.item.attachmentCount} 个附件的消息`}</blockquote>
        {dialogError && <p role="alert">{dialogError}</p>}
        <div className="form-actions">
          <button type="button" className="button secondary" disabled={!!queuePending} onClick={() => setInterruptTarget(undefined)}>取消</button>
          <button type="button" className="button primary" disabled={!!queuePending || selectedId !== interruptTarget.threadId}
            onClick={() => void interruptForQueueHead()}>{queuePending ? '正在确认执行状态…' : '确认停止并执行'}</button>
        </div>
      </div>
    </Dialog>}
    {dialog && <div className="session-dialog-overlay" onMouseDown={event => { if (event.target === event.currentTarget && !dialogBusy) setDialog(null) }}>
      <form className="session-dialog" role="dialog" aria-modal="true" aria-label={dialogTitle}
        onSubmit={event => void submitDialog(event)} onKeyDown={event => { if (event.key === 'Escape' && !dialogBusy) setDialog(null) }}>
        <header><h2>{dialogTitle}</h2>
          <button type="button" className="session-icon-button" aria-label="关闭" onClick={() => setDialog(null)} disabled={dialogBusy}><X size={18} /></button></header>
        {dialog === 'cache' ? <div className="session-cache-view">
          {dialogBusy && !cacheUsage.all && <p className="session-working"><LoaderCircle size={15} className="session-spin" /> 正在统计缓存</p>}
          {cacheUsage.current && <section>
            <h3>当前会话</h3><CacheNumbers usage={cacheUsage.current} />
            <button type="button" className="session-quiet" disabled={dialogBusy || !Object.values(cacheUsage.current).some(item => item.count)}
              onClick={() => void clearCache({ host: host.id, id: selectedId })}>清除当前会话缓存</button>
          </section>}
          {cacheUsage.all && <section>
            <h3>所有会话</h3><CacheNumbers usage={cacheUsage.all} />
            <button type="button" className="session-quiet" disabled={dialogBusy || !Object.values(cacheUsage.all).some(item => item.count)}
              onClick={() => void clearCache({})}>{clearAll ? '确认清除全部缓存' : '清除全部缓存'}</button>
          </section>}
        </div>
          : dialog === 'delete' ? <p>永久删除「{threadTarget?.thread.title}」及其 Codex 子会话和聊天记录。删除后无法恢复。</p>
          : dialog === 'clear-queue' ? <p>移除这段会话中所有待发送消息。当前轮次继续运行，发送结果待核对的记录会保留。</p>
          : dialog === 'clear-goal' ? <p>清除此会话的目标并停止后续目标推进。</p> : dialog === 'goal'
          ? <>
              {goal && <p>{[goalLabels[goal.status] || goal.status, goal.tokensUsed == null ? '' : `${goal.tokensUsed.toLocaleString('zh-CN')} Token`,
                goal.timeUsedSeconds == null ? '' : `${Math.floor(goal.timeUsedSeconds)} 秒`].filter(Boolean).join(' · ')}</p>}
              {!selectedId && <div className="session-dialog-field session-goal-directory">
                <input aria-label="工作目录" placeholder="/path/to/project" value={goalDirectory} onChange={event => setGoalDirectory(event.target.value)} />
                {!alias && <button type="button" className="session-quiet" onClick={() => void pocket.chooseDirectory().then(result => { if (result) setGoalDirectory(result) }, error => setDialogError(errorText(error)))}>
                  <FolderOpen size={15} /> 浏览
                </button>}
              </div>}
              <textarea autoFocus rows={4} aria-label="目标内容" placeholder="输入 Codex 要持续推进的目标" value={dialogInput} onChange={event => setDialogInput(event.target.value)} />
              <label className="session-goal-budget">
                Token 预算
                <input inputMode="numeric" placeholder="不限" value={goalBudget} onChange={event => setGoalBudget(event.target.value)} />
              </label>
              {goal?.status === 'budgetLimited' && <p>提高或移除预算后，可继续推进目标。</p>}
              {goal && <div className="session-goal-actions">
                {goal.status === 'active' && <button type="button" className="session-quiet" disabled={goalBusy || dialogBusy}
                  onClick={() => runGoalDialogAction('paused')}>暂停</button>}
                {['paused', 'blocked', 'usageLimited', 'budgetLimited'].includes(goal.status) && <button type="button" className="session-quiet"
                  disabled={goalBusy || dialogBusy} onClick={() => runGoalDialogAction('active')}>继续</button>}
                <button type="button" className="session-quiet" disabled={goalBusy || dialogBusy}
                  onClick={() => openDialog('clear-goal', '')}>清除目标</button>
              </div>}
            </>
          : <div className="session-dialog-field"><input autoFocus value={dialogInput} maxLength={dialog === 'rename' ? 200 : undefined}
            placeholder={dialog === 'directory' ? '/path/to/project' : dialog === 'image' ? '/path/to/image.png' : '输入会话名称'} onChange={event => setDialogInput(event.target.value)} />
            {dialog === 'directory' && !alias && <button type="button" className="session-quiet" onClick={() => void pocket.chooseDirectory().then(result => { if (result) setDialogInput(result) }, error => setDialogError(errorText(error)))}><FolderOpen size={15} /> 浏览</button>}</div>}
        {dialogError && <p className="session-error-text" role="alert">{dialogError}</p>}
        <footer><button type="button" className="session-quiet" autoFocus={dialog === 'delete'}
          disabled={dialogBusy} onClick={() => setDialog(null)}>{dialog === 'cache' ? '完成' : '取消'}</button>
          {dialog !== 'cache' && <button type="submit" className={'session-primary' + (dialog === 'delete' ? ' session-danger' : '')}
            disabled={dialogBusy || (['goal', 'clear-goal'].includes(dialog) && goalBusy) || (!['delete', 'clear-goal', 'clear-queue'].includes(dialog) && !dialogInput.trim())}>
            {dialog === 'delete' ? '永久删除' : dialog === 'clear-queue' ? '清空队列' : dialog === 'clear-goal' ? '清除' : dialog === 'goal' && !goal ? '创建并启用目标' : '保存'}
          </button>}</footer>
      </form>
    </div>}
    {(preview || previewSource || previewError) && <div className="session-dialog-overlay" onMouseDown={event => { if (event.target === event.currentTarget) closePreview() }}>
      <div className="session-dialog session-file-dialog" role="dialog" aria-modal="true" aria-label="文件预览" onKeyDown={event => { if (event.key === 'Escape') closePreview() }}>
        <header><h2><FileText size={17} /> {preview && preview !== 'loading' ? preview.name : '文件预览'}</h2>
          <button autoFocus type="button" className="session-icon-button" aria-label="关闭文件预览" onClick={closePreview}><X size={18} /></button></header>
        {preview === 'loading' && <p className="session-working"><LoaderCircle size={15} className="session-spin" /> 正在加载文件</p>}
        {previewError && <p className="session-error-text" role="alert">{previewError}</p>}
        {preview && preview !== 'loading' &&
          <div className="session-file-body">
            {preview.dataUrl && preview.mime.startsWith('image/') ? <img src={preview.dataUrl} alt={preview.name} /> :
              preview.dataUrl && preview.mime === 'application/pdf' ? <iframe src={preview.dataUrl} title={preview.name} /> :
                preview.text != null ? /\.(md|markdown)$/i.test(preview.name) ? <div className="session-message-body">
                  <Markdown text={preview.text} openFile={path => void inspectFile(path, artifactDirectory(preview.path, alias) || cwd)}
                    imageSource={path => sourceFor(path, artifactDirectory(preview.path, alias) || cwd)}
                    onFileContextMenu={(path, event) => {
                      const source = sourceFor(path, artifactDirectory(preview.path, alias) || cwd)
                      if (source) fileActions.showSourceMenu(source, event)
                    }} />
                </div> : <pre>{preview.text}</pre> : <p>{alias ? '此文件无法在应用内预览。' : '在 Finder 中显示文件。'}</p>}
          </div>}
        {download && <DownloadProgress transfer={download} cancel={cancelDownload} />}
        {previewSource && preview !== 'loading' && <footer>
          {!previewSource.host && <button type="button" className="session-quiet" onClick={() => void pocket.showFile(previewSource).catch(error => setPreviewError(errorText(error)))}>在 Finder 中显示</button>}
          <button type="button" className="session-primary" disabled={savingFile} onClick={() => void savePreview()}>
            {savingFile ? <LoaderCircle size={14} className="session-spin" /> : <Download size={14} />} {savingFile ? '正在下载' :
              download?.status === 'cancelled' || download?.status === 'failed' ? '继续下载' : '保存文件'}
          </button>
        </footer>}
      </div>
    </div>}
  </section>
}
