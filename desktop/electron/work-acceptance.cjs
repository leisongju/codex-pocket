'use strict'

const { createHash } = require('node:crypto')
const { parseWorkerResult } = require('../runtime/work-report.cjs')

const checkMarker = /^(?:[-*+]\s+|\d+[.)、]\s*)/
const checkText = (text) => text.trim().replace(checkMarker, '').replace(/^\[[ xX]\]\s*/, '')
const checkKey = (text) => checkText(text).replace(/[。.!！?？;；]+$/, '').replace(/\s+/g, '').toLowerCase()
const legacyReportInstructions = '请按本卡交付，核对输入和前置成果。使用结构化报告记录结论、产物及证据。每项验收要求分别填写一条检查，逐字引用条目，填写 criterionId、证据及 evidenceRef。通过项应提供具体可复核的位置或检查命令。关键检查仍失败或无法继续时报告 blocked，说明阻塞和已尝试的恢复。'
const workerReportInstructions = '用 submit_report 提交验收条目原文、ID、证据出处和交付路径。关键要求不满足时报告 blocked。'

function acceptanceReferences(criteria, acceptance) {
  if (!criteria.length) return acceptance ? '验收要求\n' + acceptance : ''
  const known = new Set(criteria.map(({ key }) => key))
  const notes = (acceptance || '').split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !known.has(checkKey(line)))
  return [...notes, '验收条目与固定 ID', ...criteria.map(({ id, criterion }) => id + ' · ' + criterion)].join('\n')
}

function continuationReportInstructions(criteria, acceptance, submission = workerReportInstructions) {
  return [submission, acceptanceReferences(criteria, acceptance)].filter(Boolean).join('\n\n')
}

function acceptanceCriteria(acceptance) {
  if (!acceptance) return []
  const lines = acceptance.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
  const list = lines.filter((line) => checkMarker.test(line))
  const criteria = new Map()
  for (const line of list.length ? list : lines) {
    const key = checkKey(line)
    if (key && !criteria.has(key)) {
      const id = 'acceptance-' + createHash('sha256').update(key).digest('hex').slice(0, 16)
      criteria.set(key, { id, key, criterion: checkText(line) })
    }
  }
  return [...criteria.values()]
}

function coversAcceptance(report, acceptance) {
  if (!acceptance) return true
  const required = acceptanceCriteria(acceptance)
  return !!required.length && required.every(({ id, key }) => report?.checks.some((check) =>
    check.passed && check.evidence.trim() && checkKey(check.criterion) === key &&
    (!Object.hasOwn(check, 'criterionId') || check.criterionId === id && !!check.evidenceRef?.trim())))
}

function validateSubmittedReport(item, attempt, rawReport) {
  const report = parseWorkerResult(rawReport)
  if (!report || Buffer.byteLength(JSON.stringify(report)) > 256 * 1024) throw new Error('请填写有效的验收项、证据和交付路径。')
  const acceptance = attempt.acceptanceAtStart ?? item.acceptance
  const criteria = acceptanceCriteria(acceptance)
  const ids = new Set(criteria.map(({ id }) => id))
  if (report.checks.some((check) => check.criterionId && !ids.has(check.criterionId))) throw new Error('验收项已变化，请按本轮验收条目填写。')
  // A passing receipt must carry both IDs and evidence. Legacy history uses
  // the compatible parser at settlement, never this receipt intake.
  if (report.outcome === 'completed' && criteria.length && report.checks.every(({ passed }) => passed) &&
      (!coversAcceptance(report, acceptance) || !criteria.every(({ id }) =>
        report.checks.some((check) => check.criterionId === id && check.evidenceRef?.trim() && check.passed)))) {
    throw new Error('请逐项填写对应的验收 ID 和可复核的证据出处。')
  }
  return report
}

function storeSubmittedReport(work, item, attempt, rawReport) {
  if (!attempt || attempt.status !== 'running' || attempt.reportChannel !== 'tool') throw new Error('当前轮次未接受看板验收报告。')
  const report = validateSubmittedReport(item, attempt, rawReport)
  work.save({ id: item.id, attempts: item.attempts.map((row) => row.id === attempt.id ? { ...row, submittedReport: report } : row) }, true)
  return { received: true }
}

module.exports = { acceptanceCriteria, acceptanceReferences, continuationReportInstructions, coversAcceptance, workerReportInstructions,
  legacyReportInstructions, storeSubmittedReport, validateSubmittedReport }
