import type { CodexModel } from './desktop'

export const effortLabels: Record<string, string> = {
  none: '无', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高', ultra: '超高', persistent: '持续推理',
}

export function tierLabel(id: string, name?: string) {
  const names = [id, name].map(value => (value || '').toLowerCase().replace(/[^a-z]/g, ''))
  if (names.includes('unknown')) return '默认'
  if (id === 'default') return '标准'
  if (names.includes('ultrafast')) return '超快'
  if (names.includes('priority') || names.includes('fast')) return '快速'
  return name || id
}

export function modelTiers(model?: CodexModel) {
  const tiers = model?.serviceTiers?.length ? model.serviceTiers : model?.supportedServiceTiers || []
  const distinct = new Map<string, string>()
  for (const tier of tiers) {
    const id = typeof tier === 'string' ? tier : tier.id
    if (id) distinct.set(id, tierLabel(id, typeof tier === 'string' ? undefined : tier.displayName || tier.name))
  }
  if (distinct.size && !distinct.has('default')) distinct.set('default', '标准')
  return [...distinct].map(([id, name]) => ({ id, name }))
}
