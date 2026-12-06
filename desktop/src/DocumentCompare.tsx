import { useEffect, useMemo, useState } from 'react'
import { Columns2, FilePlus2, X } from 'lucide-react'
import { pocket } from './desktop'
import type { ArtifactPreview, ArtifactSource } from './desktop'
import { compareDocumentLines, linesWithContext } from './documentDiff'
import type { DiffLine } from './documentDiff'
import { artifactKey, artifactName } from './sessionArtifacts'
import { errorText } from './components'
import { Markdown } from './Sessions'

const diffInputLimit = 750_000
const rowsPerPage = 400

export function comparableDocument(source: ArtifactSource) {
  return source.kind === 'text' || source.kind === 'markdown'
}

function DiffCell({ line, side, changed }: { line?: DiffLine; side: 'before' | 'after'; changed?: boolean }) {
  return <div className={'artifact-diff-cell ' + side} data-changed={!!line && !!changed}>
    {line && <>
      <span aria-hidden="true" className="artifact-diff-number" data-doc-search-ignore>{line.number}</span>
      <span aria-hidden="true" className="artifact-diff-sign" data-doc-search-ignore>{changed ? side === 'before' ? '−' : '+' : ' '}</span>
      <code>{line.text || '\u00a0'}</code>
    </>}
  </div>
}

