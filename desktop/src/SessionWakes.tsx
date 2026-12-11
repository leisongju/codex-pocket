import { useState } from 'react'
import { Bell } from 'lucide-react'
import { pocket, type AutomationDefinition, type AutomationState } from './desktop'
import { Dialog, errorText } from './components'

export function SessionWakes({ state, hostId, sessionId, workspaceId, onEdit, onRuns, onOpenMonitor }: {
  state?: AutomationState; hostId: string; sessionId: string; workspaceId: string
  onEdit: (rule: AutomationDefinition) => void; onRuns: (id: string) => void; onOpenMonitor?: (id: string) => void
}) {
  const [pending, setPending] = useState('')
  const [failure, setFailure] = useState('')
  const [cancelRule, setCancelRule] = useState<AutomationDefinition>()
  const rules = state?.automations.filter((rule) => rule.workspaceId === workspaceId
    && rule.action.type === 'codex' && rule.action.hostId === hostId && rule.action.sessionId === sessionId) || []
  const monitors = onOpenMonitor ? state?.automations.filter(rule => rule.workspaceId === workspaceId && rule.action.type === 'script' &&
    ((rule.source?.sessionId === sessionId && rule.source.hostId === hostId) ||
      (rule.action.wakeSessionId === sessionId && rule.action.hostId === hostId))) || [] : []
  if (!rules.length && !monitors.length) return null

  async function update(rule: AutomationDefinition, retry: boolean) {
    setPending(rule.id)
    setFailure('')
    try {
      if (retry) await pocket.runAutomation(rule.id)
      else await pocket.saveAutomation({ ...rule, enabled: !rule.enabled })
    } catch (error) { setFailure(errorText(error)) }
    finally { setPending('') }
  }

  return <details className="session-wakes">
    <summary><Bell size={13} /> {[rules.length && `会话唤醒 ${rules.length} 条`, monitors.length && `登记的监控 ${monitors.length} 条`].filter(Boolean).join(' · ')}</summary>
    {monitors.map(rule => {
      const run = state?.runs.filter(item => item.automationId === rule.id).sort((a, b) => b.startedAt - a.startedAt)[0]
      return <div className="session-wake-row" key={rule.id}>
        <div><strong>{rule.name}</strong><small>{run?.status === 'running' ? '运行中' : rule.enabled ? '已登记' : '已暂停'}</small></div>
        <button className="session-inline-link" type="button" onClick={() => onOpenMonitor?.(rule.id)}>打开监控规则</button>
      </div>
    })}
    {rules.map((rule) => {
      const next = rule.nextAt ?? rule.nextRunAt
      const latest = state?.runs.filter((run) => run.automationId === rule.id).sort((a, b) => b.startedAt - a.startedAt)[0]
      return <div key={rule.id} className="session-wake-row">
        <div><strong>{rule.name}</strong><small>{!rule.enabled ? '已暂停' : next ? '下次 ' + new Date(next).toLocaleString() : rule.schedule.type === 'webhook' ? '正在等待外部事件' : rule.schedule.type === 'manual' ? '等待手动启动' : '正在等待规则条件'}</small></div>
        <button type="button" className="session-inline-link" onClick={() => onEdit(rule)}>编辑条件</button>
        <button type="button" className="session-inline-link" disabled={!!pending} onClick={() => void update(rule, false)}>{rule.enabled ? '暂停' : '启用'}</button>
        <button type="button" className="session-inline-link" disabled={!!pending} onClick={() => { setFailure(''); setCancelRule(rule) }}>取消唤醒</button>
        {latest && <button type="button" className="session-inline-link" onClick={() => onRuns(latest.id)}>执行记录</button>}
        {latest?.status === 'failed' && <button type="button" className="session-inline-link" disabled={!!pending} onClick={() => void update(rule, true)}>重试</button>}
      </div>
    })}
    {cancelRule && <Dialog title="取消会话唤醒" onClose={() => { if (!pending) setCancelRule(undefined) }}>
      <p>移除「{cancelRule.name}」及其触发条件。</p>
      {failure && <p role="alert">{failure}</p>}
      <div className="form-actions"><button type="button" className="button secondary" disabled={!!pending} onClick={() => setCancelRule(undefined)}>返回</button>
        <button type="button" className="button primary" disabled={!!pending} onClick={async () => {
          setPending(cancelRule.id)
          setFailure('')
          try { await pocket.removeAutomation(cancelRule.id); setCancelRule(undefined) }
          catch (error) { setFailure(errorText(error)) }
          finally { setPending('') }
        }}>取消唤醒</button>
      </div>
    </Dialog>}
    {failure && !cancelRule && <div role="alert">{failure}</div>}
  </details>
}
