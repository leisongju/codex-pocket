import type { Workflow, WorkflowTask } from './workflow'

export interface HostProfile {
  id: string
  name: string
  alias: string
  cwd: string
  maxConcurrent?: number
  serializeDirectory?: boolean
}

export interface SshHost {
  alias: string
  hostname?: string
  user?: string
  port?: number
}

export interface WorkspaceWorkflow extends Workflow {
  hostId: string
  workspaceId?: string
  directory: string
  concurrency: number
  createdAt: number
  projectId?: string
  source?: { sessionId?: string; hostId: string; directory: string }
}

export interface RunActivity {
  type: string
  text: string
  time: number
}

export interface WorkflowRun {
  id: string
  workflowId: string
  workId?: string
  taskId?: string
  hostId: string
  hostAlias?: string
  directory?: string
  title: string
  runner?: 'desktop' | 'ssh'
  startedAt: number
  finishedAt?: number
  status: 'running' | 'succeeded' | 'failed' | 'canceled' | 'interrupted'
  tasks: WorkflowTask[]
  activity: Record<string, RunActivity[]>
  error?: string
}

export interface Workspace {
  hosts: HostProfile[]
  workflows: WorkspaceWorkflow[]
  runs: WorkflowRun[]
  markdownErrors?: { filename: string; message: string }[]
}

export interface CodexStatus {
  available: boolean
  version?: string
  path?: string
  mode?: string
  error?: string
}

export interface CodexContextUsage { used: number; capacity: number | null }

export interface CodexThreadSettings {
  model?: string | null
  effort?: string | null
  tier?: string | null
}

export interface CodexThread extends CodexThreadSettings {
  id: string
  title: string
  cwd: string
  updatedAt: number
  createdAt?: number
  status?: string
  host?: string
  contextUsage?: CodexContextUsage | null
  activeTurnId?: string | null
  archived?: boolean
}

export interface CodexMessage {
  id: string
  role: 'user' | 'assistant' | 'activity'
  text: string
  images?: { source: string; kind: 'local' | 'url' }[]
  kind?: string
  nativeAgents?: { id: string; name?: string; status?: string; output?: string; model?: string }[]
}

export interface CodexModel {
  id: string
  model?: string
  displayName?: string
  description?: string
  isDefault?: boolean
  defaultReasoningEffort?: string
  supportedReasoningEfforts?: { reasoningEffort: string; description?: string }[]
  supportedServiceTiers?: ({ id: string; displayName?: string; name?: string } | string)[]
  serviceTiers?: ({ id: string; displayName?: string; name?: string } | string)[]
}

export interface CodexGoal {
  objective: string
  status: string
  [key: string]: unknown
}

export interface CodexEvent {
  runId?: string | null
  type: 'thread' | 'activity' | 'message' | 'userMessage' | 'status' | 'request' | 'requestResolved' | 'sessionChanged' | 'workDelegated'
  host?: string | null
  sessionId?: string | null
  thread?: CodexThread
  item?: Record<string, unknown>
  itemId?: string
  text?: string
  delta?: string
  phase?: string
  final?: boolean
  status?: 'running' | 'succeeded' | 'failed' | 'canceled'
  output?: string
  error?: string
  id?: number | string
  method?: string
  params?: Record<string, unknown>
  contextUsage?: CodexContextUsage | null
  settings?: CodexThreadSettings
  workspaceId?: string
  items?: { id: string; title: string }[]
  dispatch?: boolean
}

export interface ActiveCodexRun {
  id: string
  runId: string
  sessionId?: string | null
  host?: string | null
  cwd?: string
  status: 'running'
}

interface HostArgs { host?: string | null }
export interface ChatWorkContext { workspaceId: string }
interface ThreadArgs extends HostArgs { id: string }
interface FileArgs extends HostArgs { path: string; cwd: string }

export type ArtifactKind = 'markdown' | 'html' | 'pdf' | 'image' | 'text'

export interface ArtifactSource extends FileArgs {
  kind: ArtifactKind
  cacheHost: string
  id?: string
}

export interface ImageWindowRequest {
  galleryId: string
  requestId: string
  index: number
}

export interface ArtifactPreview extends FilePreview {
  size?: number
  truncated?: boolean
  url?: string
}

