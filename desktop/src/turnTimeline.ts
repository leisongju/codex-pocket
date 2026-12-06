export type TurnMessage = {
  id: string
  role: string
  phase?: string | null
  turnId?: string | null
  startedAt?: number | null
  completedAt?: number | null
  turnStartedAt?: number | null
  turnCompletedAt?: number | null
  turnDurationMs?: number | null
  streaming?: boolean
}

type NativeTurnTime = { startedAt?: number | null; completedAt?: number | null; durationMs?: number | null }

type TimelineOptions = {
  activeTurnId?: string | null
  running?: boolean
  terminalTurnIds?: ReadonlySet<string>
  turnTimes?: ReadonlyMap<string, NativeTurnTime>
}

export type TurnTiming = {
  active: boolean
  startedAt?: number
  completedAt?: number
  durationSeconds?: number
  hasProcess: boolean
}

export type TurnTimelineRow<T> =
  | { kind: 'message'; id: string; message: T; turn?: TurnTiming }
  | ({ kind: 'process'; id: string; messages: T[] } & TurnTiming)

type Turn<T> = {
  nativeId?: string
  messages: T[]
  firstUser?: T
  reply?: T
}

const isReply = (message: TurnMessage) => message.role === 'assistant' && message.phase !== 'commentary'
const isProcess = (message: TurnMessage) => message.role === 'activity' ||
  (message.role === 'assistant' && message.phase === 'commentary')
const timestamp = (value?: number | null) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
const elapsed = (value?: number | null) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

function collectTurns<T extends TurnMessage>(messages: readonly T[]) {
  const turns: Turn<T>[] = []
  let turn: Turn<T> | undefined
  for (const [index, message] of messages.entries()) {
    const nativeId = message.turnId || undefined
    const user = message.role === 'user'
    // A prompt without a turn ID may be the optimistic form of a native user item.
    const steersCurrentTurn = turn?.nativeId && messages[index + 1]?.turnId === turn.nativeId
    if (!turn ||
      (nativeId && nativeId !== turn.nativeId && (turn.nativeId || user || turn.reply)) ||
      (!nativeId && user && !steersCurrentTurn)) {
      turn = { nativeId, messages: [] }
      turns.push(turn)
    }
    turn.nativeId ??= nativeId
    if (user) turn.firstUser ??= message
    if (isReply(message)) turn.reply = message
    turn.messages.push(message)
  }
  return turns
}

function turnTiming<T extends TurnMessage>(turn: Turn<T>, active: boolean, options: TimelineOptions): TurnTiming {
  const native = turn.nativeId ? options.turnTimes?.get(turn.nativeId) : undefined
  let startedAt = timestamp(native?.startedAt)
  let completedAt = timestamp(native?.completedAt)
  let durationMs = elapsed(native?.durationMs)
  let hasProcess = false
  for (const message of turn.messages) {
    startedAt ??= timestamp(message.turnStartedAt)
    completedAt ??= timestamp(message.turnCompletedAt)
    durationMs ??= elapsed(message.turnDurationMs)
    hasProcess ||= isProcess(message)
  }
  const running = active && completedAt === undefined && durationMs === undefined
  startedAt ??= timestamp(turn.firstUser?.startedAt) ?? timestamp(turn.firstUser?.completedAt)
  if (!running) {
    completedAt ??= timestamp(turn.reply?.completedAt)
    if (durationMs === undefined && startedAt !== undefined && completedAt !== undefined && completedAt >= startedAt) {
      durationMs = completedAt - startedAt
    }
  }
  return {
    active: running, startedAt, completedAt, hasProcess,
    durationSeconds: durationMs === undefined ? undefined : Math.round(durationMs / 1000),
  }
}

export function buildTurnTimeline<T extends TurnMessage>(
  messages: readonly T[], options: TimelineOptions = {},
): TurnTimelineRow<T>[] {
  const turns = collectTurns(messages)
  const rows: TurnTimelineRow<T>[] = []
  const usedIds = new Set<string>()
  const activeTurn = options.activeTurnId
    ? turns.filter(turn => turn.nativeId === options.activeTurnId).at(-1)
    : options.running ? turns.at(-1) : undefined

  for (const turn of turns) {
    const terminal = !!turn.nativeId && options.terminalTurnIds?.has(turn.nativeId)
    const timing = turnTiming(turn, turn === activeTurn && !terminal, options)
    const baseId = 'turn-process-' + (turn.nativeId ?? turn.firstUser?.id ?? turn.reply?.id ?? turn.messages[0]?.id)
    const processId = usedIds.has(baseId) ? baseId + '-' + turn.messages[0]?.id : baseId
    usedIds.add(processId)
    let group: Extract<TurnTimelineRow<T>, { kind: 'process' }> | undefined
    let latestGroup: typeof group
    let firstReplyIndex: number | undefined
    for (const message of turn.messages) {
      if (!isProcess(message)) {
        if (isReply(message)) {
          firstReplyIndex ??= rows.length
        } else {
          group = undefined
          firstReplyIndex = undefined
        }
        rows.push({ kind: 'message', id: message.id, message, turn: message === turn.reply ? timing : undefined })
        continue
      }
      if (!group) {
        group = {
          ...timing, durationSeconds: undefined, kind: 'process',
          id: latestGroup ? processId + '-' + message.id : processId, messages: [],
        }
        // Tool and commentary updates can arrive after the final reply has started.
        if (firstReplyIndex === undefined) rows.push(group)
        else rows.splice(firstReplyIndex, 0, group)
        latestGroup = group
      }
      group.messages.push(message)
    }
    if (latestGroup) latestGroup.durationSeconds = timing.durationSeconds
  }
  return rows
}
