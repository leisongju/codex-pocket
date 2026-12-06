import type { WorkItem } from '../src/desktop'

export function currentExecutionChat(item: WorkItem, defaultHost?: string): { id: string; hostId: string; directory: string } | undefined
