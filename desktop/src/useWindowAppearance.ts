import { useEffect, useState } from 'react'
import type { WindowContext } from './desktop'

export function useWindowAppearance(context?: WindowContext) {
  const [systemLight, setSystemLight] = useState(() => matchMedia('(prefers-color-scheme: light)').matches)
  const theme = context?.theme === 'system' ? (systemLight ? 'light' : 'dark') : context?.theme ?? 'dark'

  useEffect(() => {
    const preference = matchMedia('(prefers-color-scheme: light)')
    const changed = (event: MediaQueryListEvent) => setSystemLight(event.matches)
    preference.addEventListener('change', changed)
    return () => preference.removeEventListener('change', changed)
  }, [])

  useEffect(() => {
    const size = context?.fontSize ?? 14
    const root = document.documentElement
    root.dataset.theme = theme
    root.dataset.density = context?.density || 'roomy'
    root.dataset.chineseFont = context?.chineseFont || 'system'
    root.style.setProperty('--chat-font-size', (context?.chatFontSize ?? 14) + 'px')
    const colors = Object.entries(context?.palette || {})
    for (const [key, color] of colors) root.style.setProperty('--' + key, color)
    root.style.fontSize = size + 'px'
    root.style.setProperty('--font-scale', String(size / 14))
    return () => { for (const [key] of colors) root.style.removeProperty('--' + key) }
  }, [theme, context?.fontSize, context?.chatFontSize, context?.density, context?.chineseFont, context?.palette])
  return theme
}
