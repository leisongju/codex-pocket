import { Atom, Bot, Box, CodeXml, Cpu, FlaskConical, ScanFace, Sparkles, Telescope, Terminal, Waypoints, Workflow } from 'lucide-react'
import type { NativeAgent } from './nativeAgents'
import './AgentAvatar.css'

export type AgentIdentity = { identity: string; icon?: string }

const glyphs = [Bot, ScanFace, CodeXml, Cpu, Atom, Sparkles, FlaskConical, Terminal, Box, Telescope, Workflow, Waypoints]
const hues = [255, 175, 285, 38, 218, 332, 152, 55, 198, 310, 89, 12]

export function AgentAvatar({ identity, icon, size = 24 }: AgentIdentity & { size?: number }) {
  let hash = 0
  for (const character of identity) {
    hash = (Math.imul(hash, 31) + (character.codePointAt(0) ?? 0)) >>> 0
  }
  const isDefault = identity === 'Codex'
  const Glyph = isDefault ? Bot : glyphs[hash % glyphs.length]
  const hue = hues[Math.floor(hash / glyphs.length) % hues.length]
  const customIcon = icon?.trim().replace(/^emoji:/, '').trim()

  return <span className="agent-avatar" aria-hidden="true"
    style={{ width: size, height: size, fontSize: size * .63, color: isDefault ? 'var(--muted)' : `light-dark(oklch(.44 .12 ${hue}), oklch(.82 .11 ${hue}))` }}>
    {customIcon || <Glyph size={size * .62} />}
  </span>
}

export function NativeAgentBadges({ agents }: { agents?: NativeAgent[] }) {
  if (!agents?.length) return null
  return <div className="native-agent-badges">
    {agents.map((agent) => <span key={agent.id}>
      <AgentAvatar identity={agent.id} size={17} />{agent.name || '子代理 ' + agent.id.slice(0, 8)}
    </span>)}
  </div>
}
