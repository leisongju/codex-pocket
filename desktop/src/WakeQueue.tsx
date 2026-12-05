import { useState } from 'react'
import { pocket } from './desktop'
import type { AutomationDefinition, TeamData, WorkData } from './desktop'
import { errorText } from './components'

interface Props {
  rules: AutomationDefinition[]
  team: TeamData
  work: WorkData
  workspaceId: string
  openCard?: (id: string) => void
  edit: (rule: AutomationDefinition) => void
  notify: (message: string) => void
}

export function WakeQueue({ rules, team, work, workspaceId, openCard, edit, notify }: Props) {
  const [source, setSource] = useState('')
  const [owner, setOwner] = useState('')
  const [selected, select] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const names = new Map([...team.agents, ...team.squads, ...team.members].map(entry => [entry.id, entry.name]))
  const rows = [
    ...rules.filter(rule => rule.workspaceId === workspaceId && rule.kind === 'wake' && rule.enabled).map(rule => ({
      key: 'r:' + rule.id, title: rule.name, owner: rule.agentId || rule.squadId || '', source: '规则唤醒',
      detail: rule.nextRunAt ? new Date(rule.nextRunAt).toLocaleString() : '等待触发条件', open: () => edit(rule),
      pause: () => pocket.saveAutomation({ ...rule, enabled: false }),
    })),
    ...work.items.filter(item => item.workspaceId === workspaceId && item.status === 'queued' && item.dispatchRequestedAt).map(item => ({
      key: 'c:' + item.id, title: item.title, owner: item.assignee?.id || '', source: item.parentId ? '子任务接力' : item.dependencies?.length ? '依赖放行' : '看板派发',
      detail: item.queueReason || (item.dependencies?.length ? '等待前置任务及执行席位' : '等待执行席位'), open: () => openCard?.(item.id),
      pause: () => pocket.withdrawWorkItem(item.id),
    })),
  ]
  const visible = rows.filter(row => (!owner || row.owner === owner) && (!source || row.source === source))
  const targets = visible.filter(row => selected.includes(row.key))
  async function pause() {
    setBusy(true)
    const failed: string[] = []
    try {
      for (const row of targets) try { await row.pause() } catch (error) { failed.push(row.title + ' · ' + errorText(error)) }
      select([])
      notify(failed.length ? failed.join('；') : '所选规则已暂停，等待派发的任务已撤回。')
    } finally { setBusy(false) }
  }
  return <section className="automation-runs"><div className="automation-toolbar">
    <select aria-label="唤醒来源" value={source} onChange={e => setSource(e.target.value)}><option value="">全部来源</option>{[...new Set(rows.map(r => r.source))].map(s => <option key={s}>{s}</option>)}</select>
    <select aria-label="唤醒负责人" value={owner} onChange={e => setOwner(e.target.value)}><option value="">全部负责人</option>{[...new Set(rows.map(r => r.owner).filter(Boolean))].map(id => <option key={id} value={id}>{names.get(id) || id}</option>)}</select>
    <button type="button" className="button secondary compact" onClick={() => select(visible.map(row => row.key))}>全选</button>
    <button type="button" className="button secondary compact" disabled={!targets.length || busy} onClick={() => void pause()}>暂停所选（{targets.length}）</button>
  </div>{visible.map(row => <div className="automation-row" key={row.key}>
    <label><input type="checkbox" aria-label={'选择 ' + row.title} checked={selected.includes(row.key)} onChange={e => select(old => e.target.checked ? [...old, row.key] : old.filter(id => id !== row.key))} /> {row.source}</label>
    <button type="button" className="button secondary compact" onClick={row.open}>{row.title}</button><span>{names.get(row.owner) || 'Codex'}</span><span>{row.detail}</span>
  </div>)}{!visible.length && <p className="center-state">没有符合条件的待唤醒项目</p>}</section>
}
