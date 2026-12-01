import { useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, FileCode2, FileText, LoaderCircle, RotateCw, X } from 'lucide-react'
import { pocket } from './desktop'
import type { ArtifactPreview, ArtifactSource } from './desktop'
import { artifactDirectory } from './artifactPaths'
import { artifactKey, artifactName, artifactSources, createArtifactSource, prefetchArtifacts } from './sessionArtifacts'
import { Markdown } from './Sessions'
import { errorText } from './components'
import './DocumentPane.css'

function htmlPreview(input: string) {
  const markup = document.createElement('template')
  markup.innerHTML = input
  for (const node of markup.content.querySelectorAll('script, iframe, object, embed, base, meta[http-equiv], form, link, audio, video, source')) {
    node.remove()
  }
  for (const node of markup.content.querySelectorAll('*')) {
    for (const attr of [...node.attributes]) {
      if (attr.name.startsWith('on') || ['srcset', 'ping', 'action', 'formaction', 'xlink:href'].includes(attr.name) ||
          (attr.name === 'href' && !attr.value.startsWith('#')) ||
          (attr.name === 'src' && !/^data:image\/(?:png|jpeg|webp|gif|bmp);base64,/i.test(attr.value))) {
        node.removeAttribute(attr.name)
      }
    }
  }
  return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:; form-action \'none\'; base-uri \'none\'">' +
    markup.innerHTML
}

interface DocProps {
  source: ArtifactSource
  onClose: () => void
  onOpenArtifact: (source: ArtifactSource, gallery: ArtifactSource[]) => void
}

export function DocumentPane({ source, onClose, onOpenArtifact }: DocProps) {
  const [preview, setPreview] = useState<ArtifactPreview>()
  const [loadError, setLoadError] = useState('')
  const [externalError, setExternalError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [opening, setOpening] = useState(false)
  const key = artifactKey(source)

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

  const html = useMemo(() => source.kind === 'html' && preview?.text != null ? htmlPreview(preview.text) : undefined, [preview, source.kind])
  const directory = preview ? artifactDirectory(preview.path, source.host) || source.cwd : source.cwd
  const related = useMemo(() => {
    if (source.kind !== 'markdown' || preview?.text == null) return []
    return artifactSources(preview.text, { ...source, cwd: directory })
  }, [directory, preview, source])

  useEffect(() => { if (related.length) prefetchArtifacts(related) }, [related])

  function openReference(path: string) {
    if (!preview) return
    const reference = createArtifactSource(path, { ...source, cwd: directory })
    if (reference) onOpenArtifact(reference, related.filter((entry) => entry.kind === 'image'))
  }

  async function openExternally() {
    setOpening(true)
    setExternalError('')
    try { await pocket.openArtifactExternally(source) }
    catch (error) { setExternalError(errorText(error)) }
    finally { setOpening(false) }
  }

  const title = preview?.name || artifactName(source)
  const Icon = source.kind === 'html' || source.kind === 'text' ? FileCode2 : FileText
  const externalLabel = source.kind === 'text' ? '用文本编辑器打开' : source.kind === 'html' ? '用浏览器打开' : '用外部应用打开'
  return <section className="artifact-document" aria-label="文档预览">
    <header className="artifact-header">
      <Icon size={17} />
      <h2 title={source.path}>{title}</h2>
      <button className="button secondary compact artifact-external" disabled={opening} onClick={() => void openExternally()}>
        <ArrowUpRight size={14} />{externalLabel}
      </button>
      <button className="icon-button" aria-label="关闭文档预览" title="关闭文档预览" onClick={onClose}><X size={17} /></button>
    </header>
    {externalError && <div role="alert" className="artifact-warning">{externalError}</div>}
    {preview?.truncated && <div className="artifact-warning">这里只显示文件的开头。可用外部应用查看完整文件。</div>}
    <div className="artifact-body">
      {loadError ? <div className="center-state artifact-message">
        <FileText size={23} /><h3>无法打开文件</h3><p>{loadError}</p>
        <button className="button secondary compact" onClick={() => setAttempt((value) => value + 1)}><RotateCw size={14} />重试</button>
      </div> : !preview ? <div className="center-state artifact-message" role="status">
        <LoaderCircle size={19} className="artifact-spinner" />正在读取附件…
      </div> : source.kind === 'markdown' ? <article className="artifact-markdown session-message-body">
        <Markdown text={preview.text || ''} openFile={openReference} />
      </article> : source.kind === 'text' ? <pre className="artifact-text"><code>{preview.text || ''}</code></pre> :
        source.kind === 'html' ? <iframe sandbox="" srcDoc={html} title={title} /> :
        preview.url || preview.dataUrl ? <iframe src={preview.url || preview.dataUrl} title={title} /> : null}
    </div>
  </section>
}
