import { useEffect, useState } from 'react'
import { Compass, X } from 'lucide-react'
import Sessions from './Sessions'
import { pocket } from './desktop'
import type { ArtifactOpenOptions, ArtifactSource, CodexEvent, HostProfile, TeamAgent, WorkspaceAssistantChat, WorkspaceAssistantLocation } from './desktop'
import { errorText } from './components'
import { assistantResizeEdges, useWorkspaceAssistantLayout } from './workspaceAssistantLayout'

export const assistantId = 'pocket-workspace-agent'
export const assistantName = '工作台 Agent'

export function WorkspaceAssistant({ workspaceId, windowKey, hosts, activeHostId, location, requests, onClose, onOpenArtifact }: {
  workspaceId: string
  windowKey: string
  hosts: HostProfile[]
  activeHostId: string
  location: WorkspaceAssistantLocation
  requests: CodexEvent[]
  onClose: () => void
  onOpenArtifact: (source: ArtifactSource, gallery: ArtifactSource[], options?: ArtifactOpenOptions) => void
}) {
  const layoutRef = useWorkspaceAssistantLayout(windowKey)
  const [chat, setChat] = useState<WorkspaceAssistantChat>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let current = true
    let received = false
    const stop = pocket.onWorkspaceAssistant((event) => {
      if (event.workspaceId !== workspaceId) return
      received = true
      setError('')
      setChat(event.chat)
    })
    void pocket.workspaceAssistantChat({ workspaceId, hostId: activeHostId }).then(value => {
      if (current && !received) { setChat(value); setError('') }
    }, cause => { if (current && !received) setError(errorText(cause)) })
    return () => { current = false; stop() }
  }, [workspaceId, activeHostId, retry])
  const host = hosts.find(row => row.id === chat?.hostId)
  const agent: TeamAgent | undefined = host && { id: assistantId, workspaceId, name: assistantName, role: '', description: '',
    instructions: '', hostId: host.id, directory: chat?.directory || host.cwd }
  return <aside ref={layoutRef} className="workspace-assistant-panel" id="workspace-assistant-panel" aria-label={assistantName}>
    <header data-assistant-handle="move" title="拖动标题栏移动面板"><Compass size={17} /><strong>{assistantName}</strong>{host && <small>{host.name}</small>}
      <button type="button" className="icon-button" aria-label="关闭工作台 Agent" onClick={onClose}><X size={16} /></button></header>
    {error ? <div className="center-state"><p role="alert">{error}</p><button type="button" className="button secondary" onClick={() => setRetry(value => value + 1)}>重试</button></div>
      : host && agent && chat ? <Sessions key={host.id} host={host} agent={agent} compact sidebarHidden catalogTarget={null}
          paneId={'workspace-agent:' + workspaceId} initialDirectory={chat.directory || host.cwd} openThreadId={chat.sessionId}
          workContext={{ workspaceId, assistantLocation: location }} nativeRequests={requests} onOpenArtifact={onOpenArtifact}
          workspaceAssistant />
        : <div className="center-state">正在打开会话…</div>}
    {assistantResizeEdges.map(edge => <div key={edge} className="workspace-assistant-resize"
      data-assistant-handle={edge} aria-hidden="true" title="拖动调整大小" />)}
  </aside>
}
