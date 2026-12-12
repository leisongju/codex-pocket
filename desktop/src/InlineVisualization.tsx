import { useEffect, useRef, useState } from 'react'
import { ChartNoAxesColumn, LoaderCircle, PanelRightOpen, RefreshCw } from 'lucide-react'
import { artifactContextTrigger, type ArtifactContextEvent } from './ArtifactContextMenu'
import { pocket, type ArtifactSource } from './desktop'
import { prepareReport } from './reportResources'
import { artifactKey, artifactName } from './sessionArtifacts'
import { visualizationFrame } from './visualizationFrame'
import './InlineVisualization.css'

// Retain local control choices across tab changes without writing to chat history.
const snapshots = new Map<string, string>()

export function InlineVisualization({ source, title, wide, openFile, context }: {
  source: ArtifactSource; title?: string; wide: boolean; openFile?: () => void; context: (event: ArtifactContextEvent) => void
}) {
  const container = useRef<HTMLElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const [attempt, setAttempt] = useState<number>()
  const [url, setUrl] = useState('')
  const [failure, setFailure] = useState('')
  const [height, setHeight] = useState(0)
  const name = title || artifactName(source)
  const { path, host, cwd, cacheHost, id } = source

  useEffect(() => {
    const element = container.current!
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        observer.disconnect()
        setAttempt(0)
      }
    }, { rootMargin: '200px 0px' })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (attempt === undefined) return
    const file: ArtifactSource = { path, host, cwd, cacheHost, id, kind: 'html' }
    const key = artifactKey(file)
    const token = crypto.randomUUID()
    const controller = new AbortController()
    const { signal } = controller
    let address = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    const release = () => { if (address) void pocket.releaseReportFrame(address).catch(() => {}) }

    function receive(event: MessageEvent) {
      if (!frame.current || event.source !== frame.current.contentWindow || event.data?.visualization !== token) return
      const { height, failed, state } = event.data
      if (failed) {
        clearTimeout(timer)
        setFailure('图表脚本运行失败')
      } else if (Number.isFinite(height) && height > 0) {
        clearTimeout(timer)
        setHeight(Math.min(1400, Math.ceil(height)))
      } else if (typeof state === 'string' && state.length <= 16384) {
        try { JSON.parse(state) } catch { return }
        snapshots.delete(key)
        snapshots.set(key, state)
        if (snapshots.size > 64) snapshots.delete(snapshots.keys().next().value!)
      }
    }

    async function load() {
      const preview = await pocket.prepareArtifact({ ...file, refresh: !!attempt })
      if (signal.aborted) return
      if (preview.mime !== 'text/html' || !preview.text?.trim() || preview.truncated) throw new Error('没有可用的图表内容')
      const widget = visualizationFrame(token, snapshots.get(key))
      const { markup, images } = await prepareReport(preview.text, file, preview.path, true, token, [], signal, widget)
      if (signal.aborted) return
      address = await pocket.stageReportFrame({ markup, source: file, images, revision: preview.revision, retry: [] })
      if (signal.aborted) return release()
      timer = setTimeout(() => setFailure('图表未能显示'), 12000)
      setUrl(address)
    }

    setUrl('')
    setFailure('')
    setHeight(0)
    window.addEventListener('message', receive)
    void load().catch(error => {
      if (!signal.aborted) setFailure(error instanceof Error ? error.message : '图表加载失败')
    })
    return () => {
      controller.abort()
      clearTimeout(timer)
      window.removeEventListener('message', receive)
      release()
    }
  }, [path, host, cwd, cacheHost, id, attempt])

  return <figure ref={container} className="inline-visualization" data-wide={wide || undefined}>
    <figcaption>
      <ChartNoAxesColumn size={15} aria-hidden="true" />
      <span title={source.path} {...artifactContextTrigger(context)}>{name}</span>
      <button type="button" className="icon-button" title="重新加载图表" aria-label="重新加载图表"
        disabled={!height && !failure} onClick={() => setAttempt(n => (n || 0) + 1)}><RefreshCw size={14} /></button>
      {openFile && <button type="button" className="icon-button" title="打开图表文件" aria-label="打开图表文件"
        {...artifactContextTrigger(context)} onClick={openFile}><PanelRightOpen size={15} /></button>}
    </figcaption>
    {failure ? <div className="inline-visualization-status" role="alert">
      <span>{failure}</span><button type="button" className="session-inline-link" onClick={() => setAttempt(n => (n || 0) + 1)}>重试</button>
    </div> : <>
      {!height && <div className="inline-visualization-status" role="status"><LoaderCircle size={16} className="session-spin" />正在加载图表…</div>}
      {url && <iframe ref={frame} sandbox="allow-scripts" referrerPolicy="no-referrer" src={url} height={height} title={name} />}
    </>}
  </figure>
}
