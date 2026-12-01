import { Check, Minus, Monitor, Moon, Plus, Sun } from 'lucide-react'
import type { AppearancePatch, WindowContext } from './desktop'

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

export function Appearance({ context, update }: { context: WindowContext; update: (patch: AppearancePatch) => void }) {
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
        <div className="theme-picker" role="group" aria-label="主题">
          {themes.map(({ id, label, icon: Icon }) => <button
            type="button" key={id} className={context.theme === id ? 'selected' : ''}
            aria-pressed={context.theme === id} onClick={() => update({ theme: id })}>
            <Icon size={15} />{label}
          </button>)}
        </div>
      </div>
      <div className="setting-row">
        <div><h2>界面字号</h2><p>同步调整会话、任务和菜单文字</p></div>
        <div className="font-picker" role="group" aria-label="界面字号">
          <button type="button" className="icon-button" aria-label="减小字号" disabled={context.fontSize <= 11} onClick={() => update({ fontSize: context.fontSize - 1 })}><Minus size={15} /></button>
          <select aria-label="选择字号" value={context.fontSize} onChange={(event) => update({ fontSize: Number(event.target.value) })}>
            {Array.from({ length: 14 }, (_, index) => index + 11).map((size) => <option key={size} value={size}>{size} px</option>)}
          </select>
          <button type="button" className="icon-button" aria-label="增大字号" disabled={context.fontSize >= 24} onClick={() => update({ fontSize: context.fontSize + 1 })}><Plus size={15} /></button>
        </div>
      </div>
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
  </div>
}
