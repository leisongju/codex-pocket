'use strict'

const { createHash } = require('node:crypto')

const checkMarker = /^(?:[-*+]\s+|\d+[.)、]\s*)/
const checkText = (text) => text.trim().replace(checkMarker, '').replace(/^\[[ xX]\]\s*/, '')
const checkKey = (text) => checkText(text).replace(/[。.!！?？;；]+$/, '').replace(/\s+/g, '').toLowerCase()
const workerReportInstructions = '请按本卡交付，核对输入和前置成果。使用结构化报告记录结论、产物及证据。每项验收要求分别填写一条检查，逐字引用条目，填写 criterionId、证据及 evidenceRef。通过项应提供具体可复核的位置或检查命令。关键检查仍失败或无法继续时报告 blocked，说明阻塞和已尝试的恢复。'

function acceptanceReferences(criteria) {
  return criteria.length ? '验收条目与固定 ID\n' + criteria.map(({ id, criterion }) => id + ' · ' + criterion).join('\n') : ''
}

function continuationReportInstructions(criteria) {
  return ['按用户本轮补充的要求继续当前任务卡，并重新核对受影响的验收结果。', workerReportInstructions, acceptanceReferences(criteria)].filter(Boolean).join('\n\n')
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

module.exports = { acceptanceCriteria, acceptanceReferences, continuationReportInstructions, coversAcceptance, workerReportInstructions }