export interface FilePreview {
  name: string
  path: string
  mime: string
  text?: string
  dataUrl?: string
}

export interface CacheArgs {
  host: string
  id: string
  kind?: 'history' | 'catalog' | 'file' | 'image'
  key?: string
}
export interface CacheStats {
  history: { count: number; bytes: number }
  files: { count: number; bytes: number }
  images: { count: number; bytes: number }
}

export type ThemeChoice = 'dark' | 'light' | 'system'
export type WindowAction = 'new-window' | 'toggle-sidebar' | 'toggle-split' | 'settings' | 'close-tab'

export interface WindowLaunch {
  hostId?: string
  threadId?: string
  directory?: string
}

export interface WindowContext {
  id: number
  primary: boolean
  platform?: string
  appVersion?: string
  theme: ThemeChoice
  fontSize: number
  color: string | null
  name: string | null
  projectName: string | null
  launch?: WindowLaunch
}

export type AppearancePatch = Partial<Pick<WindowContext, 'theme' | 'fontSize' | 'color' | 'name'>>

export interface LocalWorkspace { id: string; name: string; slug: string; description: string; context: string; taskPrefix: string }
export interface LocalProject {
  id: string; workspaceId: string; name: string; description: string; hostId: string; directory: string; color?: string
  goal?: string; defaultAgentId?: string; dueAt?: number; environments?: { hostId: string; directory: string }[]
  maxConcurrent?: number
  status?: 'planned' | 'in_progress' | 'paused' | 'completed' | 'canceled'
  priority?: WorkPriority
  serializeDirectory?: boolean
  stageHandoffs?: Partial<Record<WorkStage, ProjectStageRule>>
}
export type SkillReference = { name: string; path: string }
export type AgentStarter = { label: string; prompt: string }
export interface TeamAgent { id: string; workspaceId: string; name: string; role: string; description: string; instructions: string; hostId: string; directory: string; model?: string; effort?: string; tier?: string; starters?: AgentStarter[]; skills?: SkillReference[]; ownerId?: string; projectId?: string; chat?: { hostId: string; sessionId: string; directory?: string; startedAt: number } }
export interface TeamSquad { id: string; workspaceId: string; name: string; description: string; leadId: string; agentIds: string[]; instructions?: string }
export interface TeamMember { id: string; workspaceId: string; name: string; email?: string; role: 'owner' | 'admin' | 'member' }
export interface CodexRunUsage { totalTokens: number; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reasoningOutputTokens?: number }
export type CodexRateWindow = { usedPercent: number; windowDurationMins?: number; resetsAt?: number }
export interface TeamRun {
  id: string
  workspaceId: string
  agentId: string
  hostId: string
  sessionId?: string
  turnId?: string
  directory?: string
  squadId?: string
  chat?: boolean
  projectId?: string
  usage?: CodexRunUsage
  workId?: string
  title?: string
  startedAt: number
  finishedAt?: number
  status: 'running' | 'succeeded' | 'failed' | 'canceled' | 'interrupted'
  error?: string
}
export interface TeamData {
  workspaces: LocalWorkspace[]
  projects: LocalProject[]
  agents: TeamAgent[]
  squads: TeamSquad[]
  members: TeamMember[]
  runs: TeamRun[]
}
export type TeamRecordKind = 'workspace' | 'project' | 'agent' | 'squad' | 'member'
export type TeamRecord = LocalWorkspace | LocalProject | TeamAgent | TeamSquad | TeamMember
export interface CodexSkill { name: string; description: string; path: string; scope?: string; enabled?: boolean }

