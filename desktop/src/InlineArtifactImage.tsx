import { createContext, useContext, useEffect, useRef, useState, type CSSProperties } from 'react'
import { ImageOff, LoaderCircle } from 'lucide-react'
import { artifactContextTrigger, type ArtifactContextEvent } from './ArtifactContextMenu'
import { pocket, type ArtifactSource } from './desktop'
import { artifactKey, artifactName } from './sessionArtifacts'
import { isInlineImageData } from './artifactPaths'
import './InlineArtifactImage.css'

type PreparedImage = { url: string; width?: number; height?: number }
type ImageResult = { key: string; image: PreparedImage } | { key: string; error: string }

const loads = new Map<string, Promise<PreparedImage>>()
const webImage = /^https:\/\//i

// When Markdown explicitly wraps an image in a link, the outer link owns activation.
export const LinkedImageContext = createContext(false)

function prepare(source: ArtifactSource, key: string) {
  const existing = loads.get(key)
  if (existing) return existing
  const request = pocket.prepareInlineImage(source).finally(() => loads.delete(key))
  loads.set(key, request)
  return request
}

export function InlineArtifactImage({ reference, label, title, source, openFile, onFileContextMenu }: {
  reference: string
  label?: string
  title?: string
  source?: ArtifactSource
  openFile?: (reference: string) => void
  onFileContextMenu?: (reference: string, event: ArtifactContextEvent) => void
}) {
  const linked = useContext(LinkedImageContext)
  const local = source?.kind === 'image' && !isInlineImageData(reference) ? source : undefined
  const direct = isInlineImageData(reference) || webImage.test(reference) ? reference : undefined
  const key = local ? artifactKey(local) : reference
  const currentSource = useRef(local)
  currentSource.current = local
  const element = useRef<HTMLSpanElement>(null)
  const [nearViewport, setNearViewport] = useState(false)
  const [result, setResult] = useState<ImageResult>()
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    const node = element.current
    if (nearViewport || !node || !currentSource.current) return
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return
      observer.disconnect()
      setNearViewport(true)
    }, {
      root: node.closest('.session-transcript, .artifact-body'),
      rootMargin: '160px 0px',
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [key, nearViewport])

  useEffect(() => {
    const file = currentSource.current
    if (!nearViewport || !file) return
    let active = true
    void prepare(file, key).then(
      image => { if (active) setResult({ key, image }) },
      error => {
        if (active) setResult({ key, error: error instanceof Error ? error.message : '图片暂不可用' })
      },
    )
    return () => { active = false }
  }, [key, nearViewport, retry])

  const content = result?.key === key ? result : undefined
  const failure = content && 'error' in content ? content.error : undefined
  const loaded = content && 'image' in content ? content.image : undefined
  const url = loaded?.url || direct
  const name = label || (source ? artifactName(source) : '') || '会话图片'
  const open = /^https?:\/\//i.test(reference) ? () => { void pocket.openLink(reference).catch(() => {}) }
    : openFile ? () => openFile(reference) : undefined
  const context = (event: ArtifactContextEvent) => onFileContextMenu?.(reference, event)

  if (!direct && !local) {
    return open && !linked ? <button type="button" className="session-inline-link"
      {...artifactContextTrigger(context)} onClick={open}>{label || '打开图片'}</button> : null
  }

  function retryImage() {
    setResult(undefined)
    setRetry(value => value + 1)
  }

  if (failure) return <span ref={element} className="inline-artifact-image inline-artifact-image-fallback" title={failure}>
    <ImageOff size={15} />
    {open && !linked ? <button type="button" className="session-inline-link" {...artifactContextTrigger(context)} onClick={open}>
      {name}
    </button> : <span>{name}</span>}
    {local && !linked && <button type="button" className="session-inline-link" onClick={retryImage}>重试</button>}
  </span>

  const size = loaded?.width && loaded?.height ? {
    '--inline-image-width': Math.floor(loaded.width * Math.min(1, 360 / loaded.height)) + 'px',
    '--inline-image-ratio': loaded.width + ' / ' + loaded.height,
  } as CSSProperties : undefined
  const visual = url ? <img key={url} src={url} alt={name} loading="lazy" decoding="async" referrerPolicy="no-referrer"
    width={loaded?.width} height={loaded?.height} onError={() => setResult({ key, error: '图片暂不可用' })} />
    : <span className="inline-artifact-image-loader" role="img" aria-label={'正在加载 ' + name}>
      <LoaderCircle size={17} className="session-spin" aria-hidden="true" />
    </span>
  return <span ref={element} className="inline-artifact-image" style={size} title={title}
    data-loading={!url || undefined}>
    {open && !linked ? <button type="button" className="inline-artifact-image-open" aria-label={'查看图片 ' + name}
      {...artifactContextTrigger(context)} onClick={open}>{visual}</button> : visual}
  </span>
}
