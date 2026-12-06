export type WorkerReport = {
  outcome: 'completed' | 'blocked'
  summary: string
  checks: { criterion: string; criterionId?: string | null; evidence: string; evidenceRef?: string | null; passed: boolean }[]
  deliverables: { path: string; label?: string }[]
}

export function parseWorkerResult(output: unknown): WorkerReport | undefined
export function formatWorkerReport(report: WorkerReport): string
