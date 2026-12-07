import { useCallback, useEffect, useState } from 'react'
import Sessions from './Sessions'
import { pocket } from './desktop'
import type { ArtifactOpenOptions, ArtifactSource, CodexEvent, HostProfile, KnowledgePath, TeamAgent, WindowContext, WorkspaceAssistantChat, WorkspaceAssistantWindow } from './desktop'
import { errorText } from './components'
import { useImageWindows } from './ImageWindows'
import { openKnowledgeEvent } from './knowledgeReference'
import { shortcutAction } from './Shortcuts'
import { useWindowAppearance } from './useWindowAppearance'
import { AssistantWindowHandle } from './AssistantWindowHandle'

const assistantId = 'pocket-workspace-agent'
const assistantName = '工作台 Agent'

function AssistantChat({ workspaceId, workspaceName, location, hosts }: WorkspaceAssistantWindow & { hosts: HostProfile[] }) {
  const [chat, setChat] = useState<WorkspaceAssistantChat>()
  const [error, setError] = useState('')
  const [viewerError, setViewerError] = useState('')
  const [retry, setRetry] = useState(0)
  const [requests, setRequests] = useState<CodexEvent[]>([])
  const [draft, setDraft] = useState<{ id: string; text: string; image?: string }>()
  const openViewer = useImageWindows(setViewerError)
  const hostId = location.hostId

  useEffect(() => {
    let current = true
    let received = false
    const stop = pocket.onWorkspaceAssistant((event) => {
      if (event.workspaceId !== workspaceId) return
      received = true
      setError('')
      setChat(event.chat)
    })
    void pocket.workspaceAssistantChat({ workspaceId, hostId }).then(value => {
      if (current && !received) { setChat(value); setError('') }
    }, cause => { if (current && !received) setError(errorText(cause)) })
    return () => { current = false; stop() }
  }, [workspaceId, hostId, retry])

  const host = hosts.find(row => row.id === chat?.hostId)
  useEffect(() => {
    setRequests([])
    if (!chat?.sessionId || !host) return
    const matches = (event: CodexEvent) => (event.host || '') === host.alias && event.sessionId === chat.sessionId
    const changed = new Set<string | number>()
    let current = true
    const stop = pocket.onCodexEvent(event => {
      if (!matches(event) || !event.id) return
      if (event.type === 'request' || event.type === 'requestResolved') {
        changed.add(event.id)
        setRequests(previous => {
          const remaining = previous.filter(item => item.id !== event.id)
          return event.type === 'request' ? [...remaining, event] : remaining
        })
      }
    })
    void pocket.workspaceAssistantRequests().then(events => {
      if (current) setRequests(previous => [...previous, ...events.filter(event => event.id && matches(event) && !changed.has(event.id))])
    }).catch(() => {})
    return () => { current = false; stop() }
  }, [chat?.sessionId, host?.id, host?.alias])

  useEffect(() => pocket.onArtifactCitation(({ text, image }) => setDraft({ id: crypto.randomUUID(), text, image })), [])
  useEffect(() => {
    const openKnowledge = (event: Event) => {
      const document = (event as CustomEvent<KnowledgePath>).detail
      if (document) void pocket.openWorkspaceAssistantKnowledge(document).catch(cause => setViewerError(errorText(cause)))
    }
    window.addEventListener(openKnowledgeEvent, openKnowledge)
    return () => window.removeEventListener(openKnowledgeEvent, openKnowledge)
  }, [])
  useEffect(() => {
    if (!viewerError) return
    const timer = setTimeout(() => setViewerError(''), 5000)
    return () => clearTimeout(timer)
  }, [viewerError])

  const openArtifact = useCallback((source: ArtifactSource, gallery: ArtifactSource[], options?: ArtifactOpenOptions) => {
    openViewer(source, gallery.filter(entry => (entry.kind === 'image') === (source.kind === 'image')), {
      ...options, independent: true, context: { workspaceId, workspaceName, chatTitle: assistantName, ...options?.context },
    })
  }, [openViewer, workspaceId, workspaceName])

  const agent: TeamAgent | undefined = host && { id: assistantId, workspaceId, name: assistantName, role: '', description: '',
    instructions: '', hostId: host.id, directory: chat?.directory || host.cwd }
  return <>
    {error ? <div className="center-state"><p role="alert">{error}</p><button type="button" className="button secondary" onClick={() => setRetry(value => value + 1)}>重试</button></div>
      : host && agent && chat ? <Sessions key={host.id} host={host} agent={agent} compact sidebarHidden catalogTarget={null}
          paneId={'workspace-agent:' + workspaceId} initialDirectory={chat.directory || host.cwd} openThreadId={chat.sessionId}
          workContext={{ workspaceId, assistantLocation: location }} nativeRequests={requests} onOpenArtifact={openArtifact}
          externalDraft={draft} onExternalDraftApplied={id => setDraft(current => current?.id === id ? undefined : current)}
          workspaceAssistant />
        : <div className="center-state">正在打开会话…</div>}
    {viewerError && <div className="toast" role="status">{viewerError}</div>}
  </>
}

export default function WorkspaceAssistant() {
  const [context, setContext] = useState<WindowContext>()
  const [hosts, setHosts] = useState<HostProfile[]>([])
  const [error, setError] = useState('')
  useWindowAppearance(context)

  useEffect(() => {
    document.title = assistantName
    const stopContext = pocket.onWindowChanged(setContext)
    const stopWorkspace = pocket.onWorkspace(value => setHosts(value.hosts))
    void pocket.getWindowContext().then(setContext, cause => setError(errorText(cause)))
    void pocket.loadWorkspace().then(value => setHosts(value.hosts), cause => setError(errorText(cause)))
    const shortcuts = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || shortcutAction(event) !== 'workspace-assistant') return
      event.preventDefault()
      void pocket.closeWindow()
    }
    window.addEventListener('keydown', shortcuts)
    return () => { stopContext(); stopWorkspace(); window.removeEventListener('keydown', shortcuts) }
  }, [])

  const assistant = context?.assistant
  return <div className="workspace-assistant-window" aria-label={assistantName} data-platform={context?.platform}>
    {context?.platform === 'darwin' && <header className="workspace-assistant-titlebar">
      <AssistantWindowHandle kind="move">{assistantName}</AssistantWindowHandle>
    </header>}
    {error ? <div className="center-state"><p role="alert">{error}</p></div>
      : assistant ? <AssistantChat {...assistant} hosts={hosts} />
        : <div className="center-state">正在打开会话…</div>}
    {context?.platform === 'darwin' && <AssistantWindowHandle kind="resize" />}
  </div>
}
