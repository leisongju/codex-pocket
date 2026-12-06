import { formatWorkerReport, parseWorkerResult } from '../runtime/work-report.cjs'
import type { WorkData } from './desktop'

export function workReportSessionKey(host: string, sessionId: string) {
  return JSON.stringify([host, sessionId])
}

export function workReportIndex(work?: WorkData) {
  const sessions = new Map<string, Set<string>>()
  for (const card of [...(work?.items || []), ...(work?.archived || [])]) {
    for (const attempt of card.attempts || []) {
      if (!(attempt.structuredReport || attempt.report) || !attempt.turnId || !attempt.sessionId) continue
      const host = attempt.hostId || (card.sessionId === attempt.sessionId ? card.sessionHostId : undefined) || card.hostId || 'local'
      const key = workReportSessionKey(host, attempt.sessionId)
      const turns = sessions.get(key)
      if (turns) turns.add(attempt.turnId)
      else sessions.set(key, new Set([attempt.turnId]))
    }
  }
  return sessions
}

export function taskReportText(message: { role: string; phase?: string | null; text: string; streaming?: boolean }, structuredReport: boolean) {
  if (!structuredReport || message.role !== 'assistant' ||
      message.phase && message.phase !== 'final_answer' && message.phase !== 'finalAnswer') return message.text
  if (!message.text.trimStart().startsWith('{')) return message.text
  if (message.streaming) return '正在生成任务报告…'
  const report = parseWorkerResult(message.text)
  return report ? formatWorkerReport(report) : message.text
}
