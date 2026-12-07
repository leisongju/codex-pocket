import { Palette } from 'lucide-react'
import { markdownAppearances, setMarkdownAppearance, useMarkdownAppearance } from './markdownAppearance'
import './Controls.css'

const groups = [
  ['Pocket', ['system', 'light', 'paper', 'dark']],
  ['VS Code', ['vscode-light', 'vscode-dark']],
  ['Typora', ['typora-github', 'typora-gothic', 'typora-newsprint', 'typora-night', 'typora-pixyll', 'typora-whitey']],
] as const

export function MarkdownThemeSelect({ beforeChange, toolbar = false }: { beforeChange?: () => void; toolbar?: boolean }) {
  const theme = useMarkdownAppearance()
  return <label className={toolbar ? 'markdown-theme-control' : undefined} title="Markdown 阅读主题">
    {toolbar && <Palette size={14} aria-hidden="true" />}
    <select className="control-select" aria-label="Markdown 阅读主题" value={theme} onChange={event => {
      beforeChange?.()
      setMarkdownAppearance(event.target.value)
    }}>
      {groups.map(([label, themes]) => <optgroup key={label} label={label}>
        {themes.map(value => <option key={value} value={value}>{markdownAppearances[value]}</option>)}
      </optgroup>)}
    </select>
  </label>
}
