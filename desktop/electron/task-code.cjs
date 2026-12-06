const path = require('node:path')

function taskCode(task, prefix = 'CP') {
  return task.taskCode || prefix + '-' + task.number
}

function taskMatchesCode(task, value, prefix) {
  const key = String(value || '').normalize('NFKC').trim().replace(/^#/, '').toUpperCase()
  return key === taskCode(task, prefix).toUpperCase() || key === task.legacyTaskCode?.toUpperCase() || key === String(task.number)
}

function directorySeries(hostId, directory, hosts) {
  const host = hosts.find(entry => entry.id === hostId)
  const paths = host?.alias ? path.posix : path
  if (!directory || !paths.isAbsolute(directory)) return null
  const normalized = paths.resolve(directory)
  const name = paths.basename(normalized)
  if (!name || normalized === host?.cwd) return null
  return { key: JSON.stringify(['directory', hostId || 'local', normalized]), name }
}

function taskSeries(item, team, projectForDirectory, hosts) {
  const projectId = item.projectId || (item.directory && projectForDirectory?.(item))
  const project = projectId && team.projects.find(entry => entry.id === projectId && entry.workspaceId === item.workspaceId)
  if (project) return { key: JSON.stringify(['project', project.id]), name: project.name,
    previous: [project, ...(project.environments || [])].flatMap(({ hostId, directory }) => {
      const scope = directorySeries(hostId, directory, hosts)
      return scope ? [scope.key] : []
    }) }
  return directorySeries(item.hostId, item.directory, hosts)
}

function availablePrefix(name, taken) {
  const words = String(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toUpperCase().match(/[A-Z]+/g) || []
  const initials = words.map(word => word[0]).join('')
  const preferred = (initials.length >= 2 ? initials : words[0] || 'WK').slice(0, 3).padEnd(2, 'K')
  if (!taken.has(preferred)) return preferred
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  for (const letter of alphabet) {
    const result = preferred.slice(0, 2) + letter
    if (!taken.has(result)) return result
  }
  for (const a of alphabet) for (const b of alphabet) for (const c of alphabet) {
    const result = a + b + c
    if (!taken.has(result)) return result
  }
  throw new Error('此工作区已用完可分配的任务前缀。')
}

function createTaskCodeAllocator(items, team, projectForDirectory, hosts) {
  const workspaces = new Map()
  const getSeries = item => taskSeries(item, team, projectForDirectory, hosts)
  function area(id) {
    if (!workspaces.has(id)) {
      const prefix = team.workspaces.find(scope => scope.id === id)?.taskPrefix || 'CP'
      workspaces.set(id, { prefix, reserved: new Set([prefix]), series: new Map(), lastByPrefix: new Map() })
    }
    return workspaces.get(id)
  }
  function register(item) {
    if (!item.taskCode) return
    const workspace = area(item.workspaceId)
    const [prefix, number] = item.taskCode.split('-')
    workspace.reserved.add(prefix)
    workspace.lastByPrefix.set(prefix, Math.max(Number(number), workspace.lastByPrefix.get(prefix) || 0))
    if (!item.numberSeries) return
    if (!workspace.series.has(item.numberSeries)) workspace.series.set(item.numberSeries, { prefix, global: item.globalTaskNumber === true })
  }
  for (const item of items) register(item)

  return (item, legacy = false, defaultSeries) => {
    if (item.taskCode) return item
    const workspace = area(item.workspaceId)
    const scope = getSeries(item)
    const legacyCode = workspace.prefix + '-' + item.number
    if (!scope) return { ...item, taskCode: legacyCode }
    let series = workspace.series.get(scope.key) || scope.previous?.map(key => workspace.series.get(key)).find(Boolean)
    if (!series) {
      const global = scope.key === defaultSeries
      series = { prefix: global ? workspace.prefix : availablePrefix(scope.name, workspace.reserved), global }
    }
    const code = series.prefix + '-' + (series.global ? item.number : (workspace.lastByPrefix.get(series.prefix) || 0) + 1)
    const numbered = { ...item, taskCode: code, numberSeries: scope.key,
      ...(series.global && { globalTaskNumber: true }), ...(legacy && code !== legacyCode && { legacyTaskCode: legacyCode }) }
    register(numbered)
    return numbered
  }
}

module.exports = { taskCode, taskMatchesCode, taskSeries, createTaskCodeAllocator }
