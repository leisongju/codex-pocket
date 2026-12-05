import { useState } from 'react'
import { CalendarDays, ChevronRight, CircleAlert, CircleCheck, ClipboardCheck, Download, FileText, Folder, Plus, Zap } from 'lucide-react'
import type { LocalProject, WorkItem, WorkPriority } from './desktop'
import { workDate } from './workDates'
import { projectStates, unresolvedWorkDependencies, workBoardLane, type ProjectState } from './workFeatures'

interface Props {
  projects: LocalProject[]
  items: WorkItem[]
  prefix: string
  onProject: (id: string) => void
  onTask: (id: string) => void
  onReveal: (id: string) => void
  onExport: (id: string) => void
  onCreateProject: () => void
}

export function WorkOverview({ projects, items, prefix, onProject, onTask, onReveal, onExport, onCreateProject }: Props) {
  const [status, setStatus] = useState('')
  const [priority, setPriority] = useState('')
  const now = Date.now()
  const priorities: Record<WorkPriority, string> = { none: '无优先级', low: '低', normal: '普通', high: '高', urgent: '紧急' }
  const visible = projects.filter((project) => (!status || (project.status || 'planned') === status) && (!priority || (project.priority || 'none') === priority))
  const relevant = status || priority ? items.filter(({ projectId }) => visible.some(({ id }) => id === projectId)) : items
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
      <span><strong>{item.title}</strong><small>{prefix}-{item.number}{item.projectId && ' · ' + (projectNames.get(item.projectId) || '项目')}</small></span>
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
          <span>{visible.length} 个项目</span>
        </div>}
      </header>
      {visible.length ? <div className="work-project-grid">
        {visible.map((project) => {
          const tasks = items.filter(({ projectId, status }) => projectId === project.id && status !== 'canceled')
          const completed = tasks.filter(({ status }) => status === 'done').length
          const review = tasks.filter(({ status }) => status === 'review').length
          const active = tasks.filter(({ status }) => status === 'running').length
          const blockedCount = tasks.filter(blocked).length
          const projectState: ProjectState = project.status || 'planned'
          return <article key={project.id} className="work-project-card">
            <button type="button" className="work-project-open" onClick={() => onProject(project.id)}>
            <span className="work-project-card-title">
              <Folder size={16} style={{ color: project.color }} /><strong>{project.name}</strong><ChevronRight size={15} />
            </span>
            <span className="work-project-health"><span data-status={projectState}>{projectStates[projectState]}</span>
              {project.priority && project.priority !== 'none' && <span><Zap size={12} />{priorities[project.priority]}优先级</span>}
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
          <span><strong>{item.title}</strong><small>{prefix}-{item.number}{item.projectId && ' · ' + (projectNames.get(item.projectId) || '项目')}</small></span>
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
