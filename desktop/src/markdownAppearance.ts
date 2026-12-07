import { useSyncExternalStore } from 'react'

const preference = 'pocket.markdown-appearance'
const changeEvent = 'pocket-markdown-appearance'
export const markdownAppearances = {
  system: '跟随应用',
  light: '清爽浅色',
  paper: '暖纸',
  dark: '墨夜',
  'vscode-light': 'VS Code Light',
  'vscode-dark': 'VS Code Dark',
  'typora-github': 'Typora GitHub',
  'typora-gothic': 'Typora Gothic',
  'typora-newsprint': 'Typora Newsprint',
  'typora-night': 'Typora Night',
  'typora-pixyll': 'Typora Pixyll',
  'typora-whitey': 'Typora Whitey',
} as const

type MarkdownAppearance = keyof typeof markdownAppearances

function read(): MarkdownAppearance {
  try {
    const value = localStorage.getItem(preference)
    return value && Object.hasOwn(markdownAppearances, value) ? value as MarkdownAppearance : 'system'
  } catch {
    return 'system'
  }
}

let current = read()
const snapshot = () => current

function subscribe(update: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === null || event.key === preference) {
      current = read()
      update()
    }
  }
  window.addEventListener(changeEvent, update)
  window.addEventListener('storage', storage)
  return () => {
    window.removeEventListener(changeEvent, update)
    window.removeEventListener('storage', storage)
  }
}

export function useMarkdownAppearance() {
  return useSyncExternalStore(subscribe, snapshot)
}

export function setMarkdownAppearance(value: string) {
  if (!Object.hasOwn(markdownAppearances, value)) return
  current = value as MarkdownAppearance
  try { localStorage.setItem(preference, value) } catch { /* Keep it for this window if storage is unavailable. */ }
  window.dispatchEvent(new Event(changeEvent))
}
