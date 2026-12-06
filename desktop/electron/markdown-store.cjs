const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const FORMAT = 'codex-pocket-workflow/v1'
const TASK_MARKER = /^<!-- codex-pocket:task (\{.*\}) -->$/
const TASK_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/i

function assertId(value) {
  if (typeof value !== 'string' || !TASK_ID.test(value)) throw new Error('工作流或任务 ID 格式无效。')
}

function assertTitle(value) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) {
    throw new Error('工作流和任务标题应为一行文字。')
  }
}

function workflowMetadata({ id, hostId, directory, concurrency, createdAt, workspaceId, projectId, source, template }) {
  assertId(id)
  if (typeof hostId !== 'string' || !hostId || typeof directory !== 'string' ||
      !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8 || !Number.isFinite(createdAt)) {
    throw new Error('工作流的执行环境、目录、并行数或创建时间无效。')
  }
  if (workspaceId !== undefined) assertId(workspaceId)
  if (projectId !== undefined) assertId(projectId)
  if (source !== undefined && (typeof source?.hostId !== 'string' || !source.hostId ||
      typeof source.directory !== 'string' || (source.sessionId !== undefined && typeof source.sessionId !== 'string'))) {
    throw new Error('来源会话格式无效。')
  }
  return {
    id, hostId, directory, concurrency, createdAt, workspaceId, projectId, template: template === true || undefined,
    source: source && { hostId: source.hostId, directory: source.directory, sessionId: source.sessionId },
  }
}

function taskMetadata({ id, dependencies, position, status, agentId, hostId, directory, model, handoff, deliverables, execution, readOnly }) {
  assertId(id)
  if (!Array.isArray(dependencies)) throw new Error('任务依赖应为 ID 列表。')
  dependencies.forEach(assertId)
  if (position !== undefined && (!Number.isFinite(position?.x) || !Number.isFinite(position?.y))) {
    throw new Error('任务坐标无效。')
  }
  for (const setting of [agentId, hostId, directory, model]) {
    if (setting !== undefined && (typeof setting !== 'string' || !setting.trim() || /[\r\n\0]/.test(setting))) {
      throw new Error('任务的执行配置应为一行文字。')
    }
  }
  if (handoff !== undefined && handoff !== 'none' && handoff !== 'outputs') {
    throw new Error('任务的交接方式无效。')
  }
  if (execution !== undefined && execution !== 'codex' && execution !== 'manual') throw new Error('任务执行方式无效。')
  if (readOnly !== undefined && typeof readOnly !== 'boolean') throw new Error('任务的只读权限设置无效。')
  if (deliverables !== undefined && (!Array.isArray(deliverables) || deliverables.length > 20 ||
      deliverables.some((file) => typeof file !== 'string' || !file.trim() || file.length > 1024 || /[\r\n\0]/.test(file)))) {
    throw new Error('交付文件应为路径列表，每个任务最多 20 个。')
  }
  return {
    id,
    dependencies,
    position: position && { x: position.x, y: position.y },
    status: status === 'ready' || status === 'backlog' ? status : dependencies.length ? 'backlog' : 'ready',
    agentId, hostId, directory, model, handoff, deliverables, execution, readOnly,
  }
}