export function DocumentCompare({ source, preview, files, loadFiles, onClose }: {
  source: ArtifactSource
  preview: ArtifactPreview
  files: readonly ArtifactSource[]
  loadFiles?: () => Promise<ArtifactSource[]>
  onClose: () => void
}) {
  const [extra, setExtra] = useState<ArtifactSource[]>([])
  const [target, setTarget] = useState<ArtifactSource>()
  const [other, setOther] = useState<ArtifactPreview>()
  const [failure, setFailure] = useState('')
  const [choosing, setChoosing] = useState(false)
  const [rendered, setRendered] = useState(false)
  const [contextOnly, setContextOnly] = useState(true)
  const [rowLimit, setRowLimit] = useState(rowsPerPage)
  const [swapped, setSwapped] = useState(false)
  const current = artifactKey(source)
  const choices = useMemo(() => [...new Map([...files, ...extra, ...(target ? [target] : [])]
    .filter(comparableDocument)
    .filter(file => artifactKey(file) !== current)
    .map(file => [artifactKey(file), file])).values()], [files, extra, target, current])
  const targetKey = target && artifactKey(target)
  const large = (preview.text?.length ?? 0) > diffInputLimit || (other?.text?.length ?? 0) > diffInputLimit

  useEffect(() => {
    let active = true
    if (loadFiles) void loadFiles().then(files => { if (active) setExtra(files) }).catch(() => {})
    return () => { active = false }
  }, [loadFiles])

  useEffect(() => {
    setOther(undefined)
    setFailure('')
    setRowLimit(rowsPerPage)
    if (!target) return
    let active = true
    void pocket.prepareArtifact(target).then(file => {
      if (active) setOther(file)
    }).catch(error => { if (active) setFailure(errorText(error)) })
    return () => { active = false }
  }, [targetKey])

  const before = swapped && other ? other : preview
  const after = swapped ? preview : other
  const rows = useMemo(() => other?.text != null
    ? compareDocumentLines((before.text || '').slice(0, diffInputLimit), (after?.text || '').slice(0, diffInputLimit))
    : [], [before, after, other?.text])
  const changes = useMemo(() => rows.reduce((result, row) => {
    if (row.changed && row.left) result.before.push(row.left.number)
    if (row.changed && row.right) result.after.push(row.right.number)
    return result
  }, { before: [] as number[], after: [] as number[] }), [rows])
  const displayed = useMemo(() => contextOnly ? linesWithContext(rows) : rows, [rows, contextOnly])
  const renderable = source.kind === 'markdown' && target?.kind === 'markdown'
  const showRendered = rendered && renderable

  async function choose() {
    setChoosing(true)
    setFailure('')
    try {
      const file = await pocket.chooseArtifactComparison(source)
      if (file && artifactKey(file) !== current) setTarget(file)
    } catch (error) { setFailure(errorText(error)) }
    finally { setChoosing(false) }
  }

  return <div className="artifact-compare">
    <div className="artifact-compare-toolbar" data-doc-search-ignore>
      <Columns2 size={15} />
      <select aria-label="选择对比文件" value={targetKey || ''} onChange={event => setTarget(choices.find(file => artifactKey(file) === event.target.value))}>
        <option value="">选择另一个文件</option>
        {choices.map(file => <option key={artifactKey(file)} value={artifactKey(file)}>{artifactName(file)} · {file.host || '本机'}</option>)}
      </select>
      <button type="button" className="button secondary compact" disabled={choosing} onClick={() => void choose()}><FilePlus2 size={14} />从本机选择</button>
      {other && <button type="button" className="button secondary compact" onClick={() => setSwapped(!swapped)}>交换左右</button>}
      {other && renderable && <button type="button" className="button secondary compact" aria-pressed={showRendered} onClick={() => setRendered(!rendered)}>
        {showRendered ? '查看行差异' : '查看排版差异'}
      </button>}
      {other && !showRendered && <button type="button" className="button secondary compact" aria-pressed={contextOnly}
        onClick={() => { setContextOnly(!contextOnly); setRowLimit(rowsPerPage) }}>{contextOnly ? '显示全文' : '仅显示改动'}</button>}
      <button type="button" className="icon-button" aria-label="退出对比" title="退出对比" onClick={onClose}><X size={15} /></button>
    </div>
    {failure ? <p className="artifact-warning" role="alert">{failure}</p> :
      !target ? <p className="artifact-diff-empty">选择一份 Markdown 或文本文件，对照查看两份内容。</p> :
      !other ? <p className="artifact-diff-empty" role="status">正在读取对比文件…</p> : other.text == null
        ? <p className="artifact-warning" role="alert">无法将此文件作为文本进行对比。</p> : <>
          {(large || before.truncated || after?.truncated) && <div className="artifact-warning" role="status">文件过长，当前比较开头 {diffInputLimit.toLocaleString('zh-CN')} 个字符以内可读取的内容。</div>}
          <div className="artifact-diff-grid artifact-diff-head">
            <div title={before.path}><strong>{before.name}</strong><span>−{changes.before.length}</span></div>
            <div title={after?.path}><strong>{after?.name}</strong><span>+{changes.after.length}</span></div>
          </div>
          {!changes.before.length && !changes.after.length && <p className="artifact-diff-empty" role="status">所比较的内容相同。</p>}
          {showRendered ? <div className="artifact-diff-grid artifact-diff-rendered">
            <article className="session-message-body before"><Markdown text={(before.text || '').slice(0, diffInputLimit)} changedLines={changes.before} /></article>
            <article className="session-message-body after"><Markdown text={(after?.text || '').slice(0, diffInputLimit)} changedLines={changes.after} /></article>
          </div> : <>
            <div className="artifact-diff-grid" aria-label="并排文本差异">
              {displayed.slice(0, rowLimit).map((row, index) => 'hidden' in row
                ? <div className="artifact-diff-skip" key={index}>折叠 {row.hidden} 行相同内容</div>
                : <div className="artifact-diff-row" key={index}>
                  <DiffCell line={row.left} side="before" changed={row.changed} />
                  <DiffCell line={row.right} side="after" changed={row.changed} />
                </div>)}
            </div>
            {displayed.length > rowLimit && <button type="button" className="button secondary compact artifact-diff-more"
              onClick={() => setRowLimit(rowLimit + rowsPerPage)}>继续显示差异 · {rowLimit} / {displayed.length}</button>}
          </>}
        </>}
  </div>
}
