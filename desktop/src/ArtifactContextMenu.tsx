import { Copy, Download, ExternalLink, FolderOpen, PanelRightOpen, SquareArrowOutUpRight } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { artifactName } from './sessionArtifacts'
import { errorText } from './components'
import { pocket, type ArtifactOpenOptions, type ArtifactSource } from './desktop'
import './ArtifactContextMenu.css'

type MenuPosition = {
  source: ArtifactSource
  trigger: HTMLElement
  point: { x: number; y: number }
  anchor?: { x: number; y: number }
}

export type ArtifactContextEvent = MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>

export function artifactContextTrigger(show: (event: ArtifactContextEvent) => void) {
  return {
    onContextMenu: show,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) show(event)
    },
  }
}

function ArtifactContextMenu({ target, close, open, allowSplit, onError, onSaved, onCopied }: {
  target: MenuPosition
  close: () => void
  open?: (source: ArtifactSource, options: ArtifactOpenOptions) => void | Promise<void>
  allowSplit: boolean
  onError: (message: string) => void
  onSaved?: () => void
  onCopied?: () => void
}) {
  const menu = useRef<HTMLDivElement>(null)
  const { source, point, anchor, trigger } = target
  useLayoutEffect(() => {
    const element = menu.current!
    const { width, height } = element.getBoundingClientRect()
    element.style.left = Math.max(5, Math.min(point.x, window.innerWidth - width - 5)) + 'px'
    element.style.top = Math.max(5, Math.min(point.y, window.innerHeight - height - 5)) + 'px'
    element.querySelector('button')?.focus({ preventScroll: true })
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !element.contains(event.target)) close()
    }
    window.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('focusin', dismiss)
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('focusin', dismiss)
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
    }
  }, [target, close, point])

  const hasFilePath = !source.path.startsWith('data:')
  const fileManager = /Macintosh/i.test(navigator.userAgent) ? 'Finder' : '文件管理器'
  const input = (label: string, Icon: typeof Copy, run: () => void | Promise<unknown>) =>
    <button type="button" role="menuitem" onClick={async () => {
      close()
      trigger.focus({ preventScroll: true })
      try { await run() }
      catch (error) { onError(errorText(error)) }
    }}><Icon size={15} />{label}</button>

  return createPortal(<div role="menu" aria-label="文件操作" className="artifact-context-menu" ref={menu}
    onContextMenu={event => event.preventDefault()} onKeyDown={event => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        close()
        trigger.focus({ preventScroll: true })
        if (event.key === 'Escape') event.preventDefault()
        event.stopPropagation()
        return
      }
      const entries = Array.from(event.currentTarget.querySelectorAll('button'))
      const index = entries.indexOf(document.activeElement as HTMLButtonElement)
      const next = ({ ArrowDown: (index + 1) % entries.length, ArrowUp: (index - 1 + entries.length) % entries.length,
        Home: 0, End: entries.length - 1 })[event.key]
      if (next !== undefined) {
        event.preventDefault()
        event.stopPropagation()
        entries[next]?.focus()
      }
    }}>
    <div className="artifact-context-name" title={hasFilePath ? source.path : undefined}>{artifactName(source)}</div>
    {open && input('独立窗口打开', SquareArrowOutUpRight, () => open(source, { independent: true, anchor }))}
    {open && allowSplit && source.kind !== 'image' && input('在应用内预览', PanelRightOpen, () => open(source, {}))}
    {hasFilePath && input('外部应用打开', ExternalLink, () => pocket.openArtifactExternally(source))}
    {hasFilePath && navigator.platform.startsWith('Mac') && input('选择打开方式…', ExternalLink, () => pocket.openArtifactWith(source))}
    {hasFilePath && <>
      <hr />
      {input('复制文件路径', Copy, async () => { await pocket.copyArtifactPath(source); onCopied?.() })}
      {input('在 ' + fileManager + ' 中显示' + (source.host ? '缓存' : ''), FolderOpen, () => pocket.revealArtifact(source))}
      {input('另存为…', Download, async () => { if (await pocket.saveArtifactAs(source)) onSaved?.() })}
    </>}
  </div>, document.body)
}

export function useArtifactContextMenu({ resolve, open, allowSplit = true, onError, onSaved, onCopied }: {
  resolve: (path: string) => ArtifactSource | undefined
  open?: (source: ArtifactSource, options: ArtifactOpenOptions) => void | Promise<void>
  allowSplit?: boolean
  onError: (message: string) => void
  onSaved?: () => void
  onCopied?: () => void
}) {
  const [target, setTarget] = useState<MenuPosition>()
  const close = useRef(() => setTarget(undefined)).current

  function showSourceMenu(source: ArtifactSource, event: ArtifactContextEvent) {
    if (!open && source.path.startsWith('data:')) return
    event.preventDefault()
    event.stopPropagation()
    const trigger = event.currentTarget
    const bounds = trigger.getBoundingClientRect()
    const byPointer = 'clientX' in event && (event.clientX !== 0 || event.clientY !== 0)
    setTarget({ source, trigger,
      point: byPointer ? { x: event.clientX, y: event.clientY } : { x: bounds.left, y: bounds.bottom },
      anchor: byPointer ? { x: event.screenX, y: event.screenY } : undefined })
  }
  function showMenu(path: string, event: ArtifactContextEvent) {
    const source = resolve(path)
    if (source) showSourceMenu(source, event)
  }
  return { showMenu, showSourceMenu, menu: target && <ArtifactContextMenu target={target} close={close}
    open={open} allowSplit={allowSplit} onError={onError} onSaved={onSaved} onCopied={onCopied} /> }
}
