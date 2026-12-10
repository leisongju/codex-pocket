import { useEffect, useState } from 'react'

const storageKey = 'pocket.personal-preferences'
export const navigationEntries = ['tasks', 'flows', 'sessions', 'automations', 'team', 'knowledge'] as const
export type PersonalNav = (typeof navigationEntries)[number]
type NavigationPreference = { order: PersonalNav[]; hidden: PersonalNav[] }
export type PersonalPreferences = { lineHeight: number; codeSize: number; navigation: Record<string, NavigationPreference> }
const baseline: PersonalPreferences = { lineHeight: 1.65, codeSize: 0, navigation: {} }

export function normalizePersonalPreferences(value: unknown): PersonalPreferences {
  if (!value || typeof value !== 'object') return baseline
  const data = value as Partial<PersonalPreferences>
  const navigation: PersonalPreferences['navigation'] = Object.create(null)
  const recognized = (key: unknown): key is PersonalNav => typeof key === 'string' && navigationEntries.some(id => id === key)
  for (const [id, preferred] of Object.entries(data.navigation || {}).slice(0, 100)) {
    if (!/^[\w-]{1,128}$/.test(id) || !preferred || !Array.isArray(preferred.order) || !Array.isArray(preferred.hidden)) continue
    navigation[id] = { order: [...new Set([...preferred.order.filter(recognized), ...navigationEntries])], hidden: [...new Set(preferred.hidden.filter(recognized))] }
  }
  return { navigation,
    lineHeight: typeof data.lineHeight === 'number' && data.lineHeight >= 1.4 && data.lineHeight <= 2.1 ? data.lineHeight : baseline.lineHeight,
    codeSize: typeof data.codeSize === 'number' && data.codeSize >= 11 && data.codeSize <= 24 ? data.codeSize : baseline.codeSize }
}

function readPersonalPreferences() {
  try { return normalizePersonalPreferences(JSON.parse(localStorage.getItem(storageKey) || 'null')) }
  catch { return baseline }
}

export function savePersonalPreferences(value: PersonalPreferences) {
  localStorage.setItem(storageKey, JSON.stringify(normalizePersonalPreferences(value)))
  window.dispatchEvent(new Event(storageKey))
}

export function usePersonalPreferences() {
  const [value, setValue] = useState(readPersonalPreferences)
  useEffect(() => {
    const refresh = () => setValue(readPersonalPreferences())
    const onStorage = (event: StorageEvent) => { if (event.key === storageKey || event.key === null) refresh() }
    window.addEventListener(storageKey, refresh)
    window.addEventListener('storage', onStorage)
    return () => { window.removeEventListener(storageKey, refresh); window.removeEventListener('storage', onStorage) }
  }, [])
  return value
}
