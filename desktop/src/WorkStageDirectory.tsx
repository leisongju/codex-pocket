import { useEffect, useState } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { Dialog, errorText } from './components'
import { pocket, type ProjectCustomStage, type WorkStageCatalog } from './desktop'

export const stageBehaviors: Record<ProjectCustomStage['status'], string> = {
  backlog: '待规划', queued: '待办 · 可派发', blocked: '已阻塞 · 暂停',
  review: '审核 · 待验收', done: '已完成', canceled: '已取消',
}

export function WorkStageDirectory({ workspaceId, onClose, onSaved, notify }: {
  workspaceId: string
  onClose: () => void
  onSaved: (catalog: WorkStageCatalog) => void
  notify: (message: string) => void
}) {
  const [loaded, setLoaded] = useState<WorkStageCatalog>()
  const [stages, setStages] = useState<ProjectCustomStage[]>([])
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  useEffect(() => {
    let current = true
    void pocket.loadWorkStageCatalog(workspaceId).then((catalog) => {
      if (current) { setLoaded(catalog); setStages(catalog.stages) }
    }).catch((error) => { if (current) setFailure(errorText(error)) })
    return () => { current = false }
  }, [workspaceId])

  function update(id: string, patch: Partial<ProjectCustomStage>) {
    setStages((previous) => previous.map((stage) => stage.id === id ? { ...stage, ...patch } : stage))
  }

  function move(index: number, direction: number) {
    setStages((previous) => {
      const target = index + direction
      if (target < 0 || target >= previous.length) return previous
      const order = [...previous]
      const [stage] = order.splice(index, 1)
      order.splice(target, 0, stage)
      return order
    })
  }

  return <Dialog title="工作区阶段目录" onClose={() => { if (!busy) onClose() }}>
    <form className="form-stack work-edit-form" onSubmit={async (event) => {
      event.preventDefault()
      if (!loaded || busy) return
      setBusy(true)
      setFailure('')
      try {
        const saved = await pocket.saveWorkStageCatalog({ workspaceId, stages, expectedRevision: loaded.revision })
        onSaved(saved)
        notify('已保存工作区阶段目录。')
        onClose()
      } catch (error) { setFailure(errorText(error)) }
      finally { setBusy(false) }
    }}>
      <p>各项目可按此顺序选用阶段。选用时保留一份项目配置，后续可在项目中单独调整。</p>
      {failure && <p className="check-error" role="alert">{failure}</p>}
      {!loaded && !failure && <p role="status">正在读取目录…</p>}
      {stages.map((stage, index) => <div className="work-stage-directory-row" key={stage.id}>
        <label>名称<input aria-label={`第 ${index + 1} 阶段名称`} required maxLength={80} value={stage.name} onChange={(event) => update(stage.id, { name: event.target.value })} /></label>
        <label>颜色<input aria-label={`第 ${index + 1} 阶段颜色`} type="color" value={stage.color} onChange={(event) => update(stage.id, { color: event.target.value })} /></label>
        <label>执行行为<select aria-label={`第 ${index + 1} 阶段执行行为`} value={stage.status} onChange={(event) => update(stage.id, { status: event.target.value as ProjectCustomStage['status'] })}>
          {Object.entries(stageBehaviors).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <button type="button" className="icon-button" disabled={!index} aria-label={`上移第 ${index + 1} 阶段`} onClick={() => move(index, -1)}><ArrowUp size={15} /></button>
        <button type="button" className="icon-button" disabled={index + 1 === stages.length} aria-label={`下移第 ${index + 1} 阶段`} onClick={() => move(index, 1)}><ArrowDown size={15} /></button>
        <button type="button" className="icon-button" aria-label={`从目录移除第 ${index + 1} 阶段`} onClick={() => setStages(stages.filter(({ id }) => id !== stage.id))}><Trash2 size={15} /></button>
      </div>)}
      <button type="button" className="button secondary compact" disabled={!loaded || busy || stages.length >= 30}
        onClick={() => setStages([...stages, { id: crypto.randomUUID(), name: '', color: '#6f90ff', status: 'queued' }])}><Plus size={15} />添加工作区阶段</button>
      <div className="form-actions"><button type="button" className="button secondary" disabled={busy} onClick={onClose}>取消</button>
        <button className="button primary" disabled={!loaded || busy}>保存阶段目录</button></div>
    </form>
  </Dialog>
}
