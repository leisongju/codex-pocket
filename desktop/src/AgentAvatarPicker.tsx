import { ChevronDown, ChevronLeft, ChevronRight, ImagePlus, RotateCcw, Search } from 'lucide-react'
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { AgentAvatar } from './AgentAvatar'
import { avatarPresets, emojiCategoryNames, glyphForAvatar, recommendedAvatarValues, type AvatarPreset } from './avatarCatalog'
import './AgentAvatarPicker.css'

const categories = [...Object.values(emojiCategoryNames), '线条图标']
const recommendedCategory = '推荐表情'
const pageSize = 80
const toPickerPreset = (preset: AvatarPreset) => ({
  ...preset,
  Glyph: glyphForAvatar(preset.value),
  search: [preset.value, preset.label, preset.category, preset.keywords].join(' ').normalize('NFKC').toLowerCase(),
})
const initialPresets = avatarPresets.map(toPickerPreset)
const recommendedPresets = recommendedAvatarValues.flatMap((value) => initialPresets.find((preset) => preset.value === value) ?? [])
let fullPresets: ReturnType<typeof toPickerPreset>[] | undefined

function isAutomaticIcon(value: string) {
  return !value || value === 'auto:classic' || value === 'auto:v2'
}

function randomEmojiIcon(previous = '') {
  const choices = recommendedAvatarValues.filter((value) => value !== previous)
  return `emoji:${choices[Math.floor(Math.random() * choices.length)]}`
}

const imagePrefix = 'data:image/webp;base64,'
const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

async function avatarImage(file: File) {
  if (!imageTypes.includes(file.type) && (file.type || !/\.(?:png|jpe?g|webp|gif)$/i.test(file.name))) {
    throw new Error('请选择 PNG、JPEG、WebP 或 GIF 图片。')
  }
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error('无法读取图片，请换一张再试。') })
  try {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 96
    const context = canvas.getContext('2d')
    if (!context) throw new Error('当前环境无法处理图片头像。')
    const side = Math.min(bitmap.width, bitmap.height)
    context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 96, 96)
    const encoded = canvas.toDataURL('image/webp', .88)
    if (!encoded.startsWith(imagePrefix)) throw new Error('当前环境无法生成 WebP 头像。')
    const bytes = atob(encoded.slice(imagePrefix.length)).length
    if (bytes > 32 * 1024) throw new Error('处理后的图片过大，请换一张再试。')
    return encoded
  } finally {
    bitmap.close()
  }
}

