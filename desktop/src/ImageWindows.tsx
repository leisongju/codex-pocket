import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { ChevronLeft, ChevronRight, Image as ImageIcon, ImageOff, LoaderCircle, Pin, PinOff, X } from 'lucide-react'
import './ImageWindows.css'

export interface ImageWindowItem {
  src?: string
  title?: string
  load?: () => Promise<string>
}

interface Size { width: number; height: number }
interface Bounds extends Size { x: number; y: number }

interface ImageWindow {
  id: string
  items: readonly ImageWindowItem[]
  index: number
  bounds: Bounds
  order: number
  pinned: boolean
}

interface WindowState {
  windows: ImageWindow[]
  order: number
  focus?: { id: string | null }
}

const gutter = 12

function viewportSize(): Size {
  return { width: window.innerWidth, height: window.innerHeight }
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max))
}

function constrain(bounds: Bounds, viewport: Size): Bounds {
  const usableWidth = Math.max(1, viewport.width - gutter * 2)
  const usableHeight = Math.max(1, viewport.height - gutter * 2)
  const width = clamp(bounds.width, Math.min(280, usableWidth), usableWidth)
  const height = clamp(bounds.height, Math.min(210, usableHeight), usableHeight)
  return {
    width,
    height,
    x: clamp(bounds.x, gutter, viewport.width - width - gutter),
    y: clamp(bounds.y, gutter, viewport.height - height - gutter),
  }
}

function initialBounds(viewport: Size, count: number): Bounds {
  const width = Math.min(620, Math.max(360, Math.round(viewport.width * .48)))
  const height = Math.min(500, Math.max(300, Math.round(viewport.height * .59)))
  const offset = (count % 7) * 30
  return constrain({ width, height, x: viewport.width - width - 30 - offset, y: 74 + offset }, viewport)
}

function frontWindow(windows: readonly ImageWindow[]) {
  return windows.reduce<ImageWindow | undefined>(
    (front, current) => !front || current.order > front.order ? current : front,
    undefined,
  )
}

export function useImageWindows() {
  const [state, setState] = useState<WindowState>({ windows: [], order: 0 })
  const [viewport, setViewport] = useState(viewportSize)
  const frames = useRef(new Map<string, HTMLElement>())
  const restoreFocus = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const resize = () => setViewport(viewportSize())
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])

  useLayoutEffect(() => {
    if (!state.focus) return
    const target = state.focus.id ? frames.current.get(state.focus.id) : restoreFocus.current
    if (target?.isConnected) target.focus({ preventScroll: true })
  }, [state.focus])

  const openImage = useCallback((items: readonly ImageWindowItem[], index = 0) => {
    if (!items.length) return
    const focused = document.activeElement
    if (focused instanceof HTMLElement && !focused.closest('[data-image-window]')) {
      restoreFocus.current = focused
    }
    const id = crypto.randomUUID()
    const viewport = viewportSize()
    const selected = clamp(Number.isFinite(index) ? Math.trunc(index) : 0, 0, items.length - 1)
    const gallery = [...items]
    setState((current) => {
      const reuse = frontWindow(current.windows.filter((candidate) => !candidate.pinned))
      const order = current.order + 1
      const next: ImageWindow = {
        id: reuse?.id ?? id,
        items: gallery,
        index: selected,
        bounds: reuse?.bounds ?? initialBounds(viewport, current.windows.length),
        order,
        pinned: false,
      }
      const windows = reuse ? current.windows.map((item) => item.id === reuse.id ? next : item) : [...current.windows, next]
      return { windows, order, focus: { id: next.id } }
    })
  }, [])

  function raise(id: string) {
    setState((current) => {
      if (frontWindow(current.windows)?.id === id) return current
      const order = current.order + 1
      return {
        ...current,
        order,
        windows: current.windows.map((item) => item.id === id ? { ...item, order } : item),
      }
    })
  }

  function update(id: string, change: (item: ImageWindow) => ImageWindow) {
    setState((current) => ({
      ...current,
      windows: current.windows.map((item) => item.id === id ? change(item) : item),
    }))
  }

  function close(id: string) {
    setState((current) => {
      const windows = current.windows.filter((item) => item.id !== id)
      return { ...current, windows, focus: { id: frontWindow(windows)?.id ?? null } }
    })
  }

  const imageWindows = state.windows.length > 0 && (
    <div className="image-windows" aria-label="浮动图片预览">
      {state.windows.map((item) => (
        <ImageWindowFrame
          key={item.id}
          item={item}
          viewport={viewport}
          register={(element) => {
            if (element) frames.current.set(item.id, element)
            else frames.current.delete(item.id)
          }}
          onRaise={() => raise(item.id)}
          onBounds={(bounds) => update(item.id, (current) => ({ ...current, bounds }))}
          onPin={() => update(item.id, (current) => ({ ...current, pinned: !current.pinned }))}
          onNavigate={(step) => update(item.id, (current) => ({
            ...current,
            index: (current.items.length + current.index + step) % current.items.length,
          }))}
          onClose={() => close(item.id)}
        />
      ))}
    </div>
  )

  return { openImage, imageWindows }
}

interface FrameProps {
  item: ImageWindow
  viewport: Size
  register: (element: HTMLElement | null) => void
  onRaise: () => void
  onBounds: (bounds: Bounds) => void
  onPin: () => void
  onNavigate: (step: number) => void
  onClose: () => void
}

