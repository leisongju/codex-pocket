import { useEffect, useState } from 'react'
import { Dialog, errorText } from './components'
import { pocket, type CodexSkill, type SkillReference } from './desktop'

export function CodexSkillPicker({ host, cwd, query, selected, onChoose, onClose }: {
  host?: string
  cwd: string
  query: string
  selected: SkillReference[]
  onChoose: (skill: SkillReference) => void
  onClose: () => void
}) {
  const [search, setSearch] = useState(query)
  const [catalog, setCatalog] = useState<CodexSkill[]>()
  const [failure, setFailure] = useState('')

  useEffect(() => {
    let attached = true
    void pocket.listSkills({ host, cwd }).then(
      items => { if (attached) setCatalog(items.filter(item => item.enabled !== false)) },
      error => { if (attached) setFailure(errorText(error)) },
    )
    return () => { attached = false }
  }, [host, cwd])

  const needle = search.trim().replace(/^\$/, '').toLocaleLowerCase()
  const options = (catalog || []).filter(skill =>
    [skill.name, skill.description].some(value => value?.toLocaleLowerCase().includes(needle)))

  return <Dialog title="Codex Skills" onClose={onClose}>
    <div className="form-stack session-skill-picker">
      <input type="search" placeholder="搜索 Skill" aria-label="搜索 Skill" value={search}
        onChange={event => setSearch(event.target.value)} />
      {failure ? <p role="alert">{failure}</p> : !catalog ? <p role="status">正在读取 Codex Skills…</p> :
        !options.length && <p>{needle ? '没有匹配的 Skill' : '此目录没有启用的 Skill'}</p>}
      {options.map(({ name, description, path }) => {
        const chosen = selected.some(skill => skill.path === path)
        const duplicate = options.some(skill => skill.name === name && skill.path !== path)
        return <button className="session-skill-choice" key={path} type="button" title={path}
          disabled={chosen || selected.length >= 12} onClick={() => onChoose({ name, path })}>
          <span><strong>${name}</strong><small>{description}</small>{duplicate && <small>{path}</small>}</span>
          {chosen && <small>已选</small>}
        </button>
      })}
    </div>
  </Dialog>
}
