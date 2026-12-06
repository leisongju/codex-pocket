import { Atom, Bot, Box, ChevronRight, CodeXml, Cpu, FlaskConical, ScanFace, Sparkles, Telescope, Terminal, Waypoints, Workflow } from 'lucide-react'
import type { CodexMessage } from './desktop'
import { glyphAvatarValues, glyphForAvatar } from './avatarCatalog'
import './AgentAvatar.css'

export type AgentIdentity = { identity: string; icon?: string }

// The original order keeps previously saved automatic avatars recognizable.
const classicGlyphs = [Bot, ScanFace, CodeXml, Cpu, Atom, Sparkles, FlaskConical, Terminal, Box, Telescope, Workflow, Waypoints]
const hues = [255, 175, 285, 38, 218, 332, 152, 55, 198, 310, 89, 12]

export function AgentAvatar({ identity, icon, size = 24 }: AgentIdentity & { size?: number }) {
  let hash = 0
  for (const character of identity) {
    hash = (Math.imul(hash, 31) + (character.codePointAt(0) ?? 0)) >>> 0
  }
  const isDefault = identity === 'Codex'
  const trimmedIcon = icon?.trim()
  if (trimmedIcon?.startsWith('data:image/webp;base64,')) {
    return <span className="agent-avatar" aria-hidden="true" style={{ width: size, height: size }}>
      <img src={trimmedIcon} alt="" draggable={false} />
    </span>
  }
  const classic = trimmedIcon === 'auto:classic'
  const automaticGlyph = classic ? classicGlyphs[hash % classicGlyphs.length] : glyphForAvatar(glyphAvatarValues[hash % glyphAvatarValues.length])
  const Glyph = glyphForAvatar(trimmedIcon) ?? (isDefault ? Bot : automaticGlyph ?? Bot)
  const automatic = !trimmedIcon || classic || trimmedIcon === 'auto:v2'
  const paletteSize = automatic && !classic ? glyphAvatarValues.length : classicGlyphs.length
  const hue = hues[Math.floor(hash / paletteSize) % hues.length]
  const customIcon = automatic || trimmedIcon.startsWith('glyph:') ? undefined : trimmedIcon.replace(/^emoji:/, '').trim()

  return <span className="agent-avatar" aria-hidden="true"
    style={{ width: size, height: size, fontSize: size * .63, color: isDefault ? 'var(--muted)' : `light-dark(oklch(.44 .12 ${hue}), oklch(.82 .11 ${hue}))` }}>
    {customIcon || <Glyph size={size * .62} />}
  </span>
}

const nativeAgentLabels: Record<string, string> = {
  pendingInit: '正在准备', running: '运行中', completed: '已完成', errored: '失败', interrupted: '已中断',
  shutdown: '已关闭', notFound: '状态不可用',
}

export function NativeAgentBadges({ agents, onOpen }: { agents?: CodexMessage['nativeAgents']; onOpen?: (id: string) => void }) {
  if (!agents?.length) return null
  return <div className="native-agent-badges">
    {agents.map((agent) => {
      const name = agent.name || '子代理 ' + agent.id.slice(0, 8)
      const status = nativeAgentLabels[agent.status || ''] || '已发现'
      const label = <><AgentAvatar identity={agent.id} size={17} /><span>{name}</span><small>{status}</small></>
      return onOpen
        ? <button type="button" key={agent.id} className="native-agent-badge" onClick={() => onOpen(agent.id)}
          title={agent.id} aria-label={'打开子代理会话 ' + name + ' · ' + status + ' · ' + agent.id}>{label}<ChevronRight size={12} /></button>
        : <span key={agent.id} className="native-agent-badge" title={agent.id}>{label}</span>
    })}
  </div>
}