export function AgentAvatarPicker({ identity, initialIcon = '', randomizeInitial = false }: {
  identity: string
  initialIcon?: string
  randomizeInitial?: boolean
}) {
  const panelId = useId()
  const [icon, setIcon] = useState(() => randomizeInitial && isAutomaticIcon(initialIcon) ? randomEmojiIcon() : initialIcon)
  const [open, setOpen] = useState(false)
  const [category, setCategory] = useState(recommendedCategory)
  const [query, setQuery] = useState('')
  const [focused, setFocused] = useState('')
  const [page, setPage] = useState(0)
  const [presets, setPresets] = useState(() => fullPresets || initialPresets)
  const [loadFailed, setLoadFailed] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [imageError, setImageError] = useState('')
  const picker = useRef<HTMLFieldSetElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const grid = useRef<HTMLDivElement>(null)
  const imageInput = useRef<HTMLInputElement>(null)
  const uploadAttempt = useRef<symbol | null>(null)
  const stored = icon.trim()
  const automatic = isAutomaticIcon(stored)
  const hasImage = stored.startsWith(imagePrefix)
  const current = automatic ? '' : stored.replace(/^emoji:/, '').trim()
  const selected = presets.find(({ value }) => value === current)
  const manual = automatic || hasImage || selected?.Glyph ? '' : icon.replace(/^emoji:/, '')
  const terms = query.normalize('NFKC').toLowerCase().trim().split(/\s+/).filter(Boolean)
  const isRecommended = category === recommendedCategory && !terms.length
  const matchingCategory = category === recommendedCategory ? '' : category
  const loading = !isRecommended && matchingCategory !== '线条图标' && presets === initialPresets && !loadFailed
  const matching = !open || loading ? [] : isRecommended ? recommendedPresets : presets.filter((preset) =>
    (!matchingCategory || preset.category === matchingCategory) && terms.every((term) => preset.search.includes(term)))
  const pageCount = Math.max(1, Math.ceil(matching.length / pageSize))
  const pageIndex = Math.min(page, pageCount - 1)
  const results = matching.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize)
  const tabbable = results.find(({ value }) => value === (focused || current))?.value || results[0]?.value

  useEffect(() => {
    if (!open) return
    search.current?.focus()
    function handleOutsidePointer(event: PointerEvent) {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', handleOutsidePointer)
    return () => document.removeEventListener('pointerdown', handleOutsidePointer)
  }, [open])

  useEffect(() => {
    if (!open || isRecommended || matchingCategory === '线条图标' || presets !== initialPresets || loadFailed) return
    let live = true
    void import('./avatarEmojiCatalog').then(({ fullAvatarPresets }) => {
      fullPresets ??= fullAvatarPresets.map(toPickerPreset)
      if (live) setPresets(fullPresets)
    }).catch(() => { if (live) setLoadFailed(true) })
    return () => { live = false }
  }, [open, isRecommended, matchingCategory, presets, loadFailed])

  useEffect(() => () => { uploadAttempt.current = null }, [])

  function close(restoreFocus: boolean) {
    if (restoreFocus) trigger.current?.focus()
    setOpen(false)
  }

  function toggle() {
    if (open) { close(true); return }
    setCategory(recommendedCategory)
    setQuery('')
    setFocused('')
    setPage(0)
    setLoadFailed(false)
    setOpen(true)
  }

  function choose(value: string) {
    uploadAttempt.current = null
    setUploading(false)
    setImageError('')
    setIcon(value)
    close(true)
  }

  async function chooseImage(file: File) {
    const attempt = Symbol()
    uploadAttempt.current = attempt
    setUploading(true)
    setImageError('')
    try {
      const value = await avatarImage(file)
      if (uploadAttempt.current === attempt) choose(value)
    } catch (error) {
      if (uploadAttempt.current === attempt) setImageError(error instanceof Error ? error.message : '无法处理图片头像。')
    } finally {
      if (uploadAttempt.current === attempt) {
        uploadAttempt.current = null
        setUploading(false)
      }
    }
  }

  function moveFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!grid.current || event.altKey || event.ctrlKey || event.metaKey) return
    const columns = getComputedStyle(grid.current).gridTemplateColumns.trim().split(/\s+/).length
    const targets: Record<string, number> = {
      ArrowLeft: index - 1,
      ArrowRight: index + 1,
      ArrowUp: index - columns,
      ArrowDown: index + columns,
      Home: 0,
      End: results.length - 1,
    }
    const next = targets[event.key]
    if (typeof next !== 'number') return
    event.preventDefault()
    grid.current.querySelectorAll('button')[Math.max(0, Math.min(next, results.length - 1))]?.focus()
  }

  return <fieldset className="agent-avatar-picker" ref={picker}
    onBlur={(event) => {
      const next = event.relatedTarget
      if (open && next && next !== event.currentTarget.closest('[role="dialog"]') && !event.currentTarget.contains(next)) close(false)
    }}
    onKeyDown={(event) => {
      if (event.key !== 'Escape' || !open) return
      event.stopPropagation()
      if (event.nativeEvent.isComposing) return
      event.preventDefault()
      close(true)
    }}>
    <legend>头像</legend>
    <div className="agent-avatar-picker-field">
      <button ref={trigger} type="button" className="button secondary agent-avatar-picker-trigger"
        aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={toggle}>
        <AgentAvatar identity={identity} icon={icon} size={25} />选择头像<ChevronDown className="agent-avatar-picker-chevron" aria-hidden="true" size={13} />
      </button>
      <input name="icon" type="hidden" value={icon} />
      <input ref={imageInput} type="file" accept={imageTypes.join(',')} aria-label="上传头像图片" hidden
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) void chooseImage(file)
        }} />
      <input aria-label="手动输入头像" value={manual} maxLength={40}
        placeholder={hasImage ? '已选图片 · 可粘贴表情' : selected?.Glyph ? selected.label + ' · 可粘贴表情' : '可粘贴表情'}
        onBlur={() => { if (randomizeInitial && !icon.trim()) setIcon(randomEmojiIcon()) }}
        onPaste={(event) => {
          if (event.clipboardData.getData('text').trim().startsWith('data:')) {
            event.preventDefault()
            setImageError('请用「上传图片」选择头像文件。')
          }
        }}
        onChange={(event) => {
          uploadAttempt.current = null
          setUploading(false)
          setImageError('')
          setIcon(event.target.value)
        }} />
    </div>
    {imageError && <small className="agent-avatar-picker-error" role="alert">{imageError}</small>}
    {open && <div className="agent-avatar-picker-panel" id={panelId}>
      <div className="agent-avatar-picker-tools">
        <div className="agent-avatar-picker-search">
          <Search aria-hidden="true" size={14} />
          <input ref={search} type="search" aria-label="搜索头像" placeholder="搜索表情或图标"
            value={query} onChange={(event) => { setQuery(event.target.value); setFocused(''); setPage(0) }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter') event.preventDefault()
              if (event.key === 'ArrowDown' && tabbable) {
                event.preventDefault()
                grid.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]')?.focus()
              }
            }} />
        </div>
        <select aria-label="头像分类" value={category} onChange={(event) => { setCategory(event.target.value); setFocused(''); setPage(0) }}>
          <option value={recommendedCategory}>{recommendedCategory}</option>
          <option value="">全部分类</option>
          {categories.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
        <button type="button" className="button secondary compact agent-avatar-picker-upload" disabled={uploading}
          onClick={() => imageInput.current?.click()}>
          <ImagePlus size={14} aria-hidden="true" />{uploading ? '处理图片…' : '上传图片'}
        </button>
      </div>
      <div className="agent-avatar-picker-grid" ref={grid} role="group" aria-label="头像选项" aria-busy={loading}>
        {results.map(({ value, label, Glyph }, index) => <button key={value} type="button" aria-label={label} title={label}
          aria-pressed={value === current} tabIndex={value === tabbable ? 0 : -1}
          onFocus={() => setFocused(value)} onKeyDown={(event) => moveFocus(event, index)} onClick={() => choose(Glyph ? value : `emoji:${value}`)}>
          {Glyph ? <Glyph size={18} aria-hidden="true" /> : <span aria-hidden="true">{value}</span>}
        </button>)}
      </div>
      <div className="agent-avatar-picker-footer">
        <span role="status">{loading ? '正在加载表情…' : loadFailed ? '已显示常用头像' : matching.length ? `${matching.length} 个选项` : '没有匹配的头像'}</span>
        {pageCount > 1 && <div className="agent-avatar-picker-pages" role="group" aria-label="头像分页">
          <button type="button" className="button text-button" aria-label="上一页" disabled={pageIndex === 0}
            onClick={() => { setPage(pageIndex - 1); setFocused(''); if (grid.current) grid.current.scrollTop = 0 }}>
            <ChevronLeft size={14} aria-hidden="true" />
          </button>
          <span aria-live="polite">{pageIndex + 1} / {pageCount}</span>
          <button type="button" className="button text-button" aria-label="下一页" disabled={pageIndex >= pageCount - 1}
            onClick={() => { setPage(pageIndex + 1); setFocused(''); if (grid.current) grid.current.scrollTop = 0 }}>
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>}
        <button type="button" className="button text-button" onClick={() => choose(randomEmojiIcon(current))}>
          <RotateCcw aria-hidden="true" size={13} />随机换一个
        </button>
      </div>
    </div>}
  </fieldset>
}
