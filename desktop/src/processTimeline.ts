type ProcessMessage = {
  id: string
  role: string
  kind?: string | null
  status?: string | null
  completedAt?: number | null
  images?: readonly unknown[]
  nativeAgents?: readonly unknown[]
  commandActions?: readonly { type: string }[]
}

export type ProcessActionKind = 'command' | 'read' | 'list' | 'search' | 'file' | 'tool' | 'error' | 'activity'

type ProcessActions<T> = {
  kind: 'actions'
  id: string
  messages: T[]
  actions: ProcessActionKind[]
  running: boolean
}

type ProcessTimelineRow<T> = { kind: 'message'; id: string; message: T } | ProcessActions<T>

function hasVisibleContent(message: ProcessMessage) {
  return message.role !== 'activity' || !!message.images?.length || !!message.nativeAgents?.length ||
    message.kind === 'plan' || message.kind === 'imageGeneration' || message.kind === 'imageView' ||
    message.kind === 'subAgentActivity' || message.kind === 'collabAgentToolCall'
}

function commandActionKind(type: string): ProcessActionKind {
  if (type === 'read' || type === 'search') return type
  return type === 'listFiles' ? 'list' : 'command'
}

function actionKinds(message: ProcessMessage): ProcessActionKind[] {
  switch (message.kind) {
    case 'reasoning':
    case 'contextCompaction':
      return []
    case 'commandExecution':
      return message.commandActions?.length ? message.commandActions.map(action => commandActionKind(action.type)) : ['command']
    case 'fileChange':
      return ['file']
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return ['tool']
    case 'webSearch':
      return ['search']
    case 'error':
      return ['error']
    default:
      return ['activity']
  }
}

export function buildProcessTimeline<T extends ProcessMessage>(messages: readonly T[]): ProcessTimelineRow<T>[] {
  const rows: ProcessTimelineRow<T>[] = []
  let group: ProcessActions<T> | undefined
  for (const message of messages) {
    if (hasVisibleContent(message)) {
      group = undefined
      rows.push({ kind: 'message', id: message.id, message })
      continue
    }
    if (!group) {
      group = { kind: 'actions', id: 'process-actions-' + message.id, messages: [], actions: [], running: false }
      rows.push(group)
    }
    group.messages.push(message)
    group.running ||= !message.completedAt && (message.status === 'inProgress' || message.status === 'running')
    for (const action of actionKinds(message)) {
      if (!group.actions.includes(action)) group.actions.push(action)
    }
  }
  return rows
}
