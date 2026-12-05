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
    ...rules.filter(rule => (rule.workspaceId || 'personal') === workspaceId && rule.kind === 'wake' && rule.enabled).map(rule => ({
      type: 'rule', key: 'r:' + rule.id, title: rule.name, owner: rule.agentId || rule.squadId || '', source: '规则唤醒',
      detail: (rule.nextRunAt ?? rule.nextAt) != null ? new Date(rule.nextRunAt ?? rule.nextAt ?? 0).toLocaleString() : '等待触发条件', open: () => edit(rule),
      pause: () => pocket.saveAutomation({ ...rule, enabled: false }),
    })),
    ...work.items.filter(item => item.workspaceId === workspaceId && item.status === 'queued' && item.dispatchRequestedAt).map(item => ({
      type: 'card', key: 'c:' + item.id, title: item.title, owner: item.assignee?.id || '', source: item.parentId ? '子任务接力' : item.dependencies?.length ? '依赖放行' : '看板派发',
      detail: item.queueReason || (item.dependencies?.length ? '等待前置任务及执行席位' : '等待执行席位'), open: () => openCard?.(item.id),
      pause: () => pocket.withdrawWorkItem(item.id),
    })),
  ]
  const matches = (row: typeof rows[number], selectedOwner: string, selectedSource: string) =>
    (!selectedOwner || row.owner === selectedOwner) && (!selectedSource || row.source === selectedSource)
  const visible = rows.filter((row) => matches(row, owner, source))
  const targets = visible.filter((row) => selected.includes(row.key))
  const ruleCount = targets.filter((row) => row.type === 'rule').length
  const cardCount = targets.length - ruleCount
  const sources = new Set(rows.map((row) => row.source))
  const owners = new Set(rows.map((row) => row.owner).filter(Boolean))
  if (source) sources.add(source)
  if (owner) owners.add(owner)
  const actionLabel = [
    ruleCount ? '暂停 ' + ruleCount + ' 条规则' : '',
    cardCount ? '撤回 ' + cardCount + ' 项派发' : '',
  ].filter(Boolean).join('，')

  function filter(selectedOwner: string, selectedSource: string) {
    setOwner(selectedOwner)
    setSource(selectedSource)
    const remaining = new Set(rows.filter((row) => matches(row, selectedOwner, selectedSource)).map(({ key }) => key))
    select((keys) => keys.filter((key) => remaining.has(key)))
  }

  async function pause() {
    if (busy || !targets.length) return
    setBusy(true)
    const failed = new Map<string, string>()
    try {
      for (const row of targets) {
        try { await row.pause() }
        catch (error) { failed.set(row.key, row.title + ' · ' + errorText(error)) }
      }
      select([...failed.keys()])
      const outcome = '已处理 ' + (targets.length - failed.size) + '/' + targets.length + ' 项。'
      notify(outcome + (failed.size ? '失败：' + [...failed.values()].join('、') : ''))
    } finally { setBusy(false) }
  }

  return <section className="automation-runs"><div className="automation-toolbar">
    <select aria-label="唤醒来源" value={source} disabled={busy} onChange={(event) => filter(owner, event.target.value)}><option value="">全部来源</option>{[...sources].map((name) => <option key={name}>{name}</option>)}</select>
    <select aria-label="唤醒负责人" value={owner} disabled={busy} onChange={(event) => filter(event.target.value, source)}><option value="">全部负责人</option>{[...owners].map((id) => <option key={id} value={id}>{names.get(id) || id}</option>)}</select>
    <button type="button" className="button secondary compact" disabled={busy || !visible.length} onClick={() => select(visible.map(({ key }) => key))}>全选</button>
    <button type="button" className="button secondary compact" disabled={busy || !targets.length} onClick={() => select([])}>取消选择</button>
    <button type="button" className="button secondary compact" disabled={!targets.length || busy} onClick={() => void pause()}>{actionLabel || '暂停或撤回'}</button>
  </div>{visible.map((row) => <div className="automation-row" key={row.key}>
    <label><input type="checkbox" aria-label={'选择 ' + row.title} disabled={busy} checked={selected.includes(row.key)} onChange={(event) => select((keys) => event.target.checked ? [...keys, row.key] : keys.filter((key) => key !== row.key))} /> {row.source}</label>
    <button type="button" className="button secondary compact" onClick={row.open}>{row.title}</button><span>{names.get(row.owner) || 'Codex'}</span><span>{row.detail}</span>
  </div>)}{!visible.length && <p className="center-state">没有符合条件的待唤醒项目</p>}</section>
}
