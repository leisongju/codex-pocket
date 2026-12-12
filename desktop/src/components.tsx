import { useLayoutEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { X } from 'lucide-react'

export function Dialog({ title, onClose, children, className }: {
  title: string; onClose: () => void; children: ReactNode; className?: string
}) {
  const dialogRef = useRef<HTMLElement>(null)
  const previousFocus = useRef(document.activeElement)
  const closeRef = useRef(onClose)
  useLayoutEffect(() => { closeRef.current = onClose }, [onClose])
  useLayoutEffect(() => {
    const dialog = dialogRef.current!
    const isTop = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')]
      .filter((element) => element.getClientRects().length > 0).at(-1) === dialog
    const getTabStops = () => [...dialog.querySelectorAll<HTMLElement>(
      'button, a[href], input, select, textarea, summary, [tabindex], [contenteditable="true"]',
    )].filter((element) => element.tabIndex >= 0 && !element.matches(':disabled') &&
      !element.closest('[inert]') && element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible')
    const focusStart = () => {
      const stops = getTabStops()
      const field = stops.find((element) => element.matches('input:not([type="checkbox"]):not([type="radio"]), textarea, select'))
      const target = field || stops[0] || dialog
      target.focus({ preventScroll: true })
    }
    if (isTop() && !dialog.contains(document.activeElement)) focusStart()

    function handleKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || !isTop()) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeRef.current()
      }
      if (event.key === 'Tab') {
        const stops = getTabStops()
        const current = document.activeElement
        const edge = event.shiftKey ? stops[0] : stops.at(-1)
        if (!current || !dialog.contains(current) || !stops.includes(current as HTMLElement) || current === edge) {
          event.preventDefault()
          const target = (event.shiftKey ? stops.at(-1) : stops[0]) || dialog
          target.focus()
        }
      }
    }
    function keepFocus(event: FocusEvent) {
      if (event.target instanceof Node && !dialog.contains(event.target) && isTop()) focusStart()
    }
    document.addEventListener('keydown', handleKey)
    document.addEventListener('focusin', keepFocus)
    return () => {
      document.removeEventListener('keydown', handleKey)
      document.removeEventListener('focusin', keepFocus)
      queueMicrotask(() => {
        const trigger = previousFocus.current
        if (!dialog.isConnected && trigger instanceof HTMLElement && trigger.isConnected &&
          (document.activeElement === document.body || dialog.contains(document.activeElement))) trigger.focus({ preventScroll: true })
      })
    }
  }, [])

  return <div className="dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <section ref={dialogRef} className={className ? 'app-dialog ' + className : 'app-dialog'} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
      <div className="dialog-title"><h2>{title}</h2><button type="button" className="icon-button" aria-label="关闭" onClick={onClose}><X size={17} /></button></div>
      {children}
    </section>
  </div>
}

export function errorText(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': Error: /, '')
}
