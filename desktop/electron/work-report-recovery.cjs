const { runSshScript } = require('../runtime/codex-transport.cjs')
const { validateSubmittedReport } = require('./work-acceptance.cjs')

const directory = '.local/state/codex-pocket/reports'
const maxBytes = 256 * 1024
const receiptIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const archivedFilename = /\]\(\s*<?(\/[^<>\r\n()]+\/(?:acceptance[-_]report|acceptance-submission)\.json)>?\s*\)/g

function remoteReportInstructions(receiptId) {
  return '交付前建立目录并将验收 JSON 原子写入 `$HOME/' + directory + '/' + receiptId + '.json`。Pocket 会读回文件。' +
    '字段为 outcome（completed 或 blocked）、summary、checks（每项含 criterion、criterionId、passed、evidence、evidenceRef）及 deliverables（每项含 path、label）。' +
    '引用验收原文和固定 ID。关键要求不满足时用 blocked。'
}

function reportSource(attempt) {
  if (receiptIdPattern.test(attempt?.reportReceiptId || '')) return { receiptId: attempt.reportReceiptId }
  if (attempt?.status !== 'succeeded' || !attempt.turnId || attempt.reportChannel !== 'tool') return
  const paths = new Set(Array.from((attempt.summary || '').matchAll(archivedFilename), ([, path]) => path))
  if (paths.size === 1) return { archive: paths.values().next().value }
}

function archivedReport(value, id) {
  if (value?.cardId !== id) throw new Error('归档报告属于其他任务。')
  if (value.report) return value.report
  if (!Array.isArray(value.acceptanceItems) ||
      value.acceptanceItems.some(entry => !['pass', 'fail'].includes(entry?.status) || !Array.isArray(entry.deliveryPaths))) return
  return {
    outcome: value.status,
    summary: value.summary,
    checks: value.acceptanceItems.map(entry => ({
      criterion: entry.text, criterionId: entry.id, passed: entry.status === 'pass',
      evidence: Array.isArray(entry.evidence) && entry.evidence.every(line => typeof line === 'string')
        ? entry.evidence.join('\n') : entry.evidence,
      evidenceRef: entry.deliveryPaths.find(path => typeof path === 'string' && path.trim()),
    })),
    deliverables: [...new Set(value.acceptanceItems.flatMap(entry => entry.deliveryPaths))].map(path => ({ path })),
  }
}

async function readAcceptanceReport(host, item, attempt, source, read = runSshScript) {
  const name = source.archive || source.receiptId
  if (!host.alias || typeof name !== 'string' || !name || Buffer.byteLength(name) > 4096 || /[\0\r\n]/.test(name)) return
  if (source.archive ? !name.startsWith('/') : !receiptIdPattern.test(name)) return
  // Both reads run as the same SSH user who executed the task. The generated
  // filename is bound to a single attempt, and archives must identify the card.
  const contents = await read(host.alias, [
    'file="$2"',
    'if [ "$1" = receipt ]; then file="$HOME/' + directory + '/$2.json"; fi',
    '[ -f "$file" ] || exit 0',
    'exec head -c "$3" < "$file"',
  ].join('\n'), [source.archive ? 'archive' : 'receipt', name, String(maxBytes + 1)],
  { timeout: 10_000, maxBuffer: maxBytes + 1 })
  if (!contents.length) return
  if (Buffer.byteLength(contents) > maxBytes) throw new Error('验收报告文件过大。')
  const value = JSON.parse(contents)
  return validateSubmittedReport(item, attempt, source.archive ? archivedReport(value, item.id) : value)
}

module.exports = { remoteReportInstructions, reportSource, readAcceptanceReport }
