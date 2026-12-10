import { Check, Minus, Monitor, Moon, Plus, Sun } from 'lucide-react'
import { useState } from 'react'
import { exportShortcuts, importShortcuts, Shortcuts } from './Shortcuts'
import { MarkdownThemeSelect } from './MarkdownThemeSelect'
import { loadLocalWork, saveLocalWork } from './workFeatures'
import { navigationEntries, normalizePersonalPreferences, savePersonalPreferences, usePersonalPreferences, type PersonalNav, type PersonalPreferences } from './personalPreferences'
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

const navLabels: Record<PersonalNav, string> = { tasks: '工作', flows: '工作流', sessions: '会话', automations: '自动化', team: 'Agent', knowledge: '资料' }

export function Appearance({ context, workspaceId, update }: { context: WindowContext; workspaceId: string; update: (patch: AppearancePatch) => void }) {
  const personal = usePersonalPreferences()
  const navigation = personal.navigation[workspaceId] || { order: [...navigationEntries], hidden: [] }
  const saveNavigation = (order: PersonalNav[], hidden = navigation.hidden) => savePersonalPreferences({ ...personal, navigation: { ...personal.navigation, [workspaceId]: { order, hidden } } })
  const [themeError, setThemeError] = useState('')
  const [preview, setPreview] = useState<AppearancePalette>()
  const [previewTheme, setPreviewTheme] = useState<'dark' | 'light'>('dark')
  const [systemNotifications, setSystemNotifications] = useState(() => loadLocalWork('pocket.inbox.system-notifications', false))
  const [imported, setImported] = useState<{ shortcuts: unknown; personal: PersonalPreferences; display: AppearancePatch }>()
  const [preferencesError, setPreferencesError] = useState('')

  function exportPreferences() {
    const display = { density: context.density, chatFontSize: context.chatFontSize, fontSize: context.fontSize, chineseFont: context.chineseFont }
    const url = URL.createObjectURL(new Blob([JSON.stringify({ version: 1, shortcuts: exportShortcuts(), personal, display }, null, 2)], { type: 'application/json' }))
    const archive = document.createElement('a')
    archive.href = url
    archive.download = 'Codex Pocket 偏好设置.json'
    archive.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  async function readPreferences(file: File) {
    setPreferencesError('')
    try {
      if (file.size > 96_000) throw new Error('偏好设置文件过大。')
      const value = JSON.parse(await file.text())
      if (value?.version !== 1 || !value.personal || !value.shortcuts || !value.display) throw new Error('此文件不是 Codex Pocket 偏好设置。')
      const { density, chatFontSize, fontSize, chineseFont } = value.display
      const display: AppearancePatch = {
        ...(['compact', 'roomy'].includes(density) && { density }),
        ...(['system', 'sans', 'serif'].includes(chineseFont) && { chineseFont }),
        ...(Number.isInteger(fontSize) && fontSize >= 11 && fontSize <= 24 && { fontSize }),
        ...(Number.isInteger(chatFontSize) && chatFontSize >= 11 && chatFontSize <= 24 && { chatFontSize }),
      }
      setImported({ shortcuts: value.shortcuts, personal: normalizePersonalPreferences(value.personal), display })
    } catch (error) { setPreferencesError(error instanceof Error ? error.message : '无法导入设置。') }
  }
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
        <div><h2>聊天行距</h2><p className="appearance-chat-sample" style={{ lineHeight: personal.lineHeight }}>回复正文第一行<br />回复正文第二行</p></div>
        <select className="control-select" aria-label="聊天行距" value={personal.lineHeight}
          onChange={event => savePersonalPreferences({ ...personal, lineHeight: Number(event.target.value) })}>
          <option value={1.45}>紧凑</option><option value={1.65}>标准</option><option value={1.9}>宽松</option>
          {![1.45, 1.65, 1.9].includes(personal.lineHeight) && <option value={personal.lineHeight}>{personal.lineHeight}</option>}
        </select>
      </div>
      <div className="setting-row">
        <div><h2>聊天代码字号</h2><p><code style={{ fontSize: personal.codeSize || undefined }}>python train.py</code></p></div>
        <select className="control-select" aria-label="聊天代码字号" value={personal.codeSize}
          onChange={event => savePersonalPreferences({ ...personal, codeSize: Number(event.target.value) })}>
          <option value={0}>跟随聊天</option>{Array.from({ length: 14 }, (_, index) => index + 11).map(size => <option key={size} value={size}>{size} px</option>)}
        </select>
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
      {context.platform === 'darwin' && <div className="setting-row">
        <div><h2>系统通知</h2><p>点击通知可打开未读回复或待验收任务</p></div>
        <label><input type="checkbox" aria-label="启用系统通知" checked={systemNotifications} onChange={event => {
          const enabled = event.target.checked
          setSystemNotifications(enabled)
          saveLocalWork('pocket.inbox.system-notifications', enabled)
        }} />启用</label>
      </div>}
      <details className="setting-row"><summary>主侧栏入口</summary>
        {navigation.order.map((id, index) => <div className="setting-row" key={id}>
          <label><input type="checkbox" checked={!navigation.hidden.includes(id)} onChange={event => {
            saveNavigation(navigation.order, event.target.checked ? navigation.hidden.filter(item => item !== id) : [...navigation.hidden, id])
          }} />{navLabels[id]}</label>
          {[-1, 1].map(delta => <button type="button" className="button secondary compact" key={delta} disabled={index + delta < 0 || index + delta >= navigation.order.length}
            aria-label={(delta < 0 ? '上移' : '下移') + navLabels[id]} onClick={() => {
              const order = [...navigation.order]
              ;[order[index], order[index + delta]] = [order[index + delta], order[index]]
              saveNavigation(order)
            }}>{delta < 0 ? '上移' : '下移'}</button>)}
        </div>)}
      </details>
      <div className="setting-row">
        <div><h2>个人偏好备份</h2><p>快捷键、显示和主侧栏布局</p></div>
        <button type="button" className="button secondary compact" onClick={exportPreferences}>导出</button>
        <label className="button secondary compact">导入<input type="file" accept=".json,application/json" onChange={event => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) void readPreferences(file)
        }} /></label>
      </div>
      {preferencesError && <p role="alert" className="appearance-theme-error">{preferencesError}</p>}
      {imported && <div className="setting-row">
        <div><h2>导入预览</h2><p>行距 {personal.lineHeight} → {imported.personal.lineHeight}，侧栏设置 {Object.keys(imported.personal.navigation).length} 个工作区</p>
          <p>{imported.display.density && ('界面密度将改为' + (imported.display.density === 'compact' ? '紧凑' : '宽松'))}</p></div>
        <button type="button" className="button secondary compact" onClick={() => setImported(undefined)}>取消</button>
        <button type="button" className="button primary compact" onClick={() => {
          try { importShortcuts(imported.shortcuts); savePersonalPreferences(imported.personal); update(imported.display); setImported(undefined) }
          catch (error) { setPreferencesError(error instanceof Error ? error.message : '无法导入设置。') }
        }}>应用配置</button>
      </div>}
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
