import { taskCode } from './taskCodes'
import { useEffect, useState } from 'react'
import { errorText } from './components'
import { pocket, type HostProfile, type SshBoardDispatch, type WorkItem } from './desktop'

const labels = { sending: '待远端确认', active: '由远端接管', canceling: '正在撤回', canceled: '已撤回', complete: '已回收结果' }
const statuses: Record<string, string> = {
  backlog: '待规划', queued: '排队', claimed: '已领取', running: '执行中', done: '已完成',
  review: '待验收', failed: '执行失败', blocked: '已阻塞', canceled: '已取消',
}
const waits = { review: '等待前置验收', dependency: '等待前置交付', approved: '已验收，等待远端继续' }

export function SshBoardQueue({ workspaceId, items, hosts, onWork }: {
  workspaceId: string
  items: WorkItem[]
  hosts: HostProfile[]
  onWork: (id: string) => void
}) {
  const [ids, setIds] = useState<string[]>([])
  const [queues, setQueues] = useState<SshBoardDispatch[]>([])
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState('')
  useEffect(() => {
    let active = true
    const update = () => void pocket.listSshBoard({ workspaceId }).then((rows) => {
      if (active) setQueues(rows)
    }).catch((error) => { if (active) setFailure(errorText(error)) })
    update()
    const timer = window.setInterval(update, 4000)
    return () => { active = false; window.clearInterval(timer) }
  }, [workspaceId])
  async function submit(action: () => Promise<SshBoardDispatch[]>) {
    setBusy(true); setFailure('')
    try { setQueues(await action()); setIds([]) }
    catch (error) {
      setFailure(errorText(error))
      try { setQueues(await pocket.listSshBoard({ workspaceId })) } catch { /* The original operation error remains visible. */ }
    } finally { setBusy(false); setConfirm('') }
  }
  const candidates = items.filter((item) => !item.remoteBoard && !item.archivedAt && !item.trashedAt &&
    ['backlog', 'queued', 'claimed'].includes(item.status) && (!item.hostId || hosts.some((host) => host.id === item.hostId && !!host.alias)))
  const selected = ids.filter((id) => candidates.some((item) => item.id === id))
  return <section className="team-section">
    <h2>SSH 看板队列</h2>
    <p>移交同一台 Linux SSH 主机上的待办和未完成的前置卡。关闭 Pocket 后远端仍可继续执行。前置卡待验收时，下游会留在原批次，通过后自动继续。</p>
    <fieldset className="team-checks" style={{ maxHeight: 280, overflow: 'auto' }}>
      <legend>待移交的任务</legend>
      {candidates.length ? candidates.map((item) => <label key={item.id}>
        <input type="checkbox" disabled={busy || selected.length >= 30 && !selected.includes(item.id)}
          checked={selected.includes(item.id)} onChange={(event) => setIds((old) => event.target.checked ? [...old, item.id] : old.filter((id) => id !== item.id))} />
        {taskCode(item)} · {item.title}
      </label>) : <p className="quiet">暂无可选择的 SSH 待办。</p>}
    </fieldset>
    <button type="button" className="button primary compact" disabled={busy || !selected.length}
      onClick={() => void submit(() => pocket.sendSshBoard({ workspaceId, ids: selected }))}>移交 SSH 主机{selected.length ? ' · ' + selected.length : ''}</button>
    {failure && <p role="alert">{failure}</p>}
    <div className="team-list">{queues.map((queue) => <details className="team-runtime" key={queue.key} open={['sending', 'active', 'canceling'].includes(queue.status)}>
      <summary>{hosts.find((host) => host.id === queue.hostId)?.name || queue.hostId} · {labels[queue.status]} · {queue.cards.length} 张卡</summary>
      {queue.error && <p role="alert">{queue.error}</p>}
      <ul>{queue.cards.map((card) => <li key={card.id}>
        <button type="button" className="button text-button compact" onClick={() => onWork(card.id)}>
          {card.title}{card.waitingReason ? ' · ' + waits[card.waitingReason]
            : card.status ? ' · ' + statuses[card.status] : ''}
        </button>
        {!!card.waitingFor?.length && <ul>{card.waitingFor.map((id) => <li key={id}>
          <button type="button" className="button text-button compact" onClick={() => onWork(id)}>
            {queue.cards.find((entry) => entry.id === id)?.title || id}
          </button>
        </li>)}</ul>}
      </li>)}</ul>
      {['sending', 'active', 'canceling'].includes(queue.status) && (confirm === queue.key
        ? <button type="button" className="button danger compact" disabled={busy}
          onClick={() => void submit(() => pocket.cancelSshBoard({ workspaceId, key: queue.key }))}>确认撤回整批任务</button>
        : <button type="button" className="button secondary compact" disabled={busy} onClick={() => setConfirm(queue.key)}>撤回批次</button>)}
    </details>)}</div>
  </section>
}
