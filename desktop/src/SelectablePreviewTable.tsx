import { useEffect, useRef, useState, type ReactNode } from 'react'
import { errorText } from './components'
import { pocket } from './desktop'

type Cell = { row: number; column: number }
type Bounds = { top: number; left: number; bottom: number; right: number }
function bounds(start: Cell, end: Cell): Bounds {
  return { top: Math.min(start.row, end.row), bottom: Math.max(start.row, end.row),
    left: Math.min(start.column, end.column), right: Math.max(start.column, end.column) }
}
function cellAt(target: EventTarget | null, table: HTMLTableElement): Cell | undefined {
  const cell = target instanceof Element ? target.closest<HTMLTableCellElement>('td,th') : null
  if (!cell || cell.closest('table') !== table || !(cell.parentElement instanceof HTMLTableRowElement)) return
  return { row: cell.parentElement.rowIndex, column: cell.cellIndex }
}
function tsvCell(text: string) {
  return /[\t\r\n"]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text
}

export function PreviewTable({ children, className, pin = true }: { children: ReactNode; className?: string; pin?: boolean }) {
  const table = useRef<HTMLTableElement>(null)
  const selected = useRef<Bounds | undefined>(undefined)
  const marks = useRef<HTMLTableCellElement[]>([])
  const dragging = useRef<Cell | undefined>(undefined)
  const [selecting, setSelecting] = useState(false)
  const [hasSelection, setHasSelection] = useState(false)
  const [pinFirst, setPinFirst] = useState(pin)
  const [notice, setNotice] = useState('')

  function select(next?: Bounds) {
    for (const cell of marks.current) cell.removeAttribute('data-table-selected')
    const grid = table.current
    marks.current = []
    selected.current = next
    setHasSelection(!!next)
    if (!next || !grid) return
    for (let row = next.top; row <= next.bottom; row++) {
      for (let column = next.left; column <= next.right; column++) {
        const cell = grid.rows[row]?.cells[column]
        if (!cell) continue
        cell.setAttribute('data-table-selected', '')
        marks.current.push(cell)
      }
    }
  }

  function text() {
    const grid = table.current
    const range = selected.current
    if (!grid || !range) return ''
    return Array.from({ length: range.bottom - range.top + 1 }, (_, index) => {
      const row = grid.rows[range.top + index]
      return Array.from({ length: range.right - range.left + 1 }, (_, column) =>
        tsvCell(row?.cells[range.left + column]?.innerText.trim() || '')).join('\t')
    }).join('\n')
  }

  useEffect(() => {
    function endDrag() { dragging.current = undefined }
    document.addEventListener('pointerup', endDrag)
    document.addEventListener('pointercancel', endDrag)
    return () => {
      document.removeEventListener('pointerup', endDrag)
      document.removeEventListener('pointercancel', endDrag)
    }
  }, [])

  return <div className="preview-table-group">
    <div className="preview-table-tools">
      <button type="button" className="button secondary compact" aria-pressed={pinFirst}
        onClick={() => setPinFirst(!pinFirst)}>固定首列</button>
      <button type="button" className="button secondary compact" aria-pressed={selecting}
        onClick={() => { setSelecting(!selecting); select(); setNotice('') }}>选取单元格</button>
      {selecting && <button type="button" className="button secondary compact" disabled={!hasSelection}
        onClick={() => void pocket.copyText(text()).then(() => setNotice('已复制为 TSV'), error => setNotice(errorText(error)))}>复制 TSV</button>}
      {notice && <small role="status">{notice}</small>}
    </div>
    <div className="session-table-scroll preview-table-scroll" tabIndex={0} role="region" aria-label="表格"
      data-pin-first={pinFirst} data-selecting={selecting} onCopy={event => {
        if (!selecting || !selected.current) return
        event.preventDefault()
        event.clipboardData.setData('text/plain', text())
      }}>
      <table className={className} ref={table} onPointerDown={event => {
        if (!selecting || event.button !== 0 || !table.current) return
        const cell = cellAt(event.target, table.current)
        if (!cell) return
        event.preventDefault()
        event.currentTarget.parentElement?.focus({ preventScroll: true })
        dragging.current = cell
        select(bounds(cell, cell))
      }} onPointerMove={event => {
        if (!dragging.current || !table.current) return
        const cell = cellAt(event.target, table.current)
        if (!cell) return
        select(bounds(dragging.current, cell))
      }} onClickCapture={event => {
        if (!selecting) return
        event.preventDefault()
        event.stopPropagation()
      }}>{children}</table>
    </div>
  </div>
}
