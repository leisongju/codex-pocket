import { AgentAvatar, NativeAgentBadges } from './AgentAvatar'
import { ArrowUpRight, CircleAlert, Copy, LoaderCircle, RefreshCw, Terminal } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Dialog, errorText } from './components'
import { pocket } from './desktop'
import type { CodexMessage, CodexRunUsage, HostProfile } from './desktop'
import { Markdown } from './Sessions'
import { createArtifactSource } from './sessionArtifacts'
import { taskReportText } from './workReportPresentation'
import './RunInspector.css'

export type RunFocus = { messageId?: string; turnId?: string }

export type RunInspectorTarget = {
  hostId: string; sessionId: string; turnId?: string; directory?: string; title?: string; running?: boolean
  structuredReport?: boolean
  summary?: string; error?: string; usage?: CodexRunUsage; agentId?: string; agentName?: string; agentIcon?: string
}

export function RunInspector({ target, hosts, onClose, onOpenSession }: {
  target: RunInspectorTarget
  hosts: HostProfile[]
  onClose: () => void
  onOpenSession: (id: string, hostId: string, directory: string, focus?: RunFocus) => void
}) {
  const host = hosts.find((item) => item.id === target.hostId)
  const visualizationSource = useCallback((path: string, cwd?: string) => host && createArtifactSource(path, {
    cwd: cwd || target.directory || host.cwd, host: host.alias || undefined, cacheHost: host.id, id: target.sessionId,
  }), [host, target.directory, target.sessionId])
  const [messages, setMessages] = useState<CodexMessage[]>([])
  const [cursor, setCursor] = useState<string | null>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [copyError, setCopyError] = useState('')
  const content = useRef<HTMLDivElement>(null)
  const restoreAnchor = useRef<{ element: HTMLElement; top: number }>(null)
  const generation = useRef(0)
  const pending = useRef(false)
  const olderLoaded = useRef(false)

  const load = useCallback((older?: string, background = false) => {
    if (!host || !target.turnId || pending.current) return
    if (older && content.current) {
      const dialog = content.current.closest('.app-dialog')
      const edge = dialog?.getBoundingClientRect().top ?? 0
      const element = [...content.current.querySelectorAll<HTMLElement>('[data-run-event]')]
        .find((row) => row.getBoundingClientRect().bottom > edge)
      if (element) restoreAnchor.current = { element, top: element.getBoundingClientRect().top }
    }
    pending.current = true
    const active = generation.current
    if (!background) { setBusy(true); setFailure('') }
    void pocket.readRunDetails({ id: target.sessionId, turnId: target.turnId, host: host.alias || undefined, cursor: older }).then((page) => {
      if (active !== generation.current) return
      if (older || !olderLoaded.current) setCursor(page.nextCursor || null)
      if (older) olderLoaded.current = true
      setMessages((previous) => [...new Map((older ? [...page.messages, ...previous] : [...previous, ...page.messages])
        .map((message) => [message.id, message])).values()])
    }, (error) => {
      if (active !== generation.current || background) return
      restoreAnchor.current = null
      setFailure(errorText(error))
    }).finally(() => {
      if (active === generation.current) { setBusy(false); pending.current = false }
    })
  }, [host?.id, host?.alias, target.sessionId, target.turnId])

  useLayoutEffect(() => {
    const anchor = restoreAnchor.current
    restoreAnchor.current = null
    const dialog = anchor?.element.isConnected && anchor.element.closest('.app-dialog')
    if (anchor && dialog) dialog.scrollTop += anchor.element.getBoundingClientRect().top - anchor.top
  }, [messages])

  useEffect(() => {
    generation.current++
    pending.current = false
    olderLoaded.current = false
    restoreAnchor.current = null
    setMessages([])
    setCursor(undefined)
    setBusy(false)
    setFailure('')
    setCopyError('')
    load()
    return () => { generation.current++ }
  }, [load])

  useEffect(() => {
    if (!target.running) { load(); return }
    const timer = window.setInterval(() => { if (!document.hidden) load(undefined, true) }, 5_000)
    return () => window.clearInterval(timer)
  }, [load, target.running])

  return <Dialog title={target.title || '本次执行'} onClose={onClose}>
    <div className="run-inspector" ref={content}>
      <div className="run-inspector-toolbar">
        <span><Terminal size={14} /> {host?.name || '执行环境已移除'}</span>
        <button className="button secondary compact" type="button" disabled={!host}
          onClick={() => {
            onClose()
            onOpenSession(target.sessionId, target.hostId, target.directory || '', { turnId: target.turnId })
          }}>打开原会话 <ArrowUpRight size={13} /></button>
        {target.turnId && <button className="icon-button" type="button" aria-label="刷新本次执行" title="刷新本次执行"
          disabled={busy || !host} onClick={() => load()}><RefreshCw size={14} /></button>}
      </div>
      {target.directory && <div className="run-inspector-location">
        <code>{target.directory}</code>
        <button type="button" className="button secondary compact" aria-label="复制本轮执行目录"
          onClick={() => {
            setCopyError('')
            void pocket.copyText(target.directory!).catch((error) => setCopyError(errorText(error)))
          }}>
          <Copy size={13} />复制目录
        </button>
      </div>}
      {copyError && <small role="alert">{copyError}</small>}
      {target.usage && <small>{target.usage.totalTokens.toLocaleString('zh-CN')} tokens</small>}
      {target.error && <p className="run-inspector-error"><CircleAlert size={15} /> 执行失败 · {target.error}</p>}
      {failure && <p role="alert" className="run-inspector-error"><CircleAlert size={15} /> 读取记录失败 · {failure}</p>}
      {cursor && <button className="button secondary compact" type="button" disabled={busy} onClick={() => load(cursor)}>加载本轮更早记录</button>}
      {messages.map((message) => <article key={message.id} className="run-inspector-event" data-run-event>
        <small>{message.role === 'assistant' && target.agentId && <AgentAvatar identity={target.agentId} icon={target.agentIcon} size={16} />}{message.role === 'user' ? '任务输入' : message.role === 'assistant' ? target.agentName || 'Codex' : message.kind === 'commandExecution' ? '命令' : '活动'}</small>
        <NativeAgentBadges agents={message.nativeAgents} />
        {message.role === 'activity' ? <pre>{[message.text, (message as CodexMessage & { detail?: string }).detail].filter(Boolean).join('\n\n')}</pre>
          : <div className="session-message-body"><Markdown text={taskReportText(message, !!target.structuredReport)}
            visualizationSource={message.role === 'assistant' ? visualizationSource : undefined} imageDirectory={message.cwd} /></div>}
      </article>)}
      {!messages.length && target.summary && <article className="run-inspector-event"><small>已记录的结论</small>
        <div className="session-message-body"><Markdown text={target.summary} visualizationSource={visualizationSource} /></div>
      </article>}
      {busy && !messages.length && <p role="status"><LoaderCircle className="session-spin" size={15} /> 正在读取本次执行</p>}
      {!busy && !failure && !messages.length && <p>{target.turnId ? '本轮暂无可显示的记录。' : '此历史执行未记录原生轮次。'}</p>}
    </div>
  </Dialog>
}
