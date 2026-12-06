import { taskCode } from './taskCodes'
import { useMemo, useState } from 'react'
import { ArrowLeft, ChevronRight, ListChecks, MessageSquare } from 'lucide-react'
import { collaborationStatus, linkedWork, type ChatLocation } from './collaborationLinks'
import type { TeamData, WorkData, WorkItem } from './desktop'
import './ChatWorkLinks.css'

export function ChatWorkLinks({ work, team, workspaceId, hostId, threadId, executionWorkId, openCard, openChat, continueWork }: {
  work: WorkData; team: TeamData; workspaceId: string; hostId: string; threadId: string
  executionWorkId?: string
  openCard: (id: string) => void; openChat: (target: ChatLocation, executionWorkId?: string) => void
  continueWork?: (item: WorkItem) => void
}) {
  const rows = useMemo(() => linkedWork(work, team, workspaceId, hostId, threadId), [work, team, workspaceId, hostId, threadId])
  const [all, setAll] = useState(false)
  if (!rows.length) return null
  const executions = rows.filter(row => row.roles.includes('执行') && !row.item.archivedAt)
  const primary = executionWorkId ? executions.find(row => row.item.id === executionWorkId) : executions.length === 1 ? executions[0] : undefined
  const taskPrefix = team.workspaces.find(workspace => workspace.id === workspaceId)?.taskPrefix
  const review = rows.filter(({item}) => !item.archivedAt && item.status === 'review').length
  const blocked = rows.filter(({item}) => !item.archivedAt && ['blocked','failed'].includes(item.status)).length
  const away = (target?: ChatLocation): target is ChatLocation => !!target && (target.id !== threadId || target.hostId !== hostId)
  return <>{primary && <div className="chat-task-context">
    <button type="button" aria-label={'返回任务 ' + primary.item.title} title={primary.item.title} onClick={() => openCard(primary.item.id)}>
      <ArrowLeft size={13} aria-hidden="true" /><small>返回任务</small>
      <span>{taskCode(primary.item, taskPrefix)} {primary.item.title}</span>
    </button>
    <small>{collaborationStatus[primary.item.status]}</small>
  </div>}
  {(!primary || rows.length > 1 || continueWork) && <details className="chat-work-links" open={continueWork ? true : undefined}><summary><ChevronRight size={13}/><ListChecks size={15}/>关联任务 <b>{rows.length}</b>
    {!!review && <small>{review} 待验收</small>}{!!blocked && <small>{blocked} 需处理</small>}</summary>
    <div className="chat-work-list">{(all ? rows : rows.slice(0,4)).map(({ item, owner, roles, waiting, worker, source }) => {
      const others = (item.sourceChats || []).filter(chat => (chat.sessionId !== threadId || chat.hostId !== hostId) &&
        (chat.sessionId !== source?.id || chat.hostId !== source?.hostId))
      const latestFollowUp = continueWork && [...others].reverse().find(chat => chat.followUp)
      return <div className="chat-work-row" key={item.id}>
        <button type="button" className="chat-work-title" onClick={() => openCard(item.id)}>{taskCode(item, taskPrefix)} {item.title}</button>
        <span>{collaborationStatus[item.status]} · {owner} · {roles.join('、')}{item.archivedAt ? ' · 已归档' : ''}</span>
        {continueWork && <div>
          <button type="button" className="button secondary compact" onClick={() => continueWork(item)}>带任务上下文继续</button>
          {latestFollowUp && <button type="button" onClick={() => openChat({ id: latestFollowUp.sessionId, hostId: latestFollowUp.hostId, directory: latestFollowUp.directory })}>打开后续讨论</button>}
        </div>}
        {!!waiting.length && <span>等待 {waiting.join('、')}</span>}
        {(item.summary || item.acceptance) && <details open={continueWork ? true : undefined}><summary>结论与验收</summary>{item.summary && <p>{item.summary}</p>}{item.acceptance && <p>验收要求 · {item.acceptance}</p>}</details>}
        {others.length > 0 && <details><summary>其他关联会话</summary>
          {others.map(chat =>
            <button key={chat.hostId + ':' + chat.sessionId + ':' + !!chat.planner} type="button"
              title={chat.directory + ' · ' + chat.sessionId} onClick={() => openChat({ id:chat.sessionId, hostId:chat.hostId, directory:chat.directory })}>
              <MessageSquare size={13}/>{chat.followUp ? '后续讨论' : chat.planner ? '规划' : '发起'} · {chat.hostId} · {chat.sessionId.slice(0,8)}
            </button>)}</details>}
        <div>{away(worker) && <button type="button" onClick={() => openChat(worker, item.id)}><MessageSquare size={13}/>执行会话</button>}
          {away(source) && <button type="button" onClick={() => openChat(source)}><MessageSquare size={13}/>来源会话</button>}</div>
      </div>})}{rows.length > 4 && <button type="button" onClick={() => setAll(!all)}>{all ? '收起其余任务' : '再显示 ' + (rows.length - 4) + ' 张卡'}</button>}</div>
  </details>}</>
}
