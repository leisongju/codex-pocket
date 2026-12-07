import { Check, Minus, Monitor, Moon, Plus, Sun } from 'lucide-react'
import { useState } from 'react'
import { Shortcuts } from './Shortcuts'
import { MarkdownThemeSelect } from './MarkdownThemeSelect'
import type { AppearancePalette, AppearancePatch, WindowContext } from './desktop'
import './Controls.css'

const themes = [
  { id: 'light', label: '浅色', icon: Sun },
  { id: 'dark', label: '深色', icon: Moon },
  { id: 'system', label: '跟随系统', icon: Monitor },
] as const

const colors = [
  { label: '默认', value: null },
  { label: '紫色', value: '#8d70df' },
  { label: '蓝色', value: '#4c7fc4' },
  { label: '绿色', value: '#3d9a7b' },
  { label: '橙色', value: '#c88a47' },
  { label: '玫红色', value: '#ba607d' },
] as const

const palettes: { name: string; colors: AppearancePalette }[] = [
  { name: '石墨蓝', colors: { background: '#171d25', 'sidebar-fill': '#121820', panel: '#222c38', surface: '#293546', text: '#edf3ff', 'body-text': '#dbe4f5', muted: '#a9bacf', accent: '#a4caff', 'work-lane-fill': '#1d2633' } },
  { name: '暖纸', colors: { background: '#faf5eb', 'sidebar-fill': '#f0e7d9', panel: '#fffaf1', surface: '#f5ede2', text: '#302822', 'body-text': '#453a31', muted: '#69584b', accent: '#86522f', 'work-lane-fill': '#f4eada' } },
]

function FontSizeControl({ label, value, onChange }: { label: string; value: number; onChange: (size: number) => void }) {
  return <div className="font-picker" role="group" aria-label={label}>
    <button type="button" aria-label={'减小' + label} disabled={value <= 11} onClick={() => onChange(value - 1)}><Minus size={15} /></button>
    <select className="control-select" aria-label={label} value={value} onChange={event => onChange(Number(event.target.value))}>
      {Array.from({ length: 14 }, (_, index) => index + 11).map(size => <option key={size} value={size}>{size} px</option>)}
    </select>
    <button type="button" aria-label={'增大' + label} disabled={value >= 24} onClick={() => onChange(value + 1)}><Plus size={15} /></button>
  </div>
}