export type WorkStatus = 'backlog' | 'queued' | 'claimed' | 'running' | 'review' | 'blocked' | 'done' | 'failed' | 'canceled'
export type WorkStage = Exclude<WorkStatus, 'claimed' | 'failed' | 'canceled'>
export type WorkPriority = 'none' | 'low' | 'normal' | 'high' | 'urgent'
export type WorkAssignee = { kind: 'member' | 'agent' | 'squad'; id: string }
export type ProjectStageRule = { assignee?: WorkAssignee; instructions?: string; next?: WorkStage; returnTo?: WorkStage; autoDispatch?: boolean }
export interface WorkAttempt {
  squadPhase?: 'planning' | 'synthesis'
  id: string; agentId?: string; sessionId?: string; hostId?: string; directory?: string; turnId?: string
  status: 'running' | 'succeeded' | 'failed' | 'canceled' | 'interrupted'; startedAt: number; finishedAt?: number; error?: string; summary?: string
  prompt?: string; model?: string; effort?: string; tier?: string; skills?: SkillReference[]; usage?: CodexRunUsage
}
export interface WorkEvent { id: string; at: number; kind: string; text?: string; fromStatus?: WorkStatus; toStatus?: WorkStatus }
export interface WorkDeliverable { path: string; label?: string; hostId?: string; directory?: string; sessionId?: string }
export interface WorkItem {
  comments?: { id: string; at: number; editedAt?: number; author: 'user'; body: string; kind: 'comment' | 'changes_requested' }[]
  id: string
  archivedAt?: number
  trashedAt?: number
  workspaceId: string
  number: number
  title: string
  description: string
  status: WorkStatus
  priority: WorkPriority
  projectId?: string
  hostId?: string
  directory?: string
  assignee?: WorkAssignee
  workerRole?: string
  subscribers: string[]
  labels: string[]
  createdAt: number
  updatedAt: number
  startedAt?: number
  completedAt?: number
  sessionId?: string
  sessionHostId?: string
  runId?: string
  sourceSessionId?: string
  sourceHostId?: string
  sourceDirectory?: string
  planRequest?: { id: string; agentId: string; sessionId?: string; hostId?: string; directory?: string; title: string }
  reuseSourceSession?: boolean
  parentId?: string
  dependencies?: string[]
  acceptance?: string
  summary?: string
  reviewRequired?: boolean
  dueAt?: number
  isolate?: boolean
  attempts?: WorkAttempt[]
  handoffs?: { agentId: string; agentName?: string; fromAgentId?: string; sessionId?: string; hostId?: string; note?: string; summary?: string; at: number }[]
  workflowId?: string
  workflowRunId?: string
  queueReason?: string
  tracking?: 'reconnecting' | 'monitoring'
  dispatchRequestedAt?: number
  position?: number
  events?: WorkEvent[]
  deliverables?: WorkDeliverable[]
  allowCanceledDependencies?: boolean
  automationRunId?: string
  stageHandoff?: ProjectStageRule & { stage: WorkStage }
  error?: string
}
export type WorkDraft = Pick<WorkItem, 'title' | 'workspaceId'> & Partial<Omit<WorkItem, 'title' | 'workspaceId' | 'dispatchRequestedAt'>> & {
  linkCurrentProject?: boolean
  confirmStageDispatch?: boolean
}
export type WorkLifecycleAction = 'archive' | 'trash' | 'restore' | 'purge'
export interface WorkData {
  items: WorkItem[]
  archived?: WorkItem[]
  trash?: WorkItem[]
  errors?: { filename: string; message: string }[]
}
export interface WorkPlanRequest {
  workspaceId: string
  agentId: string
  prompt: string
  requestId: string
  projectId?: string
  hostId?: string
  directory?: string
  parentId?: string
  source?: { hostId: string; sessionId: string; directory?: string }
  dispatch?: boolean
}
export interface WorkPlanResult {
  title: string
  summary: string
  hostId: string
  directory: string
  sessionId?: string
  items: WorkItem[]
  sourceContext?: 'included' | 'different-host' | 'unavailable'
}
export type WorkBulkPatch = Partial<Pick<WorkItem, 'projectId' | 'priority' | 'dueAt' | 'labels' | 'status' | 'assignee'>>

export interface KnowledgeScope { projectId: string; location: string }
export interface KnowledgePath extends KnowledgeScope { relative: string }
export interface KnowledgeDoc { relative: string; absolute: string; directory: string; hostId: string; host?: string; text: string; revision: string }
export interface KnowledgeVersion { id: string; kind: 'app' | 'git'; at: number; label?: string }
export interface KnowledgeNote { id: string; at: number; revision: string; quote: string; text: string }
export interface KnowledgeCatalog { files: { relative: string; snippet?: string }[]; truncated: boolean }

