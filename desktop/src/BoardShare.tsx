import { useState } from 'react'
import { Dialog, errorText } from './components'
import { pocket, type HostProfile, type LocalProject } from './desktop'

export function BoardShare({ project, hosts, close }: { project: LocalProject; hosts: HostProfile[]; close: () => void }) {
  const destinations = [project, ...(project.environments || [])].flatMap((environment, index) => {
    const host = hosts.find(({ id }) => id === environment.hostId)
    return host?.alias && environment.directory.startsWith('/')
      ? [{ key: index ? 'alt:' + (index - 1) : 'main', label: host.name + ' · ' + environment.directory }] : []
  })
  const [destination, setDestination] = useState(destinations[0]?.key || '')
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const [saved, setSaved] = useState('')

  return <Dialog title="共享手机只读看板" onClose={() => { if (!saving) close() }}>
    <form className="form-stack" onSubmit={async (event) => {
      event.preventDefault()
      setSaving(true)
      setFailure('')
      try {
        const file = await pocket.shareMobileBoard({ id: project.id, location: destination })
        setSaved(file.absolute)
      } catch (error) { setFailure(errorText(error)) }
      finally { setSaving(false) }
    }}>
      {saved ? <p role="status">已保存到 <code>{saved}</code>。在手机连接同一 SSH 主机，打开「项目看板」并选择该项目目录。</p> :
        <p>将可见任务的标题、状态和描述写入所选 SSH 目录。相同主机的执行会话可从手机打开。之后需要再次共享才能更新快照。</p>}
      {!saved && destinations.length > 0 && <label>SSH 项目目录<select value={destination} disabled={saving} onChange={(event) => setDestination(event.target.value)}>
        {destinations.map(({ key, label }) => <option key={key} value={key}>{label}</option>)}
      </select></label>}
      {!destinations.length && <p>此项目尚未配置可共享的 SSH 目录。</p>}
      {failure && <p role="alert">{failure}</p>}
      <div className="form-actions"><button className="button secondary" type="button" disabled={saving} onClick={close}>{saved ? '完成' : '取消'}</button>
        {!saved && <button className="button primary" type="submit" disabled={saving || !destination}>{saving ? '正在共享…' : '共享快照'}</button>}</div>
    </form>
  </Dialog>
}
