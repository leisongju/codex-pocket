import { taskCode } from './taskCodes'
import { AgentAvatar } from './AgentAvatar'
import { priorities, WorkPriorityIcon } from './WorkPriorityIcon'
import { useState, type MouseEvent } from 'react'
import { CalendarDays, ChevronRight, CircleAlert, CircleCheck, ClipboardCheck, Download, FileText, Folder, Plus } from 'lucide-react'
import type { LocalProject, TeamAgent, WorkItem } from './desktop'
import { groupedProjects } from './WorkViews'
import { workDate } from './workDates'
import { projectStates, unresolvedWorkDependencies, workBoardLane, type ProjectState } from './workFeatures'

interface Props {
  projects: LocalProject[]
  items: WorkItem[]
  prefix: string
  onProject: (id: string) => void
  onProjectMenu?: (project: LocalProject, event: MouseEvent<HTMLElement>) => void
  onTask: (id: string) => void
  onReveal: (id: string) => void
  onExport: (id: string) => void
  onCreateProject: () => void
  onDrill: (id: string, state: string, agent?: string) => void
  owners: ReadonlyMap<string, string>
  agents: ReadonlyMap<string, TeamAgent>
}

export function WorkOverview({ projects, items, prefix, onProject, onProjectMenu, onTask, onReveal, onExport, onCreateProject, onDrill, owners, agents }: Props) {
  const [status, setStatus] = useState('')
  const [presentation, setPresentation] = useState<'cards' | 'list'>('cards')
  const [includeArchived, setIncludeArchived] = useState(false)
  const [priority, setPriority] = useState('')
  const now = Date.now()
  const visible = projects.filter((project) => (includeArchived || !project.archivedAt) && (!status || (project.status || 'planned') === status) && (!priority || (project.priority || 'none') === priority))
  const relevant = items.filter(({ projectId }) => projectId ? visible.some(({ id }) => id === projectId) : !status && !priority)
  const itemsById = new Map(items.map((item) => [item.id, item]))
  const blocked = (item: WorkItem) => workBoardLane(item, unresolvedWorkDependencies(item, itemsById).length > 0) === 'blocked'
  const upcoming = relevant.filter((item) => item.dueAt && item.status !== 'done' && item.status !== 'canceled')
    .sort((a, b) => a.dueAt! - b.dueAt!).slice(0, 6)
  const delivered = relevant.filter(({ status }) => status === 'done')
    .sort((a, b) => (b.completedAt || b.updatedAt) - (a.completedAt || a.updatedAt)).slice(0, 6)
  const exceptions = relevant.filter((item) => item.status === 'review' || blocked(item)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8)
  const projectNames = new Map(projects.map(({ id, name }) => [id, name]))

  function taskRow(item: WorkItem, date?: number, overdue = false) {
    return <button type="button" className="work-overview-row" onClick={() => onTask(item.id)} key={item.id}>
      <span><strong>{item.title}</strong><small>{taskCode(item, prefix)}{item.projectId && ' · ' + (projectNames.get(item.projectId) || '项目')}</small></span>
      {date && <time className={overdue ? 'work-overdue' : undefined} dateTime={new Date(date).toISOString()}>{overdue ? '已逾期 · ' : ''}{workDate(date)}</time>}
      <ChevronRight size={15} />
    </button>
  }

  return <div className="work-overview">
    <section className="work-overview-projects" aria-labelledby="work-overview-projects-heading">
      <header className="work-overview-heading"><h2 id="work-overview-projects-heading"><Folder size={16} />项目目标</h2>
        {!!projects.length && <div className="work-overview-filter" aria-label="项目筛选">
          <select aria-label="按项目状态筛选" value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">所有项目状态</option>{Object.entries(projectStates).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <select aria-label="按项目优先级筛选" value={priority} onChange={(event) => setPriority(event.target.value)}>
            <option value="">所有项目优先级</option>{Object.entries(priorities).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <button className="button secondary compact" aria-pressed={presentation === 'list'} onClick={() => setPresentation(presentation === 'cards' ? 'list' : 'cards')}>{presentation === 'cards' ? '分组清单' : '卡片视图'}</button>
          <label><input type="checkbox" checked={includeArchived} onChange={(event) => setIncludeArchived(event.target.checked)} />显示归档</label>
          <span>{visible.length} 个项目</span>
        </div>}
      </header>
      {visible.length && presentation === 'list' ? <div className="work-project-list">{groupedProjects(visible).map(([group, members]) => <section key={group}>
        <h3>{group}</h3><div className="work-data-scroll"><table className="work-data-table"><thead><tr><th>项目</th><th>状态</th><th>完成</th><th>阻塞</th><th>截止日期</th></tr></thead><tbody>
          {members.map((project) => {
            const tasks = items.filter(({ projectId }) => projectId === project.id)
            return <tr key={project.id} onContextMenu={event => onProjectMenu?.(project, event)}><td><button className="button compact secondary" onClick={() => onProject(project.id)}>{project.name}</button></td>
              <td>{projectStates[project.status || 'planned']}</td><td>{tasks.filter(({ status }) => status === 'done').length}/{tasks.filter(({ status }) => status !== 'canceled').length}</td>
              <td><button className="button compact secondary" onClick={() => onDrill(project.id, 'blocked')}>{tasks.filter(blocked).length}</button></td>
              <td>{project.dueAt ? workDate(project.dueAt) : '—'}</td></tr>
          })}
        </tbody></table></div></section>)}</div> : visible.length ? <div className="work-project-grid">
        {groupedProjects(visible).flatMap(([, members]) => members).map((project) => {
          const tasks = items.filter(({ projectId, status }) => projectId === project.id && status !== 'canceled')
          const completed = tasks.filter(({ status }) => status === 'done').length
          const review = tasks.filter(({ status }) => status === 'review').length
          const active = tasks.filter(({ status }) => status === 'running').length
          const blockedCount = tasks.filter(blocked).length
          const activeOwners = [...new Set(tasks.filter(({ status }) => status === 'running').flatMap(({ assignee }) => assignee ? [assignee.id] : []))]
          const projectState: ProjectState = project.status || 'planned'
          return <article key={project.id} className="work-project-card" onContextMenu={event => onProjectMenu?.(project, event)}>
            <button type="button" className="work-project-open" onClick={() => onProject(project.id)}>
            <span className="work-project-card-title">
              <Folder size={16} style={{ color: project.color }} /><strong>{project.name}</strong><ChevronRight size={15} />
            </span>
            <span className="work-project-health"><span data-status={projectState}>{projectStates[projectState]}</span>
              {project.priority && project.priority !== 'none' && <span><WorkPriorityIcon priority={project.priority} />{priorities[project.priority]}优先级</span>}
            </span>
            {(project.goal || project.description) && <span className="work-project-goal">{project.goal || project.description}</span>}
            {tasks.length > 0 && <progress aria-label={project.name + '交付进度'} value={completed} max={tasks.length} />}
            <span className="work-project-card-meta">
              {tasks.length ? `${completed}/${tasks.length} 已完成` : '暂无任务'}
              {!!review && <span className="work-project-review">{review} 审核中</span>}
              {!!active && <span className="work-project-active">{active} 进行中</span>}
              {!!blockedCount && <span className="work-project-blocked">{blockedCount} 阻塞</span>}
              {!!project.dueAt && <time dateTime={new Date(project.dueAt).toISOString()}>{workDate(project.dueAt)} 截止</time>}
            </span>
            </button>
            {(activeOwners.length > 0 || blockedCount > 0 || review > 0) && <div className="work-detail-actions">
              {activeOwners.map((id) => <button className="button secondary compact" key={id} onClick={() => onDrill(project.id, 'running', id)}>
                {agents.has(id) && <AgentAvatar identity={id} icon={agents.get(id)?.icon} size={16} />}{owners.get(id) || '执行者'} · {tasks.filter(({ status, assignee }) => status === 'running' && assignee?.id === id).length} 项
              </button>)}
              {!!blockedCount && <button className="button secondary compact" onClick={() => onDrill(project.id, 'blocked')}>{blockedCount} 项阻塞</button>}
              {!!review && <button className="button secondary compact" onClick={() => onDrill(project.id, 'review')}>{review} 项待审核</button>}
            </div>}
            <div className="work-project-export">
              <button type="button" className="icon-button" title="定位项目 Markdown" aria-label={'定位项目 Markdown ' + project.name}
                onClick={() => onReveal(project.id)}><FileText size={14} /></button>
              <button type="button" className="icon-button" title="导出项目进展" aria-label={'导出项目进展 ' + project.name}
                onClick={() => onExport(project.id)}><Download size={14} /></button>
            </div>
          </article>
        })}
      </div> : <div className="work-overview-empty work-project-empty"><Folder size={18} /><span>{projects.length ? '没有符合筛选条件的项目' : '暂无项目'}</span>
        {!projects.length && <button type="button" className="button secondary compact" onClick={onCreateProject}><Plus size={14} />新建项目</button>}
      </div>}
    </section>
    <div className="work-overview-columns">
      <section className="work-overview-panel" aria-labelledby="work-overview-exceptions-heading">
        <header className="work-overview-heading"><h2 id="work-overview-exceptions-heading"><ClipboardCheck size={15} />审核与阻塞</h2></header>
        {exceptions.length ? exceptions.map((item) => <button type="button" className="work-overview-row" key={item.id} onClick={() => onTask(item.id)}>
          <span><strong>{item.title}</strong><small>{taskCode(item, prefix)}{item.projectId && ' · ' + (projectNames.get(item.projectId) || '项目')}</small></span>
          <small className={'work-health-status state-' + (item.status === 'review' ? 'review' : 'blocked')}>{item.status === 'review' ? <ClipboardCheck size={13} /> : <CircleAlert size={13} />}{item.status === 'review' ? '待审核' : '已阻塞'}</small><ChevronRight size={15} />
        </button>) : <p className="work-overview-empty">暂无待审核或已阻塞任务。</p>}
      </section>
      <section className="work-overview-panel" aria-labelledby="work-overview-upcoming-heading">
        <header className="work-overview-heading"><h2 id="work-overview-upcoming-heading"><CalendarDays size={15} />近期截止</h2></header>
        {upcoming.length ? upcoming.map((item) => taskRow(item, item.dueAt, item.dueAt! < now))
          : <p className="work-overview-empty">暂无设置截止日期的未完成任务。</p>}
      </section>
      <section className="work-overview-panel" aria-labelledby="work-overview-delivered-heading">
        <header className="work-overview-heading"><h2 id="work-overview-delivered-heading"><CircleCheck size={15} />最近交付</h2></header>
        {delivered.length ? delivered.map((item) => taskRow(item, item.completedAt || item.updatedAt))
          : <p className="work-overview-empty">暂无已完成任务。</p>}
      </section>
    </div>
  </div>
}