export type AutomationSchedule =
  | { type: 'manual' | 'webhook' }
  | { type: 'hourly'; minute: number; timezone?: string }
  | { type: 'daily'; time: string; timezone: string }
  | { type: 'weekly'; days: number[]; time: string; timezone: string }
  | { type: 'once'; at: number }
  | { type: 'workflow-completion'; workflowId: string; status?: string }
  | { type: 'task-completion'; workflowId: string; taskId: string; status?: string }
  | { type: 'work-item-completion'; workId: string; status?: string }
  | { type: 'work-field'; workId: string; field: 'status' | 'assignee' | 'priority'; value: string }
  | { type: 'subtasks-completion'; workId: string }
  | { type: 'work-due'; workId: string; offsetMinutes?: number }
export type AutomationAction =
  | { type: 'codex'; hostId: string; sessionId?: string; cwd?: string; prompt: string }
  | { type: 'workflow'; workflowId: string; taskId?: string }
  | { type: 'work'; workId: string; prompt?: string }
export interface AutomationDefinition {
  id: string
  workspaceId: string
  name: string
  kind: 'automation' | 'wake'
  enabled: boolean
  execution?: 'run' | 'task'
  runner?: 'desktop' | 'ssh'
  remoteError?: string
  projectId?: string
  agentId?: string
  schedule: AutomationSchedule
  action: AutomationAction
  webhookToken?: string
  webhookUrl?: string
  webhookFilter?: { event?: string; action?: string; jsonPath?: string; equals?: string }
  repeatEvents?: boolean
  nextAt?: number | null
  nextRunAt?: number | null
  createdAt?: number
  updatedAt?: number
  lastRunAt?: number
}
export type AutomationDraft = Omit<AutomationDefinition, 'id' | 'enabled' | 'workspaceId'> & { id?: string; enabled?: boolean; workspaceId?: string }
export interface AutomationRun {
  id: string
  automationId: string
  workspaceId?: string
  name?: string
  kind?: 'automation' | 'wake'
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted' | 'skipped' | 'canceled'
  scheduledAt?: number
  trigger?: string
  source?: string
  startedAt: number
  finishedAt?: number
  sessionId?: string
  workId?: string
  workflowRunId?: string
  workflowId?: string
  sourceRunId?: string
  sourceWorkflowId?: string
  sourceTaskId?: string
  sourceWorkId?: string
  runner?: 'desktop' | 'ssh'
  hostId?: string
  directory?: string
  triggerDetail?: string
  triggerStatus?: string
  deliveryId?: string
  error?: string
}
export interface AutomationDelivery {
  id: string; automationId: string; workspaceId: string; receivedAt: number; status: 'accepted' | 'ignored' | 'duplicate'
  event?: string; action?: string; idempotencyKey?: string; runId?: string; replayOf?: string; payload?: unknown
  reason?: string; originalDeliveryId?: string
}
export interface AutomationState { automations: AutomationDefinition[]; runs: AutomationRun[]; deliveries?: AutomationDelivery[] }

