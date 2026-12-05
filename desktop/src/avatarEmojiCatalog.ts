import emojiData from '@emoji-mart/data/sets/15/native.json'
import type { EmojiMartData } from '@emoji-mart/data'
import chineseData from 'emojibase-data/zh/compact.json'
import { avatarPresets, emojiCategoryNames, type AvatarPreset } from './avatarCatalog'

interface LocalizedEmoji {
  hexcode: string
  label: string
  tags?: string[]
  skins?: LocalizedEmoji[]
}

const skinToneNames: Record<string, string> = {
  '1f3fb': 'light skin tone',
  '1f3fc': 'medium light skin tone',
  '1f3fd': 'medium skin tone',
  '1f3fe': 'medium dark skin tone',
  '1f3ff': 'dark skin tone',
}
const unifiedKey = (value: string) => value.toLowerCase().split('-').filter((part) => part !== 'fe0f').join('-')
const nativeKey = (value: string) => value.replaceAll('\ufe0f', '')
const localized = new Map<string, LocalizedEmoji>()
for (const entry of chineseData as LocalizedEmoji[]) {
  localized.set(unifiedKey(entry.hexcode), entry)
  for (const skin of entry.skins || []) localized.set(unifiedKey(skin.hexcode), skin)
}

const presetsByNative = new Map(avatarPresets.map((preset) => [nativeKey(preset.value), preset]))
const merged = new Map<string, AvatarPreset>()
const { categories, emojis, aliases }: EmojiMartData = emojiData
const aliasesById = new Map<string, string[]>()
for (const [alias, id] of Object.entries(aliases)) {
  const names = aliasesById.get(id) || []
  names.push(alias.replaceAll('_', ' '))
  aliasesById.set(id, names)
}

for (const { id, emojis: categoryEmojiIds } of categories) {
  for (const emojiId of categoryEmojiIds) {
    const emoji = emojis[emojiId]
    for (const skin of emoji.skins) {
      const key = nativeKey(skin.native)
      if (merged.has(key)) continue
      const translation = localized.get(unifiedKey(skin.unified))
      const baseTranslation = localized.get(unifiedKey(emoji.skins[0].unified))
      const preset = presetsByNative.get(key)
      const tones = skin.unified.toLowerCase().split('-').flatMap((part) => skinToneNames[part] || [])
      merged.set(key, {
        value: preset?.value || skin.native,
        label: preset?.label || translation?.label || emoji.name,
        category: emojiCategoryNames[id],
        keywords: [
          preset?.keywords, translation?.label, ...(translation?.tags || []),
          baseTranslation?.label, ...(baseTranslation?.tags || []),
          emoji.name, ...emoji.keywords, ...(emoji.emoticons || []), ...(aliasesById.get(emojiId) || []),
          emojiId.replace(/[_-]/g, ' '), ...tones, tones.length && '肤色',
        ].filter(Boolean).join(' '),
      })
    }
  }
}

export const fullAvatarPresets = [
  ...merged.values(),
  ...avatarPresets.filter((preset) => !merged.has(nativeKey(preset.value))),
]
