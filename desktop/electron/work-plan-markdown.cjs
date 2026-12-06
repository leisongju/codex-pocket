'use strict'

const { maxTasks } = require('./work-planning.cjs')
const { taskCode } = require('./task-code.cjs')

const readablePlanFormat = [
  '每张卡用「### 1. 标题」及正文，最多 ' + maxTasks + ' 项。',
  '字段用列表：负责人、执行职责、验收、依赖、优先级、人工验收、只读、沿用卡片、继承 Agent 会话。依赖填本批编号或已有 #卡号，沿用卡片填 #卡号。',
].join('\n')

const taskHeading = /^\s{0,3}#{2,3}\s+(?:任务\s*)?(\d{1,2})[.、．:：)）]\s*(\S.*?)(?:\s+#+)?\s*$/
const planHeading = /^\s{0,3}#{1,2}\s+(\S.*?)(?:\s+#+)?\s*$/
const fieldPattern = /^[-*+]\s+(?:\*\*(?<bold>[^：:*]+)(?:\*\*\s*[:：]|[:：]\s*\*\*)|(?<plain>[^：:*]+)\s*[:：])\s*(?<value>.*)$/
const fields = new Map([
  ['负责人', 'agentId'], ['执行人', 'agentId'], ['执行职责', 'workerRole'], ['验收', 'acceptance'], ['验收标准', 'acceptance'],
  ['依赖', 'dependencies'], ['前置任务', 'dependencies'], ['优先级', 'priority'], ['人工验收', 'reviewRequired'], ['只读', 'readOnly'],
  ['沿用卡片', 'existingCardId'],
  ['继承 Agent 会话', 'continueAgentChat'],
])
const priorities = new Map([['无', 'none'], ['低', 'low'], ['中', 'normal'], ['高', 'high'], ['紧急', 'urgent']])
const noValue = /^(?:无(?:依赖)?|没有|独立|并行|none|n\/a|[-—])?[。.]?$/i

function cardLookup(cards, prefix) {
  const lookup = new Map()
  for (const card of cards) {
    for (const key of [card.id, 'card:' + card.id, '#' + card.number, taskCode(card, prefix), card.legacyTaskCode].filter(Boolean)) {
      lookup.set(key.toLowerCase(), card.id)
    }
  }
  return (token) => {
    const value = token.toLowerCase()
    const id = lookup.get(value) || lookup.get(value.replace(/^#/, ''))
    if (!id) throw new Error('当前范围内找不到卡片 ' + token + '。请用看板上的完整卡号。')
    return id
  }
}

function unmark(value) {
  return value.trim().replace(/^(`|\*\*)(.*?)\1$/, '$2').trim()
}

function taskRecord({ id, title, lines }, resolveCard) {
  const result = { id, title, dependencies: [] }
  const description = []
  const seen = new Set()
  let annotation
  for (const { line, markdown } of lines) {
    const field = markdown && fieldPattern.exec(line.trimStart())?.groups
    const label = field && (field.bold || field.plain).trim()
    const name = label && fields.get(label)
    const nested = /^[ \t]{2,}\S/.test(line)
    if (!name || nested) {
      if (annotation === 'acceptance' && nested) result.acceptance += '\n' + line.trim()
      else {
        if (line.trim()) annotation = undefined
        description.push(line)
      }
      continue
    }
    if (seen.has(name)) throw new Error('任务「' + title + '」的' + label + '重复。')
    seen.add(name)
    annotation = name
    const value = unmark(field.value)
    if (name === 'dependencies') {
      if (!noValue.test(value)) result.dependencies = value.normalize('NFKC').replace(/[。.]$/, '')
        .split(/[,，、;；/\s]+/u).filter(Boolean).map((token) => {
          token = unmark(token)
          if (/^\d{1,2}$/.test(token)) return String(Number(token))
          return 'card:' + resolveCard(token)
        })
    } else if (name === 'existingCardId') {
      if (!noValue.test(value)) result.existingCardId = resolveCard(value.normalize('NFKC').replace(/[。.]$/, ''))
    } else if (name === 'priority') result.priority = priorities.get(value.replace(/优先级$/, '')) || value
    else if (name === 'reviewRequired' || name === 'readOnly' || name === 'continueAgentChat') result[name] = /^(?:是|需要|true)[。.]?$/i.test(value)
    else if (name !== 'agentId' || !noValue.test(value)) result[name] = value
  }
  return { ...result, description: description.join('\n').trim() }
}

function readPlanningReply(output, cards = [], prefix = 'TASK') {
  if (typeof output !== 'string') return output
  if (Buffer.byteLength(output) > 512 * 1024) throw new Error('Codex 回复的方案过长。')
  // Executions started before this format change may still return a plan object.
  const text = output.trim()
  if (/^\{|^```json(?:\s|$)/i.test(text)) return output
  let fence
  let title
  const summary = []
  const sections = []
  for (const line of text.split(/\r?\n/)) {
    const boundary = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (boundary) {
      if (!fence) fence = boundary[1]
      else if (boundary[1][0] === fence[0] && boundary[1].length >= fence.length && !boundary[2].trim()) fence = undefined
    }
    const markdown = !fence && !boundary
    const task = markdown && taskHeading.exec(line)
    if (task) {
      if (sections.length >= maxTasks) throw new Error('任务计划最多包含 ' + maxTasks + ' 项。')
      sections.push({ id: String(Number(task[1])), title: unmark(task[2]), lines: [] })
    } else if (sections.length) sections.at(-1).lines.push({ line, markdown })
    else {
      const heading = !title && markdown && planHeading.exec(line)
      if (heading) title = unmark(heading[1])
      else summary.push(line)
    }
  }
  if (!sections.length) throw new Error('Codex 尚未提交可建卡的计划。请重新规划，并用编号标题列出各项。')
  const lookup = cardLookup(cards, prefix)
  return { title: title || '任务计划', summary: summary.join('\n').trim(), tasks: sections.map((section) => taskRecord(section, lookup)) }
}

module.exports = { readablePlanFormat, readPlanningReply }
