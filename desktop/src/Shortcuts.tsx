import { useEffect, useState } from 'react'

const keyName = 'pocket.shortcuts'
const actions = [
  { id: 'search', label: '搜索工作台', defaultKey: 'Mod+K' },
  { id: 'new-chat', label: '新建会话标签页', defaultKey: 'Mod+Shift+T' },
  { id: 'reopen-tab', label: '恢复关闭的标签页', defaultKey: 'Mod+Alt+T' },
  { id: 'quick-chat', label: '打开看板快捷会话', defaultKey: 'Mod+Shift+M' },
  { id: 'workspace-assistant', label: '打开工作台 Agent', defaultKey: 'Mod+Shift+J' },
] as const
export type ShortcutAction = typeof actions[number]['id']
const isMac = navigator.platform.startsWith('Mac')
const reserved = new Set(['Mod+N', 'Mod+W', 'Mod+Shift+W', 'Mod+,', 'Mod+\\', 'Mod+Alt+\\', 'Mod+[', 'Mod+]', 'Mod+Q', 'Mod+C', 'Mod+V', 'Mod+X', 'Mod+A', 'Mod+Z', 'Mod+Shift+Z', 'Mod+R', 'Mod+F', 'Mod+H', 'Mod+M', 'Mod+Tab', 'Alt+F4',
  'Mod+0', 'Mod+-', 'Mod+=', 'Mod+Shift++', 'Mod+ArrowLeft', 'Mod+ArrowRight', 'Alt+ArrowLeft', 'Alt+ArrowRight', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Mod+Alt+[', 'Mod+Alt+]',
  ...(isMac ? ['Ctrl+W', 'Mod+Ctrl+F', 'Mod+Alt+H', 'Ctrl+ArrowLeft', 'Ctrl+ArrowRight'] : ['Mod+Y']),
])

function shortcut(event: KeyboardEvent) {
  if (event.isComposing || event.repeat || ['Alt', 'Shift', 'Meta', 'Control', 'Escape'].includes(event.key)) return ''
  const mod = isMac ? event.metaKey : event.ctrlKey
  const extra = isMac ? event.ctrlKey : event.metaKey
  if (!mod && !extra && !event.altKey) return ''
  return [mod && 'Mod', extra && (isMac ? 'Ctrl' : 'Meta'), event.altKey && 'Alt', event.shiftKey && 'Shift',
    event.key.length === 1 ? event.key.toUpperCase() : event.key].filter(Boolean).join('+')
}

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(keyName) || '{}') as Record<string, string>
    return Object.fromEntries(actions.map((action) => [action.id, saved?.[action.id] || action.defaultKey])) as Record<ShortcutAction, string>
  } catch {
    return Object.fromEntries(actions.map((action) => [action.id, action.defaultKey])) as Record<ShortcutAction, string>
  }
}

export function shortcutAction(event: KeyboardEvent): ShortcutAction | undefined {
  if (event.defaultPrevented || document.querySelector('[data-shortcut-recording]')) return
  const key = shortcut(event)
  if (!key) return
  const keys = load()
  return actions.find(({ id }) => keys[id] === key)?.id
}

const label = (key: string) => key.replace('Mod+', isMac ? '⌘' : 'Ctrl+')

export function exportShortcuts() { return load() }

export function importShortcuts(value: unknown) {
  if (!value || typeof value !== 'object') throw new Error('快捷键配置格式无效。')
  const input = value as Record<string, unknown>
  const result = Object.fromEntries(actions.map(({ id, defaultKey }) => [id, input[id] ?? defaultKey])) as Record<ShortcutAction, string>
  const entries = Object.values(result)
  if (entries.some(key => typeof key !== 'string' || !/^(?:(?:Mod|Ctrl|Meta|Alt|Shift)\+)+(?:[^\x00-\x1f]{1,16})$/.test(key) || reserved.has(key)) ||
      new Set(entries).size !== entries.length) throw new Error('快捷键存在冲突或无效组合。')
  localStorage.setItem(keyName, JSON.stringify(result))
  window.dispatchEvent(new Event('pocket-shortcuts-changed'))
}

export function useShortcutLabel(action: ShortcutAction) {
  const [value, setValue] = useState(() => label(load()[action]))
  useEffect(() => {
    const update = () => setValue(label(load()[action]))
    const storage = (event: StorageEvent) => { if (event.key === keyName || event.key === null) update() }
    window.addEventListener('storage', storage)
    window.addEventListener('pocket-shortcuts-changed', update)
    return () => {
      window.removeEventListener('storage', storage)
      window.removeEventListener('pocket-shortcuts-changed', update)
    }
  }, [action])
  return value
}

