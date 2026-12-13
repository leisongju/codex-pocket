import type { Workflow, WorkflowTask } from './workflow'

export interface WorkExecutionSettings { model?: string; effort?: string; tier?: string }

export interface HostProfile {
  id: string
  name: string
  alias: string
  cwd: string
  maxConcurrent?: number
  serializeDirectory?: boolean
  workExecutionDefaults?: WorkExecutionSettings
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
  retryTaskIds?: string[]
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

export interface WorkflowRetryPreview {
  token: string
  inputs: {
    id: string; title: string; prompt: string; dependencies: string[]; handoff?: WorkflowTask['handoff'];
    execution?: WorkflowTask['execution']; deliverables?: string[]; host?: string; directory?: string;
    model?: string; environmentRevision?: string; sessionId?: string;
  }[]
  reused: WorkflowTask[]
  deferred: { id: string; title: string }[]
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
  daemonVersion?: string
  path?: string
  mode?: string
  error?: string
}
export interface CodexDiagnostics {
  host?: string; checkedAt: number; connection: CodexStatus
  checks: { id: 'ssh' | 'codex' | 'threads' | 'directory'; status: 'ok' | 'failed' | 'skipped'; error?: string }[]
}
export type InboxNotificationTarget = { kind: 'work'; id: string } | { kind: 'chat'; id: string; hostId: string; directory?: string }

export interface CodexContextUsage { used: number; capacity: number | null }

export interface CodexThreadSettings {
  model?: string | null
  effort?: string | null
  tier?: string | null
}

export interface CodexThread extends CodexThreadSettings {
  id: string
  title: string
  titleState?: 'synced' | 'preview'
  preview?: string
  agentNickname?: string | null
  agentRole?: string | null
  parentThreadId?: string | null
  cwd: string
  updatedAt: number
  createdAt?: number
  status?: string
  host?: string
  contextUsage?: CodexContextUsage | null
  activeTurnId?: string | null
  archived?: boolean
}

interface CodexTurnTiming {
  turnId?: string | null
  turnStartedAt?: number | null
  turnCompletedAt?: number | null
  turnDurationMs?: number | null
}

export interface CodexMessage extends CodexTurnTiming {
  id: string
  turnCursor?: string
  role: 'user' | 'assistant' | 'activity'
  text: string
  cwd?: string
  phase?: string | null
  images?: { source: string; kind: 'local' | 'url' }[]
  kind?: string
  commandActions?: { type: 'read' | 'listFiles' | 'search' | 'unknown' }[]
  agentAction?: string
  nativeAgents?: { id: string; name?: string; status?: string; output?: string; model?: string }[]
}

export interface CachedMessageHit {
  thread: CodexThread
  messageId: string
  turnId?: string
  role: 'user' | 'assistant'
  snippet: string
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
  tokenBudget?: number | null
  tokensUsed?: number
  timeUsedSeconds?: number
}

export interface CodexEvent extends CodexTurnTiming {
  runId?: string | null
  type: 'thread' | 'activity' | 'message' | 'userMessage' | 'status' | 'request' | 'requestResolved' | 'sessionChanged' | 'workDelegated' | 'resourceProposed'
  host?: string | null
  sessionId?: string | null
  thread?: CodexThread
  item?: Record<string, unknown>
  itemId?: string
  text?: string
  delta?: string
  phase?: string
  unreadWindowKey?: string
  connectionLost?: boolean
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
  items?: { id: string; number?: number; label?: string; title: string; status?: WorkStatus; reused?: boolean;
    dispatchRequestedAt?: number; waitingFor?: WorkPlanDependency[]; dispatchError?: string }[]
  proposal?: ResourceProposal
  dispatch?: boolean
}

export interface ActiveCodexRun extends CodexTurnTiming {
  id: string
  runId: string
  sessionId?: string | null
  host?: string | null
  cwd?: string
  startedAt?: string
  status: 'running'
}

interface HostArgs { host?: string | null }
export interface WorkspaceAssistantLocation {
  hostId?: string; projectId?: string; taskId?: string; workflowId?: string; automationId?: string; document?: KnowledgePath
}
export interface WorkspaceAssistantWindow {
  workspaceId: string
  workspaceName: string
  location: WorkspaceAssistantLocation
}
export type WorkspaceAssistantWindowRequest = Omit<WorkspaceAssistantWindow, 'workspaceName'> & {
  previousPanel?: { x: number; y: number; width: number; height: number }
}
export interface WorkspaceAssistantChat { hostId: string; sessionId?: string; directory: string }
export interface ChatWorkContext { workspaceId: string; hostId?: string; continueWorkId?: string; previousThreadId?: string; executionWorkId?: string; assistantLocation?: WorkspaceAssistantLocation }
interface ThreadArgs extends HostArgs { id: string }
interface FileArgs extends HostArgs { path: string; cwd: string }

export type ArtifactKind = 'markdown' | 'html' | 'pdf' | 'image' | 'text' | 'audio' | 'video' | 'binary'

export type ArtifactReadingBookmark =
  | { kind: 'markdown'; at?: number; title?: string; position: import('./markdownReadingPosition').ReadingPosition }
  | { kind: 'pdf'; at?: number; page: number }
  | { kind: 'image'; at?: number; view: { x: number; y: number; scale: number; rotation: number; mode: string } }

export interface ArtifactOpenOptions {
  independent?: boolean
  anchor?: { x: number; y: number }
  context?: { workspaceId?: string; workspaceName?: string; chatTitle?: string }
  collection?: ArtifactSource[]
}

export interface ArtifactSource extends FileArgs {
  kind: ArtifactKind
  cacheHost: string
  id?: string
}

export interface ArtifactCitation {
  kind?: 'image'
  page?: number
  heading?: string
  line?: number
  text?: string
  region?: { x: number; y: number; width: number; height: number }
}

export interface ArtifactInfo {
  name: string
  path: string
  mime: string
  host?: string
  size?: number
  modifiedAt?: number
  cachedAt?: number
  cacheState: 'local' | 'cached' | 'remote' | 'unavailable'
  width?: number
  height?: number
  pages?: number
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
  thumbnail?: string
  revision?: string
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
  transferKey?: string
}

export type AppearancePalette = Partial<Record<'background' | 'sidebar-fill' | 'panel' | 'surface' | 'text' | 'body-text' | 'muted' | 'accent' | 'work-lane-fill' | 'work-card-fill', string>>

export interface WindowContext {
  id: number
  primary: boolean
  key?: string
  platform?: string
  appVersion?: string
  theme: ThemeChoice
  fontSize: number
  chatFontSize?: number
  chineseFont?: 'system' | 'sans' | 'serif'
  density?: 'compact' | 'roomy'
  palette?: AppearancePalette | null
  color: string | null
  name: string | null
  projectName: string | null
  launch?: WindowLaunch
  assistant?: WorkspaceAssistantWindow
  initialKnowledge?: KnowledgePath
}

export type AppearancePatch = Partial<Pick<WindowContext, 'theme' | 'fontSize' | 'chatFontSize' | 'chineseFont' | 'density' | 'palette' | 'color' | 'name'>>

export interface LocalWorkspace { id: string; name: string; slug: string; description: string; context: string; taskPrefix: string }
export interface LocalProject {
  id: string; workspaceId: string; name: string; description: string; hostId: string; directory: string; color?: string
  goal?: string; defaultAgentId?: string; dueAt?: number; environments?: { hostId: string; directory: string }[]
  maxConcurrent?: number
  status?: 'planned' | 'in_progress' | 'paused' | 'completed' | 'canceled'
  priority?: WorkPriority
  serializeDirectory?: boolean
  stageHandoffs?: Partial<Record<WorkStage, ProjectStageRule>>
  customStages?: ProjectCustomStage[]
  folder?: string
  pinned?: boolean
  archivedAt?: number
  serviceUrl?: string
}
export type SkillReference = { name: string; path: string }
export type AgentStarter = { label: string; prompt: string }
export type ResourceProposal = { kind: 'agent' | 'squad' | 'automation'; name: string; instructions: string; role?: string; hostId: string; directory?: string; projectId?: string; leadId?: string; agentIds?: string[] }
export interface AgentSourceChat { hostId: string; sessionId: string; directory?: string }
export interface TeamAgent { icon?: string; archivedAt?: number; environmentRevision?: string; environmentNames?: string[]; id: string; workspaceId: string; name: string; role: string; description: string; instructions: string; hostId: string; directory: string; model?: string; effort?: string; tier?: string; starters?: AgentStarter[]; skills?: SkillReference[]; ownerId?: string; projectId?: string; chat?: AgentSourceChat & { startedAt: number } }
export interface TeamSquad { memberRoles?: Record<string, string>; directHandoff?: boolean; id: string; workspaceId: string; name: string; description: string; leadId: string; agentIds: string[]; instructions?: string }
export interface TeamMember { id: string; workspaceId: string; name: string; email?: string; role: 'owner' | 'admin' | 'member' }
export interface CodexRunUsage { totalTokens: number; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reasoningOutputTokens?: number }
export type CodexRateWindow = { usedPercent: number; windowDurationMins?: number; resetsAt?: number }
export interface TeamRun {
  environmentRevision?: string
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
export type ProjectCustomStage = { id: string; name: string; color: string; status: Exclude<WorkStage, 'running'> | 'canceled' }
export interface ProjectStageTemplate { id: string; name: string; rules: NonNullable<LocalProject['stageHandoffs']> }
export type WorkStageCatalog = { stages: ProjectCustomStage[]; revision: string | null }
export type ProjectStageRule = { assignee?: WorkAssignee; instructions?: string; next?: WorkStage; returnTo?: WorkStage; autoDispatch?: boolean }
export interface WorkAttempt {
  prerequisiteBriefings?: WorkPlanPrerequisite[]
  continuity?: string
  source?: 'chat-follow-up'
  structuredReport?: boolean
  reportChannel?: 'tool' | 'file'
  reportReceiptId?: string
  acceptanceAtStart?: string
  squadPhase?: 'planning' | 'synthesis'
  squadGeneration?: number
  id: string; agentId?: string; sessionId?: string; hostId?: string; directory?: string; turnId?: string
  status: 'running' | 'succeeded' | 'failed' | 'canceled' | 'interrupted'; startedAt: number; finishedAt?: number; error?: string; summary?: string
  prompt?: string; instructions?: string; toolInstructions?: string; model?: string; effort?: string; tier?: string; skills?: SkillReference[]; usage?: CodexRunUsage
  report?: { outcome: 'completed' | 'blocked'; checks: { criterion: string; criterionId?: string | null; evidence: string; evidenceRef?: string | null; passed: boolean }[]; deliverables: WorkDeliverable[] }
}
export interface WorkAcceptanceCheck { id: string; criterion: string; verified: boolean; runId?: string; evidence?: string;
  session?: { id: string; hostId: string; directory?: string; turnId?: string; messageId?: string } }
export interface WorkEvent { id: string; at: number; kind: string; text?: string; fromStatus?: WorkStatus; toStatus?: WorkStatus; fromProjectId?: string; toProjectId?: string }
export interface WorkDeliverable { path: string; label?: string; hostId?: string; directory?: string; sessionId?: string; messageId?: string; version?: string; snapshot?: string }
export interface WorkSteering { id: string; at: number; runId: string; turnId: string; body: string; status: 'sending' | 'delivered' | 'failed' | 'uncertain'; error?: string }
export interface WorkConsultation { id: string; at: number; agentId: string; agentName: string; squadId?: string; note: string; status: string; output?: string; error?: string; sessionId?: string; hostId?: string; directory?: string }
export type SshBoardDispatch = { key: string; hostId: string; status: 'sending' | 'active' | 'canceling' | 'canceled' | 'complete'; error?: string; cards: {
  id: string; title: string; executionId: string; status?: WorkStatus; waitingFor?: string[]; waitingReason?: 'review' | 'dependency' | 'approved'
}[]; createdAt: number }
export interface WorkItem {
  taskCode?: string
  legacyTaskCode?: string
  continueAgentChat?: boolean
  remoteBoard?: { key: string; executionId: string }
  squadOriginId?: string
  squadCoordination?: { squadId: string; generation?: number; memberIds?: string[]; removedIds?: string[]; reusedIds?: string[]; replan?: { generation: number; note: string } }
  consultations?: WorkConsultation[]
  steering?: WorkSteering[]
  comments?: { id: string; at: number; editedAt?: number; author: 'user'; body: string; kind: 'comment' | 'changes_requested'; replyTo?: string; quote?: string; reviewRunId?: string; reviewTurnId?: string; checks?: WorkAcceptanceCheck[] }[]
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
  executionSettings?: WorkExecutionSettings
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
  sourceChats?: { sessionId: string; hostId: string; directory: string; turnId?: string; rootTurnId?: string; planner?: boolean; followUp?: boolean; migrated?: boolean; previousThreadId?: string }[]
  sourceHostId?: string
  sourceDirectory?: string
  planRequest?: { id: string; squadId?: string; agentId?: string; sessionId?: string; hostId?: string; directory?: string;
    title: string; separateWorkers?: boolean; autoAcceptSynthesis?: boolean; receipt?: WorkPlanReference[] }
  planAssigneeConfirmed?: boolean
  reuseReceipts?: { id: string; title: string; receipt?: WorkPlanReference[] }[]
  reuseSourceSession?: boolean
  parentId?: string
  dependencies?: string[]
  acceptance?: string
  summary?: string
  reviewRequired?: boolean
  dueAt?: number
  plannedStartAt?: number
  customFields?: Record<string, string | number | boolean>
  customStageId?: string
  stageRevision?: string
  serviceUrl?: string
  mergedSources?: { id: string; number: number; title: string }[]
  mergedInto?: string
  isolate?: boolean
  attempts?: WorkAttempt[]
  handoffs?: { agentId: string; agentName?: string; fromAgentId?: string; sessionId?: string; hostId?: string; directory?: string; turnId?: string; note?: string; summary?: string; at: number }[]
  workflowId?: string
  workflowRunId?: string
  queueReason?: string
  tracking?: 'reconnecting' | 'monitoring' | 'unverified'
  manualBinding?: { workScope: string; directory: string }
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
  moveWhileRunning?: boolean
  expectedRunId?: string
  restartAfterStop?: boolean
  undoDispatchAt?: number
  undoBoardState?: { status: WorkStatus; customStageId?: string; revision?: string }
}
export type WorkPromptAction = { id: string; name: string; prompt: string }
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
export interface WorkPlanDependency { id: string; number?: number; taskCode?: string; title?: string }
export interface WorkPlanReference { id: string; reused?: boolean }
export type WorkPlanItem = WorkItem & { reused?: boolean; prerequisites?: WorkPlanDependency[]; waitingFor?: WorkPlanDependency[]; dispatchError?: string }
export interface WorkPlanResult {
  requestId: string
  title: string
  summary: string
  hostId: string
  directory: string
  sessionId?: string
  reusedSession?: boolean
  items: WorkPlanItem[]
  sourceContext?: 'included' | 'different-host' | 'different-project' | 'empty' | 'unavailable'
}
export interface WorkPlanDispatchResult { title: string; queued: WorkPlanItem[]; skipped: number }
export type WorkPlanOwner = { kind: 'agent' | 'squad'; id: string }
export type WorkPlanSessionMode = 'automatic' | 'fresh' | 'fork' | 'resume'
export interface WorkPlanSession { mode: 'fresh' | 'fork' | 'resume'; id?: string; hostId?: string; directory?: string }
export interface WorkPlanPrerequisite extends WorkPlanDependency {
  status?: WorkStatus
  briefing?: string
  session?: WorkPlanSession & { turnId?: string }
  files?: WorkDeliverable[]
}
export interface WorkPlanPreviewItem {
  taskCode?: string
  continueAgentChat?: boolean
  id: string
  number?: number
  title: string
  status?: WorkStatus
  statusLabel?: string
  assignee?: WorkItem['assignee']
  assigneeName?: string
  defaultAssigneeName?: string
  defaultAgentId?: string
  hostId?: string
  directory?: string
  executionSettings?: WorkExecutionSettings
  assignees: (WorkPlanOwner & { name: string })[]
  prerequisites: WorkPlanPrerequisite[]
  allowCanceledDependencies?: boolean
  session?: WorkPlanSession
  forkSource?: WorkPlanSession
  resumeSource?: WorkPlanSession
  sessionMode?: WorkPlanSessionMode
  paused?: boolean
  canQueue: boolean
  issue?: string
}
export interface WorkPlanPreviewData {
  title: string
  requestId: string
  sourceKey?: string
  taskPrefix: string
  revision: string
  items: WorkPlanPreviewItem[]
  waiting?: number
  started?: number
  paused?: boolean
}
export type WorkBulkPatch = Partial<Pick<WorkItem, 'projectId' | 'priority' | 'dueAt' | 'labels' | 'status' | 'assignee' | 'customStageId' | 'hostId' | 'directory'>>
export interface WorkMoveImpact {
  id: string; title?: string; taskCode?: string; legacyTaskCode?: string; updatedAt?: number; error?: string
  fromProject?: string; toProject?: string; fromAssignee?: WorkAssignee; toAssignee?: WorkAssignee
  fromHost?: string; toHost?: string; fromDirectory?: string; toDirectory?: string
  oldSession?: string; detachedSession?: boolean; withdrawnDispatch?: boolean
  links?: { id: string; taskCode?: string; title?: string; status?: WorkStatus; crossesProject: boolean }[]
}

export interface KnowledgeScope { projectId: string; location: string }
export interface KnowledgePath extends KnowledgeScope { relative: string; heading?: number; line?: number }
export interface KnowledgeRule { path: string; kind: 'file' | 'directory'; include: boolean }
export interface KnowledgeRange {
  rules: KnowledgeRule[]; only: boolean; directory: string; hostId: string; remote: boolean; filename?: string
  sources: { id: string; name: string; directory: string; filename?: string; hostId: string; hostAlias: string }[]
}
export type KnowledgeRangeChange =
  | { type: 'include' | 'exclude' | 'remove'; path: string; kind: KnowledgeRule['kind'] }
  | { type: 'batch'; rules: { type: 'include' | 'exclude'; path: string; kind: KnowledgeRule['kind'] }[]; preview?: boolean }
  | { type: 'only'; value: boolean }
  | { type: 'remove-source' }
export interface KnowledgeDoc { relative: string; absolute: string; directory: string; hostId: string; host?: string; text: string; revision: string; quote?: string }
export interface KnowledgeVersion { id: string; kind: 'app' | 'git'; at: number; label?: string }
export interface KnowledgeNote { assignment?: {workId: string; number: number}; resolved?: boolean; replies?: {id: string; at: number; text: string}[]; id: string; at: number; revision: string; quote: string; text: string }
export interface KnowledgeCatalog { files: { relative: string; snippet?: string; heading?: string | null; line?: number }[]; truncated: boolean }

export type AutomationSchedule =
  | { type: 'manual' | 'webhook' }
  | { type: 'interval'; minutes: number }
  | { type: 'cron'; expression: string; timezone: string }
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
  | { type: 'script'; hostId: string; cwd: string; entry: string; args: string[]; python?: string; wakeSessionId?: string }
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
  serviceMissing?: boolean
  observer?: 'json' | 'nnpd' | 'systemd' | 'process'
  description?: string
  scriptPath?: string
  pid?: number
  source?: { sessionId: string; hostId: string; directory: string; messageId?: string }
  heartbeatSeconds?: number
  heartbeatAt?: number
  pauseUntil?: number
  projectId?: string
  agentId?: string
  schedule: AutomationSchedule
  action: AutomationAction
  webhookToken?: string
  triggers?: { schedule: AutomationSchedule; enabled: boolean }[]
  squadId?: string
  publicWebhook?: boolean
  externalWebhookUrl?: string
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
  taskId?: string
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
  exitCode?: number
  resultSummary?: string
  reportPath?: string
  python?: boolean
}
export interface AutomationDelivery {
  id: string; automationId: string; workspaceId: string; receivedAt: number; status: 'accepted' | 'ignored' | 'duplicate'
  event?: string; action?: string; idempotencyKey?: string; runId?: string; replayOf?: string; payload?: unknown
  reason?: string; originalDeliveryId?: string
}
export interface AutomationState {
  automations: AutomationDefinition[]; runs: AutomationRun[]; deliveries?: AutomationDelivery[]
  scriptSyncErrors?: { hostId: string; error: string }[]
}

export interface WorkMcpStatus { enabled: boolean; occupied: boolean; port?: number; error?: string }
export type WorkMcpAction = 'enable' | 'disable' | 'rotate'

export interface PocketAPI {
  workMcpStatus(args: { workspaceId: string }): Promise<WorkMcpStatus>
  configureWorkMcp(args: { workspaceId: string; action: WorkMcpAction }): Promise<WorkMcpStatus>
  workMcpCommands(args: { workspaceId: string; hostId?: string; remotePort?: number }): Promise<{ local?: string; remote?: string; tunnel?: string }>
  workspaceAssistantChat(args: { workspaceId: string; hostId?: string }): Promise<WorkspaceAssistantChat>
  openWorkspaceAssistant(args: WorkspaceAssistantWindowRequest): Promise<void>
  syncWorkspaceAssistantLocation(args: WorkspaceAssistantWindowRequest): Promise<void>
  adjustWorkspaceAssistantWindow(args: { kind: 'move' | 'resize'; phase: 'start' | 'update' | 'end'; dx?: number; dy?: number }): Promise<void>
  workspaceAssistantRequests(): Promise<CodexEvent[]>
  openWorkspaceAssistantKnowledge(document: KnowledgePath): Promise<void>
  onWorkspaceAssistant(listener: (value: { workspaceId: string; chat: WorkspaceAssistantChat }) => void): () => void
  onKnowledgeChanged(listener: (value: KnowledgePath & { target?: string }) => void): () => void

