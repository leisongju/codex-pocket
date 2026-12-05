import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { pocket, type KnowledgePath } from './desktop'
import { knowledgeHref } from './knowledgeReference'

interface Props {
  value: string
  change: (text: string) => void
  projectId?: string
  workspaceId?: string
  hostId?: string
  directory?: string
}

type Suggestion = KnowledgePath & { title?: string }
const normalize = (path: string) => path.replaceAll('\\', '/').replace(/\/$/, '')

export function KnowledgeMention({ value, change, projectId, workspaceId, hostId, directory }: Props) {
  const [caret, setCaret] = useState<number>()
  const query = caret === undefined || (caret < value.length && !/\s/u.test(value[caret]))
    ? undefined : /(?:^|\s)@([^\s@]{0,80})$/u.exec(value.slice(0, caret))?.[1]
  const requestKey = JSON.stringify([query, caret, projectId, hostId, directory, workspaceId])
  const listId = useId()
  const anchor = useRef<HTMLDivElement>(null)
  const [result, setResult] = useState<{ key: string; items: Suggestion[]; unavailable?: boolean }>()
  const [error, setError] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const read = useRef<symbol | null>(null)
  const matchingResult = result?.key === requestKey ? result : undefined
  const items = matchingResult?.items || []
  const expanded = query !== undefined && !dismissed && !matchingResult?.unavailable

  useLayoutEffect(() => {
    const editor = anchor.current?.previousElementSibling
    if (!(editor instanceof HTMLTextAreaElement)) return
    const updateCaret = () => {
      setCaret(document.activeElement === editor && !editor.readOnly && !editor.disabled &&
        editor.selectionStart === editor.selectionEnd ? editor.selectionStart : undefined)
    }
    const events = ['focus', 'blur', 'click', 'keyup', 'input', 'select'] as const
    events.forEach(event => editor.addEventListener(event, updateCaret))
    updateCaret()
    return () => events.forEach(event => editor.removeEventListener(event, updateCaret))
  }, [])

  useLayoutEffect(() => {
    setActiveIndex(0)
    setDismissed(false)
    setError('')
    return () => { read.current = null }
  }, [value, requestKey])

  useEffect(() => {
    let live = true
    if (query === undefined) return
    const timer = window.setTimeout(async () => {
      try {
        const team = await pocket.loadTeam()
        const cwd = normalize(directory || '')
        const environments = team.projects.flatMap(project => [
          { project, location: 'main', hostId: project.hostId, directory: project.directory },
          ...(project.environments || []).map((env, index) => ({ project, location: 'alt:' + index, ...env })),
        ])
        const matching = environments.filter(env => {
          if (projectId) return env.project.id === projectId
          const root = normalize(env.directory)
          return env.project.workspaceId === workspaceId && env.hostId === hostId && !!root && (cwd === root || cwd.startsWith(root + '/'))
        })
        const env = matching.sort((a,b) => Number(b.hostId === hostId) - Number(a.hostId === hostId) || b.directory.length - a.directory.length)[0]
        if (!live) return
        if (!env) { setResult({ key: requestKey, items: [], unavailable: true }); return }
        const lists = await Promise.allSettled([env.location, 'library'].map(async location => {
          const scope = { projectId: env.project.id, location }
          const result = await pocket.listKnowledge({ ...scope, query })
          return result.files.map(file => ({ ...scope, relative: file.relative, title: file.snippet?.match(/^#{1,6}\s+(.+)$/)?.[1] }))
        }))
        if (!live) return
        const suggestions = lists.flatMap(list => list.status === 'fulfilled' ? list.value : [])
        setResult({ key: requestKey, items: suggestions.filter(doc => doc.relative.toLocaleLowerCase().includes(query.toLocaleLowerCase()) || doc.title).slice(0, 8) })
        if (lists.every(list => list.status === 'rejected')) setError('暂时无法读取项目资料。')
      } catch (cause) {
        if (live) setError(String(cause))
      }
    }, 200)
    return () => { live = false; window.clearTimeout(timer) }
  }, [query, projectId, hostId, directory, workspaceId, requestKey])

  async function insert(item: Suggestion) {
    if (query === undefined || caret === undefined || read.current) return
    const editor = anchor.current?.previousElementSibling
    if (!(editor instanceof HTMLTextAreaElement) || editor.readOnly || editor.disabled) return
    const token = Symbol()
    read.current = token
    editor.focus()
    try {
      const doc = await pocket.readKnowledge(item)
      if (read.current !== token || !editor.isConnected || editor.value !== value ||
          editor.selectionStart !== caret || editor.selectionEnd !== caret) return
      const title = (item.title || doc.text.match(/^#\s+(.+)$/m)?.[1] || doc.relative).replace(/[[\]]/g, '')
      const link = '[' + title + '](' + knowledgeHref(item) + ')'
      const reference = hostId && doc.hostId !== hostId
        ? link + '\n\n' + doc.text.slice(0, 8000)
        : link + ' (`' + doc.absolute + '`)'
      const separator = caret === value.length ? ' ' : ''
      const nextCaret = caret - query.length - 1 + reference.length + separator.length
      const nextValue = value.slice(0, caret - query.length - 1) + reference + separator + value.slice(caret)
      change(nextValue)
      window.requestAnimationFrame(() => {
        if (editor.isConnected && document.activeElement === editor && editor.value === nextValue) {
          editor.setSelectionRange(nextCaret, nextCaret)
        }
      })
    } catch (cause) {
      if (read.current === token) setError(String(cause))
    } finally {
      if (read.current === token) read.current = null
    }
  }

  useLayoutEffect(() => {
    const editor = anchor.current?.previousElementSibling
    if (!expanded || !(editor instanceof HTMLTextAreaElement) || editor.readOnly || editor.disabled) return
    const activeId = listId + '-' + activeIndex
    editor.setAttribute('aria-controls', listId)
    if (items[activeIndex]) {
      editor.setAttribute('aria-activedescendant', activeId)
      document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        read.current = null
        setDismissed(true)
        return
      }
      if (!(editor instanceof HTMLTextAreaElement) || editor.selectionStart !== caret || editor.selectionEnd !== caret) return
      if (event.key === 'Enter' && !matchingResult && !error) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      if (!items.length || !['ArrowUp', 'ArrowDown', 'Enter'].includes(event.key)) return
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Enter') {
        const item = items[activeIndex]
        if (item) void insert(item)
      } else {
        const direction = event.key === 'ArrowUp' ? -1 : 1
        setActiveIndex((index) => (index + direction + items.length) % items.length)
      }
    }
    editor.addEventListener('keydown', onKeyDown)
    return () => {
      editor.removeEventListener('keydown', onKeyDown)
      editor.removeAttribute('aria-controls')
      editor.removeAttribute('aria-activedescendant')
    }
  })

  if (!expanded) return <div ref={anchor} hidden />
  return <div ref={anchor} className="knowledge-mention">
    <div id={listId} role="listbox" aria-label="引用项目资料" className="knowledge-mention-options">
      {items.map((item, index) => <button type="button" key={item.location + '/' + item.relative}
        id={listId + '-' + index} role="option" aria-selected={index === activeIndex} tabIndex={-1}
        className="button secondary compact" onMouseDown={event => event.preventDefault()} onClick={() => void insert(item)}>
        {item.location === 'library' ? '资料库' : '项目'} · {item.title && item.title + ' · '}{item.relative}
      </button>)}
    </div>
    {error ? <small role="alert">{error}</small> :
      !matchingResult ? <small role="status">正在查找项目资料…</small> :
      items.length === 0 && <small role="status">未找到匹配资料</small>}
  </div>
}