export interface PocketAPI {
  loadTeam(): Promise<TeamData>
  saveTeamRecord(args: { kind: TeamRecordKind; record: TeamRecord }): Promise<TeamData>
  removeTeamRecord(args: { kind: TeamRecordKind; id: string }): Promise<TeamData>
  onTeam(listener: (state: TeamData) => void): () => void
  listSkills(args?: HostArgs & { cwd?: string }): Promise<CodexSkill[]>
  launchAgent(args: { agentId: string; prompt: string; squadId?: string }): Promise<{ hostId: string; sessionId?: string; directory: string }>
  planWork(request: WorkPlanRequest): Promise<WorkPlanResult>
  loadWork(): Promise<WorkData>
  saveWorkItem(item: WorkDraft): Promise<WorkItem>
  discussWorkItem(args: { workspaceId: string; id: string; entryId: string; action: 'comment' | 'changes_requested' | 'edit' | 'remove'; body?: string; expectedBody?: string }): Promise<WorkItem>
  enqueueWorkItem(item: WorkDraft): Promise<WorkItem>
  reorderWorkItems(args: { ids: string[] }): Promise<WorkData>
  manageWorkItems(args: { workspaceId: string; ids: string[]; action: WorkLifecycleAction; from?: 'archive' | 'trash' }): Promise<WorkData>
  updateWorkItems(args: { ids: string[]; patch: WorkBulkPatch }): Promise<WorkData>
  retryWorkAttempt(args: { id: string; attemptId: string }): Promise<WorkItem>
  withdrawWorkItem(id: string): Promise<WorkItem>
  handoffWorkItem(args: { id: string; agentId: string; note?: string }): Promise<WorkItem>
  stopWorkItem(id: string): Promise<boolean>
  runWorkItem(id: string): Promise<{ id: string; hostId: string; sessionId?: string; directory: string }>
  revealWorkItem(id: string): Promise<void>
  revealProject(id: string): Promise<void>
  exportProject(id: string): Promise<boolean>
  onWork(listener: (state: WorkData) => void): () => void
  listKnowledge(args: KnowledgeScope & { query?: string }): Promise<KnowledgeCatalog>
  readKnowledge(args: KnowledgePath): Promise<KnowledgeDoc>
  saveKnowledge(args: KnowledgePath & { text: string; revision: string | null }): Promise<KnowledgeDoc>
  listKnowledgeVersions(args: KnowledgePath): Promise<KnowledgeVersion[]>
  readKnowledgeVersion(args: KnowledgePath & Pick<KnowledgeVersion, 'kind' | 'id'>): Promise<string>
  listKnowledgeNotes(args: KnowledgePath): Promise<KnowledgeNote[]>
  addKnowledgeNote(args: KnowledgePath & Pick<KnowledgeNote, 'text' | 'revision' | 'quote'>): Promise<KnowledgeNote>
  listAutomations(): Promise<AutomationState>
  saveAutomation(draft: AutomationDraft): Promise<AutomationState>
  removeAutomation(id: string): Promise<AutomationState>
  runAutomation(id: string): Promise<{ runId: string }>
  replayAutomationDelivery(id: string): Promise<{ runId: string }>
  onAutomations(listener: (state: AutomationState) => void): () => void
  getWindowContext(): Promise<WindowContext>
  newWindow(launch?: WindowLaunch): Promise<WindowContext>
  closeWindow(): Promise<void>
  openImageWindow(args: { galleryId: string; count: number; index: number; source: ArtifactSource }): Promise<void>
  provideImageWindowSource(args: Omit<ImageWindowRequest, 'index'> & { source?: ArtifactSource }): Promise<void>
  onImageWindowRequest(listener: (request: ImageWindowRequest) => void): () => void
  onImageWindowReleased(listener: (galleryId: string) => void): () => void
  updateAppearance(patch: AppearancePatch): Promise<WindowContext>
  rememberWindowProject(project: string): Promise<WindowContext>
  onWindowChanged(listener: (context: WindowContext) => void): () => void
  onWindowAction(listener: (action: WindowAction) => void): () => void
  loadWorkspace(): Promise<Workspace>
  saveWorkflow(workflow: WorkspaceWorkflow): Promise<Workspace>
  removeWorkflow(id: string): Promise<Workspace>
  saveHost(host: HostProfile): Promise<Workspace>
  removeHost(id: string): Promise<Workspace>
  listSshHosts(): Promise<SshHost[]>
  connectSshHost(alias: string): Promise<{ workspace: Workspace; host: HostProfile }>
  runWorkflow(options: { id: string; taskId?: string; workId?: string; retry?: 'fresh'; resumeDownstream?: boolean }): Promise<{ id: string }>
  suggestWorkflow(options: { hostId: string; directory: string; description: string }): Promise<string>
  stopWorkflow(id: string): Promise<boolean>
  approveWorkflowStep(options: { id: string; taskId: string }): Promise<boolean>
  onWorkspace(listener: (value: Workspace) => void): () => void
  chooseDirectory(): Promise<string | null>
  chooseImages(): Promise<string[]>
  chooseImageAttachments(): Promise<{ name: string; source: string }[]>
  previewFile(args: FileArgs): Promise<FilePreview>
  prepareArtifact(args: ArtifactSource): Promise<ArtifactPreview>
  prefetchArtifacts(args: ArtifactSource[]): Promise<{ ready: number; failed: number }>
  openArtifactExternally(args: ArtifactSource): Promise<boolean>
  saveFile(args: FileArgs & { transferId?: string }): Promise<boolean>
  cancelDownload(id: string): Promise<boolean>
  onDownload(listener: (value: { id: string; status: 'preparing' | 'downloading' | 'completed' | 'cancelled' | 'failed'; received: number; total: number; error?: string; destination?: string }) => void): () => void
  cacheRead(args: CacheArgs): Promise<unknown>
  cacheWrite(args: CacheArgs & { value: unknown }): Promise<boolean>
  cacheStats(scope?: { host?: string; id?: string }): Promise<CacheStats>
  cacheClear(scope?: { host?: string; id?: string }): Promise<CacheStats>
  showWorkflowMarkdown(id: string): Promise<void>
  exportWorkflowMarkdown(id: string): Promise<boolean>
  showFile(args: FileArgs): Promise<boolean>
  openLink(url: string): Promise<void>
  status(args?: HostArgs): Promise<CodexStatus>
  listThreads(args?: HostArgs & { limit?: number; query?: string; cwd?: string; cursor?: string; archived?: boolean }): Promise<{ threads: CodexThread[]; nextCursor?: string | null }>
  readThread(args: ThreadArgs & { cursor?: string; limit?: number }): Promise<{ thread: CodexThread; messages: CodexMessage[]; nextCursor?: string | null }>
  listModels(args?: HostArgs): Promise<CodexModel[]>
  startRun(args: HostArgs & { prompt: string; cwd: string; sessionId?: string; model?: string; effort?: string; tier?: string; images?: string[]; agentId?: string; skills?: SkillReference[]; workContext?: ChatWorkContext }): Promise<{ id: string }>
  cancelRun(id: string): Promise<boolean>
  respondToRequest(args: HostArgs & { id: string | number; response: Record<string, unknown> }): Promise<unknown>
  startGoal(args: HostArgs & { cwd: string; objective: string; model?: string; effort?: string; tier?: string }): Promise<{ thread: CodexThread; goal: CodexGoal | null; error?: string }>
  setGoal(args: ThreadArgs & { objective?: string; status?: string }): Promise<CodexGoal | null>
  getGoal(args: ThreadArgs): Promise<CodexGoal | null>
  clearGoal(args: ThreadArgs): Promise<unknown>
  compact(args: ThreadArgs): Promise<unknown>
  renameThread(args: ThreadArgs & { title: string }): Promise<unknown>
  archiveThread(args: ThreadArgs): Promise<unknown>
  unarchiveThread(args: ThreadArgs): Promise<unknown>
  deleteThread(args: ThreadArgs): Promise<unknown>
  activeRuns(): Promise<ActiveCodexRun[]>
  updateThreadSettings(args: ThreadArgs & { model?: string; effort?: string; tier?: string }): Promise<CodexThreadSettings>
  enqueueTurn(args: ThreadArgs & { prompt: string; images?: string[]; mode?: 'queue' | 'steer'; model?: string; effort?: string; tier?: string; skills?: SkillReference[]; cwd?: string; agentId?: string; workContext?: ChatWorkContext }): Promise<{ id?: string; turnId?: string; status: 'queued' | 'steered' | 'started' }>
  promoteQueued(args: ThreadArgs & { queuedSubmissionId: string; expectedTurnId?: string }): Promise<{ status: 'started' | 'steered' | 'uncertain'; turnId?: string; note?: string }>
  listQueue(args: ThreadArgs & { limit?: number; cursor?: string }): Promise<{ items: { id: string; text: string; attachmentCount: number; uncertain?: boolean; editable?: boolean }[]; nextCursor?: string | null }>
  cancelThread(args: ThreadArgs): Promise<boolean>
  deleteQueued(args: ThreadArgs & { queuedSubmissionId: string }): Promise<unknown>
  editQueued(args: ThreadArgs & { queuedSubmissionId: string }): Promise<{ status: 'edited' | 'uncertain'; editId?: string; text?: string; images?: string[]; skills?: SkillReference[]; note?: string }>
  ackQueuedEdit(args: ThreadArgs & { editId: string }): Promise<boolean>
  readRunDetails(args: ThreadArgs & { turnId: string; cursor?: string; limit?: number }): Promise<{ thread: CodexThread; messages: CodexMessage[]; nextCursor?: string | null; status?: string }>
  readRateLimits(args?: HostArgs): Promise<{ limits: { id: string; name?: string; primary?: CodexRateWindow; secondary?: CodexRateWindow }[] }>
  onCodexEvent(listener: (event: CodexEvent) => void): () => void
}

declare global {
  interface Window { pocket: PocketAPI }
}

export const pocket = window.pocket

export function basename(path: string): string {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
}