  loadTeam(): Promise<TeamData>
  readAgentEnvironment(args: { id: string; workspaceId: string }): Promise<{ revision?: string; entries: { name: string; value: string }[] }>
  archiveAgent(args: { id: string; archived: boolean }): Promise<TeamData>
  saveTeamRecord(args: { kind: TeamRecordKind; record: TeamRecord & { environment?: { name: string; value: string }[] }; sourceChat?: AgentSourceChat }): Promise<TeamData>
  reorderAgents(options: { workspaceId: string; sourceId: string; targetId: string; after?: boolean }): Promise<TeamData>
  removeTeamRecord(args: { kind: TeamRecordKind; id: string }): Promise<TeamData>
  onTeam(listener: (state: TeamData) => void): () => void
  listSkills(args?: HostArgs & { cwd?: string }): Promise<CodexSkill[]>
  launchAgent(args: { agentId: string; prompt: string; squadId?: string }): Promise<{ hostId: string; sessionId?: string; directory: string }>
  planWork(request: WorkPlanRequest): Promise<WorkPlanResult>
  previewWorkPlan(args: { workspaceId: string; requestId: string; targetEdits?: { id: string; assignee?: WorkPlanOwner | null; settings?: WorkExecutionSettings | null }[] }): Promise<WorkPlanPreviewData>
  executeWorkPlan(args: { workspaceId: string; requestId: string; revision?: string;
    assignments?: { id: string; assignee: WorkPlanOwner | null }[];
    executionSettings?: { id: string; settings: WorkExecutionSettings | null }[];
    dependencies?: { id: string; dependencies: string[] }[];
    sessionModes?: { id: string; mode: WorkPlanSessionMode }[] }): Promise<WorkPlanDispatchResult>
  setWorkPlanPaused(args: { workspaceId: string; requestId: string; paused: boolean }): Promise<WorkPlanPreviewData>
  getPlanningChat(scope: Omit<WorkPlanRequest, 'prompt' | 'requestId' | 'dispatch'>): Promise<{ sessionId: string; hostId: string; directory: string } | null>
  loadWork(): Promise<WorkData>
  saveWorkItem(item: WorkDraft | ({ id: string; workspaceId: string } & Partial<WorkDraft>)): Promise<WorkItem>
  listSshBoard(args: { workspaceId: string }): Promise<SshBoardDispatch[]>
  sendSshBoard(args: { workspaceId: string; ids: string[] }): Promise<SshBoardDispatch[]>
  cancelSshBoard(args: { workspaceId: string; key: string }): Promise<SshBoardDispatch[]>
  previewWork(args: { id: string; agentId?: string; squadId?: string; dispatchToRunning?: boolean; hostId?: string }): Promise<{ prompt: string; instructions?: string; toolInstructions?: string; sessionId?: string }>
  consultWork(args: { id: string; agentId?: string; squadId?: string; note: string }): Promise<WorkItem>
  steerWork(args: { id: string; entryId: string; body?: string }): Promise<WorkItem>
  relayWork(args: { id: string; agentId: string; note?: string }): Promise<WorkItem>
  replanSquad(args: { id: string; workspaceId: string; note?: string }): Promise<WorkItem>
  manageWorktree(args: { id: string; remove?: boolean }): Promise<{ exists: boolean; directory?: string; branch?: string; dirty?: boolean }>
  projectMemory(args: { workspaceId: string; projectId: string; workId?: string; body?: string }): Promise<string>
  discussWorkItem(args: { workspaceId: string; id: string; entryId: string; action: 'comment' | 'changes_requested' | 'edit' | 'remove'; body?: string; expectedBody?: string; replyTo?: string; quote?: string; remainingChecks?: string[] }): Promise<WorkItem>
  getWorkAcceptanceChecks(id: string): Promise<WorkAcceptanceCheck[]>
  setWorkAcceptanceCheck(args: { id: string; workspaceId: string; criterionId: string; verified: boolean; runId?: string }): Promise<WorkItem>
  enqueueWorkItem(item: WorkDraft | { id: string; workspaceId: string; hostId?: string; customStageId?: string; dispatchToRunning: true }): Promise<WorkItem>
  reorderWorkItems(args: { ids: string[] }): Promise<WorkData>
  manageWorkItems(args: { workspaceId: string; ids: string[]; action: WorkLifecycleAction; from?: 'archive' | 'trash'; direct?: boolean }): Promise<WorkData & { results?: { id: string; ok: boolean; error?: string }[] }>
  updateWorkItems(args: { ids: string[]; workspaceId?: string; patch: WorkBulkPatch; addLabels?: string[]; removeLabels?: string[]; perItem?: boolean; expected?: Record<string, number> }): Promise<WorkData & { results?: { id: string; ok: boolean; error?: string }[] }>
  previewWorkMoves(args: { workspaceId: string; ids: string[]; patch: WorkBulkPatch }): Promise<WorkMoveImpact[]>
  updateWorkDelivery(args: { id: string; workspaceId: string; reference: WorkDeliverable; remove?: boolean }): Promise<WorkItem>
  workPromptActions(args: { workspaceId: string; action?: WorkPromptAction; remove?: boolean }): Promise<WorkPromptAction[]>
  organizeWorkItems(args: { workspaceId: string; primaryId: string; mergeIds?: string[]; batches?: string[][]; executionCardId?: string }): Promise<WorkData>
  retryWorkAttempt(args: { id: string; attemptId: string }): Promise<WorkItem>
  withdrawWorkItem(id: string): Promise<WorkItem>
  handoffWorkItem(args: { id: string; agentId: string; note?: string; destination?: { hostId: string; directory: string } }): Promise<WorkItem>
  stopWorkItem(id: string): Promise<boolean>
  reconcileWorkExecution(args: { id: string; runId: string; acknowledgeInterrupted?: boolean }): Promise<WorkItem>
  bindWorkExecution(args: { id: string; hostId: string; sessionId: string }): Promise<WorkItem>
  workBindingOptions(id: string): Promise<{ hostId: string; directory: string; threads: CodexThread[] }>
  runWorkItem(id: string): Promise<{ id: string; hostId: string; sessionId?: string; directory: string }>
  revealWorkItem(id: string): Promise<void>
  revealProject(id: string): Promise<void>
  shareMobileBoard(options: { id: string; location: string }): Promise<KnowledgeDoc>
  exportProject(id: string): Promise<boolean>
  onWork(listener: (state: WorkData) => void): () => void
  locateKnowledge(args: KnowledgePath): Promise<KnowledgePath>
  getKnowledgeRange(args: KnowledgeScope): Promise<KnowledgeRange>
  changeKnowledgeRange(args: KnowledgeScope & { change: KnowledgeRangeChange }): Promise<{location: string; rules?: KnowledgeRule[]; only?: boolean}>
  getKnowledgeFile(args: KnowledgePath): Promise<Pick<KnowledgeDoc, 'relative' | 'absolute' | 'directory' | 'hostId' | 'host'>>
  pickKnowledgeRangePaths(args: { folder: boolean; directory: string }): Promise<string[]>
  pickKnowledgeRangePath(args: { kind: KnowledgeRule['kind'] }): Promise<string | undefined>
  listKnowledge(args: KnowledgeScope & { query?: string }): Promise<KnowledgeCatalog>
  readKnowledge(args: KnowledgePath): Promise<KnowledgeDoc>
  saveKnowledge(args: KnowledgePath & { text: string; revision: string | null }): Promise<KnowledgeDoc>
  refreshChatKnowledge(args: { workspaceId: string; projectId: string; hostId: string; id: string; token?: string }):
    Promise<{ text: string; count: number; truncated: boolean; token: string }>
  importChatKnowledge(args: { workspaceId: string; projectId: string; hostId: string; id: string;
    excerpt?: { title: string; text: string; directory: string; messageId: string; turnId?: string } }): Promise<KnowledgePath>
  listKnowledgeVersions(args: KnowledgePath): Promise<KnowledgeVersion[]>
  readKnowledgeVersion(args: KnowledgePath & Pick<KnowledgeVersion, 'kind' | 'id'>): Promise<string>
  listKnowledgeNotes(args: KnowledgePath): Promise<KnowledgeNote[]>
  manageKnowledge(args: KnowledgePath & { revision: string; action: 'move' | 'delete'; target?: string }): Promise<{ warnings: string[] }>
  updateKnowledgeNote(args: KnowledgePath & { id: string; agentId?: string; reply?: string; resolved?: boolean }): Promise<KnowledgeNote>
  addKnowledgeNote(args: KnowledgePath & Pick<KnowledgeNote, 'text' | 'revision' | 'quote'>): Promise<KnowledgeNote>
  loadWorkStageCatalog(workspaceId: string): Promise<WorkStageCatalog>
  saveWorkStageCatalog(draft: { workspaceId: string; stages: ProjectCustomStage[]; expectedRevision: string | null }): Promise<WorkStageCatalog>
  listStageTemplates(workspaceId: string): Promise<ProjectStageTemplate[]>
  saveStageTemplate(draft: { workspaceId: string; name: string; rules: ProjectStageTemplate['rules'] }): Promise<ProjectStageTemplate>
  previewCron(options: { expression: string; timezone: string }): Promise<number[]>
  previewAutomationSchedule(options: { schedule: AutomationSchedule; hostId?: string }): Promise<{ times: number[]; serverTimeZone?: string | null }>
  previewAutomationWebhook(options: { id: string; payload: unknown; event?: string; action?: string }): Promise<{ enabled: boolean; matches: boolean; prompt: string }>
  pauseAutomationUntil(options: { id?: string; workspaceId?: string; projectId?: string; until: number | null }): Promise<{ state: AutomationState; failures: { name: string; error: string }[] }>
  syncScriptAutomations(options: { workspaceId: string; hostId?: string }): Promise<AutomationState>
  installScriptAutomationCLI(options: { hostId: string }): Promise<{ filename: string }>
  observeAutomationService(options: { workspaceId: string; hostId: string;
    service: { name: string; unit?: string; pid?: number; cwd: string; scriptPath?: string; sessionId?: string; reportPath?: string;
      description?: string; heartbeatSeconds?: number; heartbeatField?: string } }): Promise<AutomationState>
  listAutomations(): Promise<AutomationState>
  saveAutomation(draft: AutomationDraft): Promise<AutomationState>
  removeAutomation(id: string): Promise<AutomationState>
  runAutomation(id: string): Promise<{ runId: string }>
  replayAutomationDelivery(id: string): Promise<{ runId: string }>
  onAutomations(listener: (state: AutomationState) => void): () => void
  getWindowContext(): Promise<WindowContext>
  showInboxNotification(target: InboxNotificationTarget & { title?: string }): Promise<boolean>
  onInboxNotificationOpen(listener: (target: InboxNotificationTarget) => void): () => void
  onSystemResume(listener: () => void): () => void
  newWindow(launch?: WindowLaunch): Promise<WindowContext>
  closeWindow(): Promise<void>
  openImageWindow(args: ArtifactOpenOptions & { galleryId: string; count: number; index: number; source: ArtifactSource; sources?: (ArtifactSource | null)[] }): Promise<void>
  openDroppedArtifactFiles(files: File[]): Promise<void>
  provideImageWindowSource(args: Omit<ImageWindowRequest, 'index'> & { source?: ArtifactSource }): Promise<void>
  onImageWindowRequest(listener: (request: ImageWindowRequest) => void): () => void
  onImageWindowReleased(listener: (galleryId: string) => void): () => void
  updateAppearance(patch: AppearancePatch): Promise<WindowContext>
  rememberWindowProject(project: string): Promise<WindowContext>
  onWindowChanged(listener: (context: WindowContext) => void): () => void
  onWindowOpenKnowledge(listener: (document: KnowledgePath) => void): () => void
  onWindowAction(listener: (action: WindowAction) => void): () => void
  loadWorkspace(): Promise<Workspace>
  saveWorkflow(workflow: WorkspaceWorkflow): Promise<Workspace>
  removeWorkflow(id: string): Promise<Workspace>
  saveHost(host: HostProfile): Promise<Workspace>
  removeHost(id: string): Promise<Workspace>
  listSshHosts(): Promise<SshHost[]>
  connectSshHost(alias: string): Promise<{ workspace: Workspace; host: HostProfile }>
  runWorkflow(options: { id: string; taskId?: string; workId?: string; retry?: 'fresh'; resumeDownstream?: boolean;
    retryBranch?: { ids: string[]; token: string } }): Promise<{ id: string }>
  previewWorkflowRetry(options: { id: string; ids: string[] }): Promise<WorkflowRetryPreview>
  suggestWorkflow(options: { hostId: string; directory: string; description: string; workspaceId?: string }): Promise<WorkflowTask[]>
  stopWorkflow(id: string): Promise<boolean>
  approveWorkflowStep(options: { id: string; taskId: string }): Promise<boolean>
  onWorkspace(listener: (value: Workspace) => void): () => void
  chooseDirectory(): Promise<string | null>
  chooseImages(): Promise<string[]>
  chooseImageAttachments(): Promise<{ name: string; source: string; thumbnail: string }[]>
  importImageAttachment(input: { name: string; bytes: Uint8Array }): Promise<{ name: string; source: string; thumbnail: string }>
  previewFile(args: FileArgs): Promise<FilePreview>
  releaseReportFrame(url: string): Promise<void>
  stageReportFrame(options: { markup: string; source: ArtifactSource; images: string[]; revision?: string; retry: string[] }): Promise<string>
  prepareArtifact(args: ArtifactSource & { refresh?: boolean }): Promise<ArtifactPreview>
  artifactBookmark(args: { source?: ArtifactSource; bookmark?: ArtifactReadingBookmark }): Promise<ArtifactReadingBookmark | undefined>
  prepareInlineImage(source: ArtifactSource): Promise<{ url: string; width?: number; height?: number }>
  refreshMarkdown(source: ArtifactSource, knownRevision?: string): Promise<ArtifactPreview | null>
  refreshArtifact(args: ArtifactSource): Promise<void>
  artifactInfo(args: ArtifactSource): Promise<ArtifactInfo>
  artifactPdfLocation(url: string): Promise<{ page: number; pages: number } | null>
  chooseArtifactComparison(source: ArtifactSource): Promise<ArtifactSource | null>
  citeArtifact(args: { source: ArtifactSource; citation: ArtifactCitation }): Promise<void>
  onArtifactCitation(listener: (payload: { text: string; target: { id?: string; hostId?: string; directory?: string }; image?: string }) => void): () => void
  prefetchArtifacts(args: ArtifactSource[]): Promise<{ ready: number; failed: number; skipped?: number }>
  openArtifactExternally(args: ArtifactSource & { browserReport?: { markup: string; images: string[]; revision?: string } }): Promise<boolean>
  openArtifactWith(args: ArtifactSource): Promise<boolean>
  revealArtifact(args: ArtifactSource): Promise<boolean>
  copyArtifactPath(args: ArtifactSource): Promise<void>
  saveArtifactAs(args: ArtifactSource): Promise<boolean>
  saveFile(args: FileArgs & { transferId?: string }): Promise<boolean>
  cancelDownload(id: string): Promise<boolean>
  onDownload(listener: (value: { id: string; status: 'preparing' | 'downloading' | 'completed' | 'cancelled' | 'failed'; received: number; total: number; error?: string; destination?: string }) => void): () => void
  cacheRead(args: CacheArgs): Promise<unknown>
  searchCachedMessages(args: { host: string; directories?: string[]; query: string }): Promise<CachedMessageHit[]>
  cacheWrite(args: CacheArgs & { value: unknown }): Promise<boolean>
  cacheStats(scope?: { host?: string; id?: string }): Promise<CacheStats>
  cacheClear(scope?: { host?: string; id?: string }): Promise<CacheStats>
  showWorkflowMarkdown(id: string): Promise<void>
  exportWorkflowMarkdown(id: string): Promise<boolean>
  showFile(args: FileArgs): Promise<boolean>
  openLink(url: string): Promise<void>
  copyText(text: string): Promise<void>
  status(args?: HostArgs): Promise<CodexStatus>
  diagnoseCodex(args: HostArgs & { cwd?: string }): Promise<CodexDiagnostics>
  restartCodexBackend(args: { hostId: string }): Promise<CodexStatus>
  listThreads(args?: HostArgs & { limit?: number; query?: string; cwd?: string; cursor?: string; archived?: boolean }): Promise<{ threads: CodexThread[]; nextCursor?: string | null }>
  watchOpenChats(chats: { id: string; hostId: string; foreground: boolean }[]): Promise<void>
  prepareCodexChat(args: ThreadArgs & { agentId?: string; workContext: ChatWorkContext }): Promise<boolean>
  readThread(args: ThreadArgs & { cursor?: string; limit?: number; deferProfile?: boolean; conversation?: boolean }): Promise<{ thread: CodexThread; messages: CodexMessage[]; nextCursor?: string | null }>
  listModels(args?: HostArgs & { allowCached?: boolean }): Promise<CodexModel[]>
  getCodexDefaults(args?: HostArgs & { cwd?: string }): Promise<WorkExecutionSettings>
  startRun(args: HostArgs & { prompt: string; cwd: string; sessionId?: string; model?: string; effort?: string; tier?: string; images?: string[]; agentId?: string; skills?: SkillReference[]; workContext?: ChatWorkContext }): Promise<{ id: string; status?: 'uncertain' }>
  cancelRun(id: string): Promise<boolean>
  respondToRequest(args: HostArgs & { id: string | number; response: Record<string, unknown> }): Promise<unknown>
  startGoal(args: HostArgs & { cwd: string; objective: string; tokenBudget?: number | null; model?: string; effort?: string; tier?: string; workContext?: ChatWorkContext }): Promise<{ thread: CodexThread; goal: CodexGoal | null; error?: string }>
  setGoal(args: ThreadArgs & { objective?: string; status?: string; tokenBudget?: number | null; workContext?: ChatWorkContext; cwd?: string }): Promise<CodexGoal | null>
  getGoal(args: ThreadArgs): Promise<CodexGoal | null>
  clearGoal(args: ThreadArgs): Promise<unknown>
  compact(args: ThreadArgs): Promise<unknown>
  renameThread(args: ThreadArgs & { title: string }): Promise<unknown>
  archiveThread(args: ThreadArgs): Promise<unknown>
  unarchiveThread(args: ThreadArgs): Promise<unknown>
  deleteThread(args: ThreadArgs): Promise<unknown>
  activeRuns(): Promise<ActiveCodexRun[]>
  updateThreadSettings(args: ThreadArgs & { model?: string; effort?: string; tier?: string; expectedTurnId?: string }): Promise<
    CodexThreadSettings & { activeTurnUpdate?: 'applied' | 'unavailable' | 'futureOnly' }>
  forkThreadAtTurn(args: ThreadArgs & { turnId: string; workContext?: ChatWorkContext }): Promise<CodexThread>
  enqueueTurn(args: ThreadArgs & { prompt: string; images?: string[]; mode?: 'queue' | 'steer'; expectedTurnId?: string; model?: string; effort?: string; tier?: string; skills?: SkillReference[]; cwd?: string; agentId?: string; workContext?: ChatWorkContext }): Promise<{ id?: string; turnId?: string; status: 'queued' | 'steered' | 'started' | 'uncertain' }>
  interruptAndStartQueued(args: ThreadArgs & { queuedSubmissionId: string; expectedTurnId: string }): Promise<{ status: 'started' | 'queued' | 'left' | 'uncertain'; turnId?: string; note?: string }>
  promoteQueued(args: ThreadArgs & { queuedSubmissionId: string; expectedTurnId?: string }): Promise<{ status: 'started' | 'steered' | 'uncertain'; turnId?: string; note?: string }>
  listQueue(args: ThreadArgs & { limit?: number; cursor?: string }): Promise<{ items: { id: string; text: string; attachmentCount: number; uncertain?: boolean; editable?: boolean }[]; nextCursor?: string | null }>
  reorderQueued(args: ThreadArgs & { queuedSubmissionIds: string[]; expectedSubmissionIds: string[] }): Promise<void>
  cancelThread(args: ThreadArgs): Promise<boolean>
  deleteQueued(args: ThreadArgs & { queuedSubmissionId: string }): Promise<unknown>
  editQueued(args: ThreadArgs & { queuedSubmissionId: string }): Promise<{ status: 'edited' | 'uncertain'; editId?: string; text?: string; images?: string[]; skills?: SkillReference[]; note?: string }>
  ackQueuedEdit(args: ThreadArgs & { editId: string }): Promise<boolean>
  readRunDetails(args: ThreadArgs & { turnId: string; cursor?: string; limit?: number }): Promise<{ thread: CodexThread; messages: CodexMessage[]; nextCursor?: string | null; status?: string }>
  readRateLimits(args?: HostArgs & { allowCached?: boolean }): Promise<{ limits: { id: string; name?: string; primary?: CodexRateWindow; secondary?: CodexRateWindow }[] }>
  onCodexEvent(listener: (event: CodexEvent) => void): () => void
  onChatHistoryUpdated(listener: (update: { id: string; hostId: string; host?: string; readStartedAt: number }) => void): () => void
}

declare global {
  interface Window { pocket: PocketAPI }
}

export const pocket = window.pocket

export function basename(path: string): string {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
}