function markdownBlock(value) {
  if (typeof value !== 'string') throw new Error('Markdown 内容应为文字。')
  let width = 3
  for (const [ticks] of value.matchAll(/`{3,}/g)) width = Math.max(width, ticks.length + 1)
  const fence = '`'.repeat(width)
  return [fence + 'markdown', value, fence]
}

function formatWorkflow(workflow) {
  assertTitle(workflow.name)
  const metadata = { format: FORMAT, ...workflowMetadata(workflow) }
  const lines = ['---', JSON.stringify(metadata, null, 2), '---', '', '# ' + workflow.name]
  if (workflow.description !== undefined) lines.push('', ...markdownBlock(workflow.description))
  for (const task of workflow.tasks) {
    assertTitle(task.title)
    lines.push('', '<!-- codex-pocket:task ' + JSON.stringify(taskMetadata(task)) + ' -->',
      '## ' + task.title, '', ...markdownBlock(task.prompt))
  }
  return lines.join('\n') + '\n'
}

function parseWorkflow(source) {
  source = source.replace(/^\uFEFF/, '')
  const newline = source.startsWith('---\r\n') ? '\r\n' : '\n'
  const lines = source.split(newline)
  const frontmatterEnd = lines.indexOf('---', 1)
  if (lines[0] !== '---' || frontmatterEnd < 2) throw new Error('缺少工作流的 Markdown 文件头。')
  const metadata = JSON.parse(lines.slice(1, frontmatterEnd).join(newline))
  if (metadata?.format !== FORMAT) throw new Error('不支持此 Markdown 工作流格式。')

  let index = frontmatterEnd + 1
  function skipBlankLines() {
    while (index < lines.length && !lines[index].trim()) index += 1
  }
  function readTitle(prefix) {
    const line = lines[index++]
    if (!line?.startsWith(prefix)) throw new Error('缺少工作流或任务标题。')
    const title = line.slice(prefix.length)
    assertTitle(title)
    return title
  }
  function readBlock() {
    const fence = lines[index++]?.match(/^(`{3,})(?:markdown|md)?[ \t]*$/)?.[1]
    if (!fence) throw new Error('描述和指令应放在 Markdown 围栏中。')
    const start = index
    while (index < lines.length && lines[index].trimEnd() !== fence) index += 1
    if (index === lines.length) throw new Error('Markdown 围栏缺少结束行。')
    return lines.slice(start, index++).join(newline)
  }

  skipBlankLines()
  const name = readTitle('# ')
  skipBlankLines()
  let description
  if (lines[index]?.startsWith('```')) description = readBlock()
  skipBlankLines()
  const tasks = []
  while (index < lines.length) {
    const marker = lines[index++].trim().match(TASK_MARKER)
    if (!marker) throw new Error('缺少任务元数据，请保留标题上方的 codex-pocket:task 注释。')
    const task = taskMetadata(JSON.parse(marker[1]))
    skipBlankLines()
    const title = readTitle('## ')
    skipBlankLines()
    const prompt = readBlock()
    tasks.push({ ...task, title, prompt })
    skipBlankLines()
  }
  return { ...workflowMetadata(metadata), name, description, tasks }
}

function readSource(filePath) {
  try {
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile()) throw new Error('工作流路径应为普通 Markdown 文件。')
    return fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

function createMarkdownWorkflowStore(directory) {
  let revisions = new Map()

  function filePath(id) {
    assertId(id)
    return path.join(directory, id + '.md')
  }

  function load() {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.name.endsWith('.md'))
    const workflows = []
    const errors = []
    const current = new Map()
    for (const entry of entries) {
      try {
        const filename = path.join(directory, entry.name)
        const source = readSource(filename)
        if (source === undefined) continue
        const workflow = parseWorkflow(source)
        if (filename !== filePath(workflow.id)) throw new Error('文件名应与工作流 ID 一致。')
        workflows.push(workflow)
        current.set(workflow.id, source)
      } catch (error) {
        errors.push({ filename: entry.name, message: error.message })
      }
    }
    revisions = current
    workflows.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    return { workflows, errors, hasFiles: entries.length > 0 }
  }

  function assertUnchanged(id, filename) {
    const original = readSource(filename)
    if (original !== revisions.get(id)) {
      throw new Error('Markdown 文件已在应用外更新，请重新加载工作流后再编辑。')
    }
    return original
  }

  function save(workflow) {
    const filename = filePath(workflow.id)
    const source = formatWorkflow(workflow)
    if (assertUnchanged(workflow.id, filename) === source) return filename
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const temporary = path.join(directory, '.' + randomUUID() + '.tmp')
    try {
      fs.writeFileSync(temporary, source, { flag: 'wx', mode: 0o600 })
      assertUnchanged(workflow.id, filename)
      fs.renameSync(temporary, filename)
    } finally {
      fs.rmSync(temporary, { force: true })
    }
    revisions.set(workflow.id, source)
    return filename
  }

  function remove(id) {
    const filename = filePath(id)
    if (assertUnchanged(id, filename) === undefined) return false
    fs.unlinkSync(filename)
    revisions.delete(id)
    return true
  }

  return { directory, filePath, load, save, remove }
}

module.exports = { createMarkdownWorkflowStore, formatWorkflow, parseWorkflow }
