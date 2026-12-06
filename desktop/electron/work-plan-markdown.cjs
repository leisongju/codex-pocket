'use strict'

const { maxTasks, workPlanScopeRules } = require('./work-planning.cjs')

const readablePlanFormat = [
  '会话的最终回复用正常 Markdown，不输出 JSON、数据代码块或隐藏标记。',
  '如果看板工具可以提交计划，先调用工具，再用自然语言概述方案。工具不可用时，用下面的 Markdown 结构写出完整方案，Pocket 会在本轮成功后读取任务。',
  '用二级标题写计划名称，每张卡用一个三级编号标题（例如「### 1. 修复渲染瓶颈」）。同一张卡的步骤用普通段落或列表，写清范围、输入和预期交付。最多 ' + maxTasks + ' 项。',
  '在每项任务下按需列出「负责人：姓名或 ID」「执行职责：职责」「验收：可核对标准」「依赖：任务编号或已有卡号」「优先级：低、中、高、紧急」「人工验收：是」。验收可包含缩进的子列表。没有依赖时可省略。',
  '已有卡片用「沿用卡片：#卡号」指定，沿用其当前负责人、交付与依赖。本次计划里的依赖写任务编号，例如 1、2；已有卡片加 # 或使用完整卡号，例如 #18。',
  '优先选择用户点名的负责人。',
].join('\n')
const readablePlanInstructions = [...workPlanScopeRules, readablePlanFormat].join('\n')

const taskHeading = /^\s{0,3}#{2,3}\s+(?:任务\s*)?(\d{1,2})[.、．:：)）]\s*(\S.*?)(?:\s+#+)?\s*$/
const planHeading = /^\s{0,3}#{1,2}\s+(\S.*?)(?:\s+#+)?\s*$/
const fieldPattern = /^[-*+]\s+(?:\*\*(?<bold>[^：:*]+)(?:\*\*\s*[:：]|[:：]\s*\*\*)|(?<plain>[^：:*]+)\s*[:：])\s*(?<value>.*)$/
const fields = new Map([
  ['负责人', 'agentId'], ['执行人', 'agentId'], ['执行职责', 'workerRole'], ['验收', 'acceptance'], ['验收标准', 'acceptance'],
  ['依赖', 'dependencies'], ['前置任务', 'dependencies'], ['优先级', 'priority'], ['人工验收', 'reviewRequired'],
  ['沿用卡片', 'existingCardId'],
])
const priorities = new Map([['无', 'none'], ['低', 'low'], ['中', 'normal'], ['高', 'high'], ['紧急', 'urgent']])
const noValue = /^(?:无(?:依赖)?|没有|独立|并行|none|n\/a|[-—])?[。.]?$/i

function cardLookup(cards, prefix) {
  const lookup = new Map()
  for (const { id, number } of cards) {
    for (const key of [id, 'card:' + id, '#' + number, prefix + '-' + number]) lookup.set(key.toLowerCase(), id)
  }
  return (token) => {
    const id = lookup.get(token.toLowerCase())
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
    else if (name === 'reviewRequired') result.reviewRequired = /^(?:是|需要|true)[。.]?$/i.test(value)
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

module.exports = { readablePlanFormat, readablePlanInstructions, readPlanningReply }