function ImageWindowFrame({ item, viewport, register, onRaise, onBounds, onPin, onNavigate, onClose }: FrameProps) {
  const frame = useRef<HTMLElement | null>(null)
  const endGesture = useRef<(() => void) | undefined>(undefined)
  const bounds = constrain(item.bounds, viewport)
  const image = item.items[item.index]
  const title = image.title || '图片预览'
  const hasGallery = item.items.length > 1
  const pinLabel = item.pinned ? '解锁图片窗口' : '锁定图片窗口'

  useEffect(() => () => endGesture.current?.(), [])

  function startGesture(event: PointerEvent<HTMLElement>, kind: 'move' | 'resize') {
    if (event.button !== 0 || !event.isPrimary) return
    if (kind === 'move' && event.target instanceof Element && event.target.closest('button')) return
    event.preventDefault()
    endGesture.current?.()
    const { pointerId, clientX, clientY } = event
    const move = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId !== pointerId) return
      const dx = pointer.clientX - clientX
      const dy = pointer.clientY - clientY
      const available = viewportSize()
      const next = kind === 'move'
        ? { ...bounds, x: bounds.x + dx, y: bounds.y + dy }
        : {
          ...bounds,
          width: Math.min(bounds.width + dx, available.width - bounds.x - gutter),
          height: Math.min(bounds.height + dy, available.height - bounds.y - gutter),
        }
      onBounds(constrain(next, available))
    }
    const finish = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId === pointerId) endGesture.current?.()
    }
    const cleanup = () => {
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerup', finish, true)
      window.removeEventListener('pointercancel', finish, true)
      window.removeEventListener('blur', cleanup)
      endGesture.current = undefined
    }
    endGesture.current = cleanup
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerup', finish, true)
    window.addEventListener('pointercancel', finish, true)
    window.addEventListener('blur', cleanup)
    event.currentTarget.setPointerCapture(pointerId)
  }

  function handleKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
    } else if (hasGallery && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault()
      event.stopPropagation()
      onNavigate(event.key === 'ArrowLeft' ? -1 : 1)
    }
  }

  return (
    <section
      ref={(element) => { frame.current = element; register(element) }}
      data-image-window
      className="image-window"
      role="dialog"
      aria-modal="false"
      aria-label={title}
      tabIndex={-1}
      style={{ left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height, zIndex: item.order }}
      onFocusCapture={onRaise}
      onPointerDownCapture={(event) => {
        if (event.button !== 0) return
        onRaise()
        if (!(event.target instanceof Element) || !event.target.closest('button')) {
          frame.current?.focus({ preventScroll: true })
        }
      }}
      onKeyDown={handleKeys}
    >
      <header
        className="image-window-titlebar"
        onPointerDown={(event) => startGesture(event, 'move')}
      >
        <span className="image-window-name" title={title}><ImageIcon size={15} /><strong>{title}</strong></span>
        <div className="image-window-actions">
          <button type="button" aria-label={pinLabel} title={pinLabel} aria-pressed={item.pinned} onClick={onPin}>
            {item.pinned ? <PinOff size={15} /> : <Pin size={15} />}
          </button>
          <button type="button" aria-label="关闭图片窗口" title="关闭图片窗口" onClick={onClose}><X size={16} /></button>
        </div>
      </header>
      <ImageWindowStage image={image} title={title} />
      <footer className="image-window-footer">
        {hasGallery && (
          <div className="image-window-navigation" aria-label="图片切换">
            <button type="button" aria-label="上一张图片" title="上一张图片 ←" onClick={() => onNavigate(-1)}><ChevronLeft size={16} /></button>
            <span aria-live="polite">{item.index + 1} / {item.items.length}</span>
            <button type="button" aria-label="下一张图片" title="下一张图片 →" onClick={() => onNavigate(1)}><ChevronRight size={16} /></button>
          </div>
        )}
      </footer>
      <div
        className="image-window-resize"
        aria-hidden="true"
        title="拖动调整窗口大小"
        onPointerDown={(event) => startGesture(event, 'resize')}
      />
    </section>
  )
}

type StageResult =
  | { image: ImageWindowItem; status: 'ready'; src: string }
  | { image: ImageWindowItem; status: 'failed' }

function ImageWindowStage({ image, title }: { image: ImageWindowItem; title: string }) {
  const [result, setResult] = useState<StageResult>()
  const cached = useRef(new WeakMap<ImageWindowItem, string>())
  const loaded = result?.image === image ? result : undefined
  const failed = loaded?.status === 'failed' || (!image.src && !image.load)
  const source = image.src || (loaded?.status === 'ready' ? loaded.src : cached.current.get(image))

  useEffect(() => {
    if (image.src || !image.load || cached.current.has(image)) return
    let current = true
    Promise.resolve().then(image.load).then((src) => {
      if (!src) throw new Error('Image source unavailable.')
      cached.current.set(image, src)
      if (current) setResult({ image, status: 'ready', src })
    }).catch(() => {
      if (current) setResult({ image, status: 'failed' })
    })
    return () => { current = false }
  }, [image])

  return (
    <div className="image-window-stage">
      {failed ? (
        <div className="image-window-placeholder" role="alert"><ImageOff size={21} /><span>无法加载图片</span></div>
      ) : source ? (
        <img src={source} alt={title} draggable={false} onError={() => {
          cached.current.delete(image)
          setResult({ image, status: 'failed' })
        }} />
      ) : (
        <div className="image-window-placeholder" role="status"><LoaderCircle size={21} className="image-window-spinner" /><span>加载图片…</span></div>
      )}
    </div>
  )
}
