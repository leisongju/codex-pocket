import { useMemo, useState } from 'react'
import { ChevronRight, ListChecks, MessageSquare } from 'lucide-react'
import { collaborationStatus, linkedWork, type ChatLocation } from './collaborationLinks'
import type { TeamData, WorkData } from './desktop'
import './ChatWorkLinks.css'

export function ChatWorkLinks({ work, team, workspaceId, hostId, threadId, openCard, openChat }: {
  work: WorkData; team: TeamData; workspaceId: string; hostId: string; threadId: string
  openCard: (id: string) => void; openChat: (target: ChatLocation) => void
}) {
  const rows = useMemo(() => linkedWork(work, team, workspaceId, hostId, threadId), [work, team, workspaceId, hostId, threadId])
  const [all, setAll] = useState(false)
  if (!rows.length) return null
  const review = rows.filter(({item}) => !item.archivedAt && item.status === 'review').length
  const blocked = rows.filter(({item}) => !item.archivedAt && ['blocked','failed'].includes(item.status)).length
  const away = (target?: ChatLocation): target is ChatLocation => !!target && (target.id !== threadId || target.hostId !== hostId)
  return <details className="chat-work-links"><summary><ChevronRight size={13}/><ListChecks size={15}/>关联任务 <b>{rows.length}</b>
    {!!review && <small>{review} 待验收</small>}{!!blocked && <small>{blocked} 需处理</small>}</summary>
    <div className="chat-work-list">{(all ? rows : rows.slice(0,4)).map(({ item, owner, roles, waiting, worker, source }) => {
      const others = (item.sourceChats || []).filter(chat => (chat.sessionId !== threadId || chat.hostId !== hostId) &&
        (chat.sessionId !== source?.id || chat.hostId !== source?.hostId))
      return <div className="chat-work-row" key={item.id}>
        <button type="button" className="chat-work-title" onClick={() => openCard(item.id)}>#{item.number} {item.title}</button>
        <span>{collaborationStatus[item.status]} · {owner} · {roles.join('、')}{item.archivedAt ? ' · 已归档' : ''}</span>
        {!!waiting.length && <span>等待 {waiting.join('、')}</span>}
        {(item.summary || item.acceptance) && <details><summary>交付与验收</summary>{item.summary && <p>{item.summary}</p>}{item.acceptance && <p>验收要求 · {item.acceptance}</p>}</details>}
        {others.length > 0 && <details><summary>其他关联会话</summary>
          {others.map(chat =>
            <button key={chat.hostId + ':' + chat.sessionId + ':' + !!chat.planner} type="button"
              title={chat.directory + ' · ' + chat.sessionId} onClick={() => openChat({ id:chat.sessionId, hostId:chat.hostId, directory:chat.directory })}>
              <MessageSquare size={13}/>{chat.planner ? '规划' : '发起'} · {chat.hostId} · {chat.sessionId.slice(0,8)}
            </button>)}</details>}
        <div>{away(worker) && <button type="button" onClick={() => openChat(worker)}><MessageSquare size={13}/>执行会话</button>}
          {away(source) && <button type="button" onClick={() => openChat(source)}><MessageSquare size={13}/>来源会话</button>}</div>
      </div>})}{rows.length > 4 && <button type="button" onClick={() => setAll(!all)}>{all ? '收起其余任务' : '再显示 ' + (rows.length - 4) + ' 张卡'}</button>}</div>
  </details>
}