export function Appearance({ context, update }: { context: WindowContext; update: (patch: AppearancePatch) => void }) {
  const [themeError, setThemeError] = useState('')
  const [preview, setPreview] = useState<AppearancePalette>()
  const [previewTheme, setPreviewTheme] = useState<'dark' | 'light'>('dark')
  return <div className="page-scroll settings-page">
    <div className="standard-hero"><div><h1>外观设置</h1>{context.appVersion && <p>Codex Pocket {context.appVersion}</p>}</div></div>
    <div className="settings-section">
      <form className="setting-row" key={context.name || 'automatic-name'} onSubmit={(event) => {
        event.preventDefault()
        const name = String(new FormData(event.currentTarget).get('name') || '').trim()
        update({ name: name || null })
      }}>
        <div><h2>窗口名称</h2><p>自动名称取自本窗口首次打开的项目</p></div>
        <div className="window-name-setting">
          <input aria-label="窗口名称" name="name" maxLength={80} defaultValue={context.name || ''}
            placeholder={context.projectName || '自动名称'} />
          <button type="submit" className="button secondary compact">保存</button>
        </div>
      </form>
      <div className="setting-row">
        <div><h2>主题</h2><p>适用于所有窗口</p></div>
        <div className="segmented-control" role="group" aria-label="主题">
          {themes.map(({ id, label, icon: Icon }) => <button
            type="button" key={id} className={context.theme === id ? 'selected' : ''}
            aria-pressed={context.theme === id} onClick={() => update({ theme: id, palette: null })}>
            <Icon size={15} />{label}
          </button>)}
        </div>
      </div>
      <div className="setting-row">
        <div><h2>界面字号</h2><p>调整任务、导航和菜单文字</p></div>
        <FontSizeControl label="界面字号" value={context.fontSize} onChange={fontSize => update({ fontSize })} />
      </div>
      <div className="setting-row">
        <div><h2>聊天字号</h2><p className="appearance-chat-sample">对话正文预览</p></div>
        <FontSizeControl label="聊天字号" value={context.chatFontSize ?? 14} onChange={chatFontSize => update({ chatFontSize })} />
      </div>
      <div className="setting-row">
        <div><h2>中文字体</h2><p>适用于导航与阅读正文</p></div>
        <select className="control-select" aria-label="中文字体" value={context.chineseFont ?? 'system'} onChange={(event) => update({ chineseFont: event.target.value as WindowContext['chineseFont'] })}>
          <option value="system">跟随系统</option><option value="sans">黑体</option><option value="serif">宋体</option>
        </select>
      </div>
      <div className="setting-row">
        <div><h2>界面密度</h2><p>调整会话、侧栏与任务卡的间距</p></div>
        <select className="control-select" aria-label="界面密度" value={context.density ?? 'roomy'} onChange={(event) => update({ density: event.target.value as WindowContext['density'] })}>
          <option value="compact">紧凑</option><option value="roomy">宽松</option>
        </select>
      </div>
      <div className="setting-row">
        <div><h2>Markdown 阅读主题</h2><p>用于分屏和独立窗口的文档预览</p></div>
        <MarkdownThemeSelect />
      </div>
      <div className="setting-row">
        <div><h2>配色主题</h2><p>预览内置配色，或导入 JSON 颜色表</p></div>
        <div className="appearance-palettes">
          {palettes.map(({ name, colors }, index) => <button key={name} type="button" className="button secondary compact" onClick={() => {
            setPreviewTheme(index === 0 ? 'dark' : 'light')
            setPreview(colors)
            setThemeError('')
          }}>{name}</button>)}
          <label className="button secondary compact">导入 JSON<input type="file" accept=".json,application/json" onChange={async (event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (!file) return
            setThemeError('')
            try {
              if (file.size > 16000) throw new Error('主题文件最多 16 KB。')
              const value = JSON.parse(await file.text())
              const keys = new Set(['background', 'sidebar-fill', 'panel', 'surface', 'text', 'body-text', 'muted', 'accent', 'work-lane-fill', 'work-card-fill'])
              const colors = value.colors || value
              if (Object.keys(colors).length === 0 || Object.entries(colors).some(([key, color]) => !keys.has(key) || typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color))) {
                throw new Error('颜色表需使用受支持的名称和六位十六进制色值。')
              }
              setPreviewTheme(value.mode === 'light' ? 'light' : 'dark')
              setPreview(colors)
            } catch (error) { setThemeError(error instanceof Error ? error.message : '无法读取主题。') }
          }} /></label>
          {context.palette && <button type="button" className="button secondary compact" onClick={() => update({ palette: null })}>恢复默认配色</button>}
        </div>
      </div>
      {themeError && <p role="alert" className="appearance-theme-error">{themeError}</p>}
      {preview && <div className="setting-row">
        <div className="appearance-sample" style={{ background: preview.background, borderColor: preview['sidebar-fill'], color: preview.text }}>
          <strong>主题预览</strong><span style={{ background: preview.panel, color: preview.accent }}>当前选项</span>
        </div>
        <div className="appearance-palettes">
          <button type="button" className="button secondary compact" onClick={() => setPreview(undefined)}>取消</button>
          <button type="button" className="button primary compact" onClick={() => { update({ palette: preview, theme: previewTheme }); setPreview(undefined) }}>应用配色</button>
        </div>
      </div>}
      <div className="setting-row color-setting">
        <div><h2>窗口顶栏颜色</h2><p>仅应用到当前窗口</p></div>
        <div className="window-color-picker" role="group" aria-label="窗口顶栏颜色">
          {colors.map(({ label, value }) => <button type="button" key={label} aria-label={label} aria-pressed={context.color === value}
            className={'color-swatch' + (context.color === value ? ' selected' : '')}
            style={value ? { background: value } : undefined} title={label}
            onClick={() => update({ color: value })}>
            {context.color === value && <Check size={14} />}
          </button>)}
          <label className="custom-color" title="自定义颜色"><input type="color" aria-label="自定义顶栏颜色"
            value={context.color ?? '#8d70df'} onChange={(event) => update({ color: event.target.value })} /></label>
        </div>
      </div>
    </div>
    <Shortcuts />
  </div>
}
