import { CalendarDays, ChevronRight, CircleCheck, Download, FileText, Folder, Plus } from 'lucide-react'
import type { LocalProject, WorkItem } from './desktop'
import { workDate } from './workDates'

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
  const now = Date.now()
  const upcoming = items.filter((item) => item.dueAt && item.status !== 'done' && item.status !== 'canceled')
    .sort((a, b) => a.dueAt! - b.dueAt!).slice(0, 6)
  const delivered = items.filter(({ status }) => status === 'done')
    .sort((a, b) => (b.completedAt || b.updatedAt) - (a.completedAt || a.updatedAt)).slice(0, 6)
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
        {!!projects.length && <span>{projects.length} 个项目</span>}
      </header>
      {projects.length ? <div className="work-project-grid">
        {projects.map((project) => {
          const tasks = items.filter(({ projectId, status }) => projectId === project.id && status !== 'canceled')
          const completed = tasks.filter(({ status }) => status === 'done').length
          const review = tasks.filter(({ status }) => status === 'review').length
          return <article key={project.id} className="work-project-card">
            <button type="button" className="work-project-open" onClick={() => onProject(project.id)}>
            <span className="work-project-card-title">
              <Folder size={16} style={{ color: project.color }} /><strong>{project.name}</strong><ChevronRight size={15} />
            </span>
            {(project.goal || project.description) && <span className="work-project-goal">{project.goal || project.description}</span>}
            {tasks.length > 0 && <progress aria-label={project.name + '交付进度'} value={completed} max={tasks.length} />}
            <span className="work-project-card-meta">
              {tasks.length ? `${completed}/${tasks.length} 已完成` : '暂无任务'}
              {!!review && <span className="work-project-review">{review} 审核中</span>}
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
      </div> : <div className="work-overview-empty work-project-empty"><Folder size={18} /><span>暂无项目</span>
        <button type="button" className="button secondary compact" onClick={onCreateProject}><Plus size={14} />新建项目</button>
      </div>}
    </section>
    <div className="work-overview-columns">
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
