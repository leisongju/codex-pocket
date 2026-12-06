import { taskCode } from './taskCodes'
import { useState } from 'react'
import { errorText } from './components'
import { pocket, type HostProfile, type TeamRun, type WorkItem } from './desktop'

function errorGroup(message: string) {
  if (/\b401\b|unauthorized|authentication|oauth|登录|鉴权|认证/i.test(message)) return '账户认证'
  if (/\b429\b|rate.limit|quota|usage limit|限额|额度/i.test(message)) return '账户限额'
  if (/timeout|timed out|超时/i.test(message)) return '超时'
  if (/ssh|connection|offline|disconnect|离线|断线|网络|连接/i.test(message)) return '主机与连接'
  if (/worktree|directory|working dir|permission|文件|目录|权限/i.test(message)) return '工作目录与权限'
  return '其他执行错误'
}

export function TeamOperations({ items, runs, hosts, onWork, onSession }: {
  items: WorkItem[]
  runs: TeamRun[]
  hosts: HostProfile[]
  onWork: (id: string) => void
  onSession: (run: { sessionId: string; hostId: string; directory?: string }) => void
}) {
  const [hostId, setHostId] = useState('')
  const [group, setGroup] = useState('')
  const [inspections, setInspections] = useState<Record<string, { exists?: boolean; dirty?: boolean; directory?: string; branch?: string; failure?: string; busy?: boolean }>>({})
  const [confirm, setConfirm] = useState('')
  const errors = new Map<string, { id: string; message: string; hostId?: string; task?: WorkItem; title: string; sessionId?: string; directory?: string }>()
  for (const item of items) {
    for (const attempt of item.attempts || []) if (attempt.error) errors.set(attempt.id, {
      id: attempt.id, message: attempt.error, hostId: attempt.hostId, task: item, title: item.title, sessionId: attempt.sessionId, directory: attempt.directory,
    })
    if (item.error && ![...errors.values()].some((entry) => entry.task?.id === item.id && entry.message === item.error)) {
      errors.set(item.runId || item.id, { id: item.runId || item.id, message: item.error, hostId: item.sessionHostId || item.hostId, task: item, title: item.title })
    }
  }
  for (const run of runs) if (run.error && !errors.has(run.id)) errors.set(run.id, { id: run.id, message: run.error,
    hostId: run.hostId, task: items.find((item) => item.id === run.workId), title: run.title || 'Codex 运行', sessionId: run.sessionId, directory: run.directory })
  const groups = new Map<string, number>()
  for (const row of errors.values()) {
    if (hostId && row.hostId !== hostId) continue
    const key = errorGroup(row.message)
    groups.set(key, (groups.get(key) || 0) + 1)
  }
  async function inspect(item: WorkItem, remove = false) {
    setInspections((old) => ({ ...old, [item.id]: { ...old[item.id], busy: true } }))
    try {
      const result = await pocket.manageWorktree({ id: item.id, remove })
      setInspections((old) => ({ ...old, [item.id]: result }))
    } catch (error) {
      setInspections((old) => ({ ...old, [item.id]: { ...old[item.id], busy: false, failure: errorText(error) } }))
    } finally { setConfirm('') }
  }

  return <section className="team-section">
    <h2>独立工作目录</h2>
    <div className="team-list">
      {items.filter((item) => item.isolate).map((item) => {
        const check = inspections[item.id]
        return <div className="team-runtime" key={item.id}>
          <button type="button" className="button text-button" onClick={() => onWork(item.id)}>{taskCode(item)} · {item.title}</button>
          <p>{check?.busy ? '正在检查…' : check?.exists ? [check.branch, check.directory, check.dirty ? '有未提交改动' : '工作区干净'].join(' · ') :
            check?.exists === false ? '当前没有已登记的工作目录。' : [item.hostId, 'pocket/task-' + item.id].filter(Boolean).join(' · ')}</p>
          {check?.failure && <p role="alert">{check.failure}</p>}
          <div className="team-toolbar-actions">
            <button type="button" className="button secondary compact" disabled={check?.busy} onClick={() => void inspect(item)}>检查</button>
            {check?.exists && !check.dirty && !['running', 'queued'].includes(item.status) && (confirm === item.id
              ? <button type="button" className="button danger compact" disabled={check.busy} onClick={() => void inspect(item, true)}>确认清理工作目录</button>
              : <button type="button" className="button secondary compact" onClick={() => setConfirm(item.id)}>清理</button>)}
          </div>
        </div>
      })}
      {!items.some((item) => item.isolate) && <p className="quiet">暂无使用独立 Git 工作目录的任务。</p>}
    </div>
    <h2>执行错误</h2>
    <div className="team-toolbar-actions">
      <label>执行环境<select value={hostId} onChange={(event) => { setHostId(event.target.value); setGroup('') }}><option value="">全部</option>
        {hosts.map((host) => <option key={host.id} value={host.id}>{host.name}</option>)}</select></label>
      <label>错误类型<select value={group} onChange={(event) => setGroup(event.target.value)}><option value="">全部</option>
        {[...groups].map(([label, count]) => <option key={label} value={label}>{label} · {count}</option>)}</select></label>
    </div>
    <div className="team-list">
      {[...errors.values()].filter((entry) => (!hostId || hostId === entry.hostId) && (!group || group === errorGroup(entry.message))).map((entry) =>
        <div className="team-runtime" key={entry.id}>
          <strong>{entry.task ? taskCode(entry.task) + ' · ' : ''}{entry.title}</strong>
          <p>{errorGroup(entry.message)} · {hosts.find((host) => host.id === entry.hostId)?.name || entry.hostId || '环境未知'}</p>
          <p>{entry.message}</p>
          {entry.task && <button type="button" className="button secondary compact" onClick={() => onWork(entry.task!.id)}>打开任务</button>}
          {entry.sessionId && entry.hostId && <button type="button" className="button secondary compact"
            onClick={() => onSession({ sessionId: entry.sessionId!, hostId: entry.hostId!, directory: entry.directory })}>查看会话</button>}
        </div>)}
      {!groups.size && <p className="quiet">暂无执行错误。</p>}
    </div>
  </section>
}