export function Shortcuts() {
  const [keys, setKeys] = useState(load)
  const [query, setQuery] = useState('')
  const [recording, setRecording] = useState<ShortcutAction>()
  const [error, setError] = useState('')
  const [conflictsOnly, setConflictsOnly] = useState(false)

  useEffect(() => {
    const refresh = (event: StorageEvent) => { if (event.key === keyName || event.key === null) setKeys(load()) }
    const changed = () => setKeys(load())
    window.addEventListener('storage', refresh)
    window.addEventListener('pocket-shortcuts-changed', changed)
    return () => { window.removeEventListener('storage', refresh); window.removeEventListener('pocket-shortcuts-changed', changed) }
  }, [])

  function write(next: Record<ShortcutAction, string>) {
    try {
      localStorage.setItem(keyName, JSON.stringify(next))
      setKeys(next)
      window.dispatchEvent(new Event('pocket-shortcuts-changed'))
      return true
    } catch { setError('无法保存快捷键。'); return false }
  }

  useEffect(() => {
    if (!recording) return
    function record(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229 || event.repeat || ['Alt', 'Shift', 'Meta', 'Control'].includes(event.key)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'Escape') { setRecording(undefined); return }
      const key = shortcut(event)
      if (!key) {
        setError('请同时按下一个修饰键和另一个键。')
        return
      }
      const conflict = actions.find(({ id }) => id !== recording && keys[id] === key)
      if (reserved.has(key) || conflict) {
        setError(conflict ? '已用于' + conflict.label + '。' : '此组合键已由系统或应用菜单使用。')
        return
      }
      if (!write({ ...keys, [recording!]: key })) return
      setRecording(undefined)
      setError('')
    }
    window.addEventListener('keydown', record, true)
    return () => window.removeEventListener('keydown', record, true)
  }, [recording, keys])

  const conflicts = Object.values(keys).filter((key, index, list) => reserved.has(key) || list.indexOf(key) !== index)

  return <section className="settings-section shortcut-settings" aria-label="快捷键" data-shortcut-recording={recording || undefined}>
    <div className="setting-row">
      <div><h2>快捷键</h2><p>编辑常用操作的组合键</p></div>
      <input aria-label="搜索快捷键" placeholder="搜索动作或按键" value={query} onChange={(event) => setQuery(event.target.value)} />
      <label><input type="checkbox" checked={conflictsOnly} onChange={event => setConflictsOnly(event.target.checked)} />只看冲突</label>
      <button type="button" className="button secondary compact" onClick={() => {
        setRecording(undefined)
        setError('')
        write(Object.fromEntries(actions.map(({ id, defaultKey }) => [id, defaultKey])) as Record<ShortcutAction, string>)
      }}>全部恢复默认</button>
    </div>
    {conflictsOnly && !conflicts.length && <p className="quiet">当前配置没有冲突。</p>}
    {actions.filter((action) => (!conflictsOnly || conflicts.includes(keys[action.id])) && (action.label + label(keys[action.id])).toLowerCase().includes(query.trim().toLowerCase())).map((action) =>
      <div className="setting-row" key={action.id}>
        <div><h2>{action.label}</h2></div>
        <button type="button" aria-pressed={recording === action.id} className="button secondary compact" onClick={() => {
          setRecording(action.id); setError('')
        }}>{recording === action.id ? '按下组合键，Esc 取消' : label(keys[action.id])}</button>
        <button type="button" className="button secondary compact" disabled={keys[action.id] === action.defaultKey}
          onClick={() => {
            const conflict = actions.find(({ id }) => id !== action.id && keys[id] === action.defaultKey)
            if (conflict) { setError('默认组合键已用于' + conflict.label + '。'); return }
            setError('')
            write({ ...keys, [action.id]: action.defaultKey })
          }}>恢复默认</button>
      </div>)}
    {(!query || '新建窗口关闭标签页设置切换分栏查找Ctrl+Tab'.toLowerCase().includes(query.toLowerCase())) && !conflictsOnly && <div className="setting-row"><div><h2>应用和分栏快捷键</h2><p>{label('Mod+N')} 新建窗口 · {label('Mod+W')} 关闭标签页 · {label('Mod+,')} 设置 · Ctrl+Tab 切换标签 · {label('Mod+F')} 查找</p></div></div>}
    {error && <p role="alert" className="appearance-theme-error">{error}</p>}
  </section>
}
