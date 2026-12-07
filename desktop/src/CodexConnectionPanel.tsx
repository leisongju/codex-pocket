import { useEffect, useState } from 'react'
import { Copy } from 'lucide-react'
import { Dialog, errorText } from './components'
import { pocket, type HostProfile, type WorkMcpAction, type WorkMcpStatus } from './desktop'

export function CodexConnectionPanel({ workspaceId, hosts, close }: { workspaceId: string; hosts: HostProfile[]; close: () => void }) {
  const sshHosts = hosts.filter(({ alias }) => alias)
  const [hostId, setHostId] = useState(sshHosts[0]?.id || '')
  const [remotePort, setRemotePort] = useState('')
  const [status, setStatus] = useState<WorkMcpStatus>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirm, setConfirm] = useState<'disable' | 'rotate' | 'manage'>()

  useEffect(() => {
    let mounted = true
    void pocket.workMcpStatus({ workspaceId }).then((value) => {
      if (mounted) { setStatus(value); setRemotePort(String(value.port || '')) }
    }).catch((error) => { if (mounted) setError(errorText(error)) })
    return () => { mounted = false }
  }, [workspaceId])

  async function configure(action: WorkMcpAction) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const next = await pocket.configureWorkMcp({ workspaceId, action })
      setStatus(next)
      setRemotePort(String(next.port || ''))
      setConfirm(undefined)
      if (action === 'rotate') setNotice('凭据已轮换，请重新复制接入命令。')
    } catch (error) { setError(errorText(error)) }
    finally { setBusy(false) }
  }

  async function copy(kind: 'local' | 'tunnel' | 'remote') {
    setError('')
    setNotice('')
    try {
      const commands = await pocket.workMcpCommands({ workspaceId,
        ...(kind !== 'local' ? { hostId, remotePort: Number(remotePort) } : {}) })
      const command = commands[kind]
      if (!command) throw new Error('接入命令不可用。')
      await pocket.copyText(command)
    } catch (error) { setError(errorText(error)) }
  }

  return <Dialog title="Codex CLI 接入" onClose={() => { if (!busy) close() }}>
    <div className="form-stack">
      <p>基础接入支持查找和创建任务、留言、登记交付。开启管理后，可通过 MCP 管理任务、自动化、工作流、资料和团队。接入需要运行中的 Codex Pocket。</p>
      {status?.occupied ? <p role="status">接口已授权给另一个工作区。可在该工作区关闭后重新授权。</p> : status?.enabled ? <>
        <p role="status">接口已启用 · 127.0.0.1:{status.port}</p>
        <div className="form-actions">
          <button type="button" className="button secondary compact" disabled={busy} onClick={() => status.management ? void configure('unmanage') : setConfirm('manage')}>
            {status.management ? '收回工作台管理权限' : '允许管理工作台'}
          </button>
        </div>
        <button type="button" className="button secondary" onClick={() => void copy('local')}><Copy size={15} />复制本机接入命令</button>
        {sshHosts.length > 0 && <>
          <label>SSH 别名<select value={hostId} onChange={(event) => setHostId(event.target.value)}>
            {sshHosts.map((host) => <option key={host.id} value={host.id}>{host.name} · {host.alias}</option>)}
          </select></label>
          <label>远端回环端口<input type="number" value={remotePort} min={1024} max={65535} onChange={(event) => setRemotePort(event.target.value)} /></label>
          <div className="form-actions">
            <button type="button" className="button secondary compact" disabled={!hostId} onClick={() => void copy('tunnel')}><Copy size={14} />复制 SSH 转发命令</button>
            <button type="button" className="button secondary compact" disabled={!hostId} onClick={() => void copy('remote')}><Copy size={14} />复制远端 Codex 命令</button>
          </div>
          <p>在本机保持 SSH 转发命令运行。在目标主机的终端执行远端接入命令，并在同一终端启动 Codex。</p>
        </>}
        <div className="form-actions">
          <button type="button" className="button secondary compact" disabled={busy} onClick={() => setConfirm('rotate')}>轮换凭据</button>
          <button type="button" className="button secondary compact" disabled={busy} onClick={() => setConfirm('disable')}>关闭接入</button>
        </div>
      </> : status && <div className="form-actions">
        {status.port && <button type="button" className="button secondary" disabled={busy} onClick={() => void configure('disable')}>清除旧接入</button>}
        <button type="button" className="button primary" disabled={busy} onClick={() => void configure('enable')}>启用当前工作区接入</button>
      </div>}
      {confirm && <div className="form-stack">
        <p>{confirm === 'manage' ? '启用后，使用当前凭据的本机和 SSH 会话可以修改工作区、派发任务及运行自动化和工作流。'
          : confirm === 'rotate' ? '轮换后，旧凭据会立即失效。' : '关闭后，现有本机和 SSH 接入都会失效。'}</p>
        <div className="form-actions"><button type="button" className="button secondary compact" disabled={busy} onClick={() => setConfirm(undefined)}>取消</button>
          <button type="button" className="button primary compact" disabled={busy} onClick={() => void configure(confirm)}>
            {confirm === 'manage' ? '授权管理' : confirm === 'rotate' ? '确认轮换' : '确认关闭'}
          </button></div>
      </div>}
      {(error || status?.error) && <p role="alert">{error || status?.error}</p>}
      {notice && <p role="status">{notice}</p>}
    </div>
  </Dialog>
}
