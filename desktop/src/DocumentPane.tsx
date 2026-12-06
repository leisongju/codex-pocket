import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ArrowUpRight, Check, Copy, Download, FileCode2, FileText, LoaderCircle, PanelTop, RotateCw, X } from 'lucide-react'
import { pocket } from './desktop'
import type { ArtifactOpenOptions, ArtifactPreview, ArtifactSource } from './desktop'
import { artifactDirectory } from './artifactPaths'
import { artifactKey, artifactName, artifactSources, createArtifactSource, prefetchArtifacts } from './sessionArtifacts'
import { Markdown } from './Sessions'
import { errorText } from './components'
import { parsePreviewTable } from './previewTable'
import { useArtifactContextMenu } from './ArtifactContextMenu'
import './DocumentPane.css'

function htmlPreview(input: string, interactive: boolean, positionKey: string) {
  const nonce = crypto.randomUUID()

  const markup = document.createElement('template')
  markup.innerHTML = input
  for (const node of markup.content.querySelectorAll(`iframe, object, embed, base, meta[http-equiv], form, link, audio, video, source${interactive ? '' : ', script'}`)) {
    node.remove()
  }
  for (const node of markup.content.querySelectorAll('*')) {
    for (const attr of [...node.attributes]) {
      if ((!interactive && attr.name.startsWith('on')) || ['srcset', 'ping', 'action', 'formaction', 'xlink:href'].includes(attr.name) ||
          (attr.name === 'href' && !attr.value.startsWith('#')) ||
          (attr.name === 'src' && !/^data:image\/(?:png|jpeg|webp|gif|bmp);base64,/i.test(attr.value))) {
        node.removeAttribute(attr.name)
      }
    }
  }
  const scriptPolicy = interactive ? "'unsafe-inline'" : "'nonce-" + nonce + "'"
  const scrollBridge = `
    (() => {
      const key = ${JSON.stringify(positionKey).replaceAll('<', '\\u003c')}
      addEventListener('message', (event) => {
        if (event.source === parent && event.data?.restoreReport === key) {
          requestAnimationFrame(() => scrollTo(event.data.x, event.data.y))
        }
      })
      addEventListener('load', () => requestAnimationFrame(() => parent.postMessage({ reportReady: key }, '*')), { once: true })
      addEventListener('scroll', () => parent.postMessage({ reportPosition: key, x: scrollX, y: scrollY }, '*'), { passive: true })
    })()
  `
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${scriptPolicy}; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'">
    <script nonce="${nonce}">${scrollBridge}</script>${markup.innerHTML}`
}

interface DocProps {
  source: ArtifactSource
  onClose: () => void
  onBack?: () => void
  onForward?: () => void
  standalone?: boolean
  onOpenArtifact: (source: ArtifactSource, gallery: ArtifactSource[], options?: ArtifactOpenOptions) => void
}

export function DocumentPane({ source, onClose, onOpenArtifact, onBack, onForward, standalone }: DocProps) {
  const [preview, setPreview] = useState<ArtifactPreview>()
  const [loadError, setLoadError] = useState('')
  const [externalError, setExternalError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [opening, setOpening] = useState(false)
  const key = artifactKey(source)
  const positionKey = 'pocket-report-position:' + artifactKey({ ...source, id: undefined })
  const body = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const [interactive, setInteractive] = useState(false)
  const [frameUrl, setFrameUrl] = useState<string>()
  const [raw, setRaw] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [sort, setSort] = useState<{ index: number; descending: boolean }>()
  const isTable = source.kind === 'text' && /\.(csv|tsv)$/i.test(source.path)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(copyTimer.current), [])
  async function copyPath() {
    try {
      await pocket.copyArtifactPath(source)
      setExternalError('')
      setCopied(true)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(false), 1500)
    } catch (error) { setExternalError(errorText(error)) }
  }

  function readPosition() {
    try { return JSON.parse(localStorage.getItem(positionKey) || '{"x":0,"y":0}') as { x: number; y: number } }
    catch { return { x: 0, y: 0 } }
  }

  const positionWriter = useMemo(() => {
    let pending: { x: number; y: number } | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    function flush() {
      clearTimeout(timer)
      timer = undefined
      if (!pending) return
      try { localStorage.setItem(positionKey, JSON.stringify(pending)) }
      catch { /* A full store must not prevent reading. */ }
      pending = undefined
    }
    return { flush, record(x: number, y: number) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return
      pending = { x, y }
      if (timer === undefined) timer = setTimeout(flush, 160)
    } }
  }, [positionKey])
  useEffect(() => {
    const hidden = () => { if (document.hidden) positionWriter.flush() }
    window.addEventListener('pagehide', positionWriter.flush)
    document.addEventListener('visibilitychange', hidden)
    return () => {
      positionWriter.flush()
      window.removeEventListener('pagehide', positionWriter.flush)
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [positionWriter])

  useEffect(() => {
    if (!preview || source.kind === 'html') return
    const { x, y } = readPosition()
    body.current?.scrollTo(x, y)
  }, [preview, source.kind, positionKey])

  useEffect(() => {
    function onPosition(event: MessageEvent) {
      const current = frame.current?.contentWindow
      if (!current || event.source !== current) return
      if (event.data?.reportReady === positionKey) {
        positionWriter.flush()
        current.postMessage({ restoreReport: positionKey, ...readPosition() }, '*')
      }
      if (event.data?.reportPosition === positionKey) positionWriter.record(event.data.x, event.data.y)
    }
    window.addEventListener('message', onPosition)
    return () => window.removeEventListener('message', onPosition)
  }, [positionKey, positionWriter])

  useEffect(() => {
    let alive = true
    setPreview(undefined)
    setLoadError('')
    setExternalError('')
    void pocket.prepareArtifact(source).then((file) => {
      if (alive) setPreview(file)
    }).catch((error) => {
      if (alive) setLoadError(errorText(error))
    })
    return () => { alive = false }
  }, [key, attempt])

  const html = useMemo(() => source.kind === 'html' && preview?.text != null ? htmlPreview(preview.text, interactive, positionKey) : undefined, [preview, source.kind, interactive, positionKey])
  useEffect(() => {
    if (!html) return
    let active = true
    setFrameUrl(undefined)
    let currentUrl: string | undefined
    const release = (url: string) => { void pocket.releaseReportFrame(url).catch(() => {}) }
    void pocket.stageReportFrame(html).then(url => {
      if (active) { currentUrl = url; setFrameUrl(url) }
      else release(url)
    }).catch(error => { if (active) setLoadError(errorText(error)) })
    return () => { active = false; if (currentUrl) release(currentUrl) }
  }, [html])
  const table = useMemo(() => isTable && preview?.text != null
    ? parsePreviewTable(preview.text, /\.tsv$/i.test(source.path) ? '\t' : ',') : undefined, [isTable, preview, source.path])
  const tableRows = useMemo(() => {
    const rows = table?.rows.slice(1) || []
    if (sort) {
      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
      rows.sort((left, right) => collator.compare(left[sort.index] || '', right[sort.index] || '') * (sort.descending ? -1 : 1))
    }
    return rows
  }, [sort, table])
  const columnCount = Math.min(120, table?.rows.reduce((width, row) => Math.max(width, row.length), 0) || 0)
  const visibleRows = tableRows.slice(0, Math.floor(50000 / Math.max(1, columnCount)))
  const directory = preview ? artifactDirectory(preview.path, source.host) || source.cwd : source.cwd
  const related = useMemo(() => {
    if (source.kind !== 'markdown' || preview?.text == null) return []
    return artifactSources(preview.text, { ...source, cwd: directory })
  }, [directory, preview, source])

  useEffect(() => { if (related.length) prefetchArtifacts(related) }, [related])

  function resolveReference(path: string) {
    return createArtifactSource(path, { ...source, cwd: directory })
  }

  function openDocument(reference: ArtifactSource, options?: ArtifactOpenOptions) {
    const gallery = related.filter((entry) => (entry.kind === 'image') === (reference.kind === 'image'))
    onOpenArtifact(reference, gallery, options)
  }

  function openReference(path: string) {
    const reference = resolveReference(path)
    if (reference) openDocument(reference)
  }

  async function openExternally() {
    setOpening(true)
    setExternalError('')
    try { await pocket.openArtifactExternally(source) }
    catch (error) { setExternalError(errorText(error)) }
    finally { setOpening(false) }
  }

  async function saveCopy() {
    try { await pocket.saveArtifactAs(source) }
    catch (error) { setExternalError(errorText(error)) }
  }

  const context = useArtifactContextMenu({
    resolve: resolveReference, open: openDocument, onError: setExternalError, allowSplit: !standalone,
    onCopied: () => {
      setExternalError('')
      setCopied(true)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(false), 1500)
    },
  })
  const title = preview?.name || artifactName(source)
  const Icon = source.kind === 'html' || source.kind === 'text' ? FileCode2 : FileText
  const externalLabel = source.kind === 'text' ? '用文本编辑器打开' : source.kind === 'html' ? '用浏览器打开' : '用外部应用打开'
  return <section className="artifact-document" aria-label="文档预览">
    {!standalone && <header className="artifact-header" onContextMenu={event => context.showSourceMenu(source, event)}>
      {(onBack || onForward) && <div className="artifact-navigation">
        <button className="icon-button" type="button" aria-label="上一份文档" disabled={!onBack} onClick={onBack}><ArrowLeft size={14} /></button>
        <button className="icon-button" type="button" aria-label="下一份文档" disabled={!onForward} onClick={onForward}><ArrowRight size={14} /></button>
      </div>}
      <Icon size={17} />
      <h2 title={source.path}>{title}</h2>
      <button className="icon-button" type="button" aria-label="独立窗口打开" title="独立窗口打开"
        onClick={() => openDocument(source, { independent: true })}><PanelTop size={15} /></button>
      <button type="button" className="icon-button" title={copied ? '已复制路径' : '复制文件路径'} aria-label={copied ? '已复制路径' : '复制文件路径'} onClick={() => void copyPath()}>{copied ? <Check size={14} /> : <Copy size={14} />}</button>
      <button className="button secondary compact artifact-external" disabled={opening} onClick={() => void openExternally()}>
        <ArrowUpRight size={14} />{externalLabel}
      </button>
      <button className="icon-button" aria-label="关闭文档预览" title="关闭文档预览" onClick={onClose}><X size={17} /></button>
    </header>}
    {(['markdown', 'text', 'html'].includes(source.kind)) && <div className="artifact-tools">
      {(isTable || source.kind === 'markdown') && <button className="button secondary compact" type="button" onClick={() => setRaw(!raw)}>{raw ? isTable ? '查看表格' : '查看排版' : '查看原文'}</button>}
      {(raw || (source.kind === 'text' && !isTable)) && <button className="button secondary compact" type="button" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>自动换行</button>}
      {source.kind === 'html' && <button className="button secondary compact" type="button" aria-pressed={interactive} onClick={() => setInteractive(!interactive)}>{interactive ? '返回静态预览' : '启用交互预览'}</button>}
    </div>}
    {externalError && <div role="alert" className="artifact-warning">{externalError}</div>}
    {preview?.truncated && <div className="artifact-warning">这里只显示文件的开头。可用外部应用查看完整文件。</div>}
    <div className="artifact-body" ref={body} onScroll={(event) => {
      if (source.kind !== 'html') positionWriter.record(event.currentTarget.scrollLeft, event.currentTarget.scrollTop)
    }}>
      {loadError ? <div className="center-state artifact-message">
        <FileText size={23} /><h3>无法打开文件</h3><p>{loadError}</p>
        <button className="button secondary compact" onClick={() => setAttempt((value) => value + 1)}><RotateCw size={14} />重试</button>
      </div> : !preview ? <div className="center-state artifact-message" role="status">
        <LoaderCircle size={19} className="artifact-spinner" />正在读取附件…
      </div> : source.kind === 'markdown' && !raw ? <article className="artifact-markdown session-message-body">
        <Markdown text={preview.text || ''} openFile={openReference} onFileContextMenu={context.showMenu} />
      </article> : isTable && !raw && columnCount ? <>
        {(table?.limited || visibleRows.length < tableRows.length || table?.rows.some((row) => row.length > columnCount)) &&
          <div className="artifact-warning">表格仅显示部分内容，可切换到原文。</div>}
        <table className="artifact-table">
          <thead><tr>{Array.from({ length: columnCount }, (_, index) => <th key={index}
            aria-sort={sort?.index === index ? sort.descending ? 'descending' : 'ascending' : 'none'}>
            <div><button type="button" onClick={() => setSort(sort?.index === index && sort.descending ? undefined : { index, descending: sort?.index === index })}>
              {table?.rows[0]?.[index] || `第 ${index + 1} 列`}{sort?.index === index && (sort.descending ? ' ↓' : ' ↑')}
            </button></div>
          </th>)}</tr></thead>
          <tbody>{visibleRows.map((row, index) => <tr key={index}>{Array.from({ length: columnCount }, (_, column) =>
            <td key={column}>{row[column]}</td>)}</tr>)}</tbody>
        </table>
      </> : (source.kind === 'text' || source.kind === 'markdown') ? <pre className={'artifact-text' + (wrap ? ' artifact-text-wrap' : '')}><code>{preview.text || ''}</code></pre> :
        source.kind === 'html' ? frameUrl && <iframe ref={frame} sandbox="allow-scripts" src={frameUrl} title={title} /> :
        source.kind === 'audio' ? <div className="artifact-media"><audio controls preload="metadata" src={preview.url} aria-label={title} />
          <button className="button secondary compact" onClick={() => void openExternally()}>{externalLabel}</button></div> :
        source.kind === 'video' ? <div className="artifact-media"><video controls playsInline preload="metadata" src={preview.url} aria-label={title} />
          <button className="button secondary compact" onClick={() => void openExternally()}>{externalLabel}</button></div> :
        source.kind === 'binary' ? <div className="artifact-file-info">
          {preview.thumbnail ? <img src={preview.thumbnail} alt={title + ' 缩略预览'} /> : <FileText size={30} />}
          <h3>{title}</h3>
          <p>{[preview.size != null && new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 }).format(preview.size) + ' 字节',
            preview.thumbnail ? '缩略预览' : '可用外部应用查看'].filter(Boolean).join(' · ')}</p>
          <div><button className="button secondary compact" onClick={() => void openExternally()} disabled={opening}><ArrowUpRight size={14} />{externalLabel}</button>
            <button className="button secondary compact" onClick={() => void saveCopy()}><Download size={14} />保存副本</button></div>
        </div> :
        preview.url || preview.dataUrl ? <iframe src={preview.url || preview.dataUrl} title={title} /> : null}
    </div>
    {context.menu}
  </section>
}
