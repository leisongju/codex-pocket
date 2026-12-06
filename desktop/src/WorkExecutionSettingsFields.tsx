import { useEffect, useState } from 'react'
import { pocket } from './desktop'
import type { CodexModel, HostProfile, TeamAgent, WorkExecutionSettings } from './desktop'
import { effortLabels, modelTiers, tierLabel } from './codexModelOptions'
import './WorkExecutionSettingsFields.css'

type Scope = {
  host?: HostProfile
  cwd?: string
  agent?: TeamAgent
  value?: WorkExecutionSettings
}

type RequestEntry<T> = { promise: Promise<T>; expiresAt: number }
const catalogs = new Map<string, RequestEntry<CodexModel[]>>()
const defaultsByDirectory = new Map<string, RequestEntry<WorkExecutionSettings>>()
const cacheDuration = 30_000

function cachedRequest<T>(cache: Map<string, RequestEntry<T>>, key: string, request: () => Promise<T>) {
  const existing = cache.get(key)
  if (existing && existing.expiresAt > Date.now()) return existing.promise
  for (const [cacheKey, entry] of cache) {
    if (entry.expiresAt <= Date.now()) cache.delete(cacheKey)
  }
  const entry = { promise: Promise.resolve().then(request), expiresAt: Date.now() + cacheDuration }
  cache.set(key, entry)
  void entry.promise.catch(() => { if (cache.get(key) === entry) cache.delete(key) })
  return entry.promise
}

function useOptions(host?: HostProfile, cwd?: string) {
  const hostId = host?.id
  const alias = host?.alias
  const directory = cwd?.trim() || host?.cwd
  const catalogKey = JSON.stringify([hostId, alias])
  const defaultsKey = JSON.stringify([hostId, alias, directory])
  const [retry, setRetry] = useState(0)
  const [catalog, setCatalog] = useState<{ key: string; models?: CodexModel[] }>()
  const [defaults, setDefaults] = useState<{ key: string; settings?: WorkExecutionSettings }>()

  useEffect(() => {
    if (!hostId) return
    let current = true
    void cachedRequest(catalogs, catalogKey, () => pocket.listModels({ host: alias || undefined }))
      .then(models => { if (current) setCatalog({ key: catalogKey, models }) },
        () => { if (current) setCatalog({ key: catalogKey }) })
    return () => { current = false }
  }, [hostId, alias, catalogKey, retry])

  useEffect(() => {
    if (!hostId) return
    let current = true
    const timer = window.setTimeout(() => {
      void cachedRequest(defaultsByDirectory, defaultsKey, () => pocket.getCodexDefaults({ host: alias || undefined, cwd: directory }))
        .then(settings => { if (current) setDefaults({ key: defaultsKey, settings }) },
          () => { if (current) setDefaults({ key: defaultsKey }) })
    }, 200)
    return () => { current = false; window.clearTimeout(timer) }
  }, [hostId, alias, defaultsKey, directory, retry])

  const models = catalog?.key === catalogKey ? catalog.models : undefined
  return {
    models,
    defaults: defaults?.key === defaultsKey ? defaults.settings : undefined,
    failed: catalog?.key === catalogKey && !models,
    retry: () => { setCatalog(undefined); setDefaults(undefined); setRetry(previous => previous + 1) },
  }
}

function modelName(model?: CodexModel) {
  return model?.displayName || model?.model || model?.id
}

function effectiveOptions({ host, agent, value }: Scope, models: CodexModel[], codexDefaults?: WorkExecutionSettings) {
  const findModel = (id?: string) => id
    ? models.find(model => model.model === id || model.id === id)
    : models.find(model => model.isDefault)
  const hostDefaults = host?.workExecutionDefaults
  const baseModel = agent?.model ?? hostDefaults?.model
  const actualModel = value?.model ?? baseModel
  const agentProfile = actualModel === baseModel ? agent : undefined
  const hostProfile = actualModel === hostDefaults?.model ? hostDefaults : undefined
  const inheritedModel = baseModel ?? codexDefaults?.model
  const selected = findModel(actualModel ?? codexDefaults?.model)
  const efforts = selected?.supportedReasoningEfforts || []
  const tiers = modelTiers(selected)
  return {
    inheritedModel: modelName(findModel(inheritedModel)) || inheritedModel,
    inheritedEffort: agentProfile?.effort ?? hostProfile?.effort ?? codexDefaults?.effort ?? selected?.defaultReasoningEffort,
    inheritedTier: agentProfile?.tier ?? hostProfile?.tier ?? codexDefaults?.tier,
    model: modelName(selected) || value?.model || inheritedModel,
    efforts,
    tiers,
  }
}

export function WorkExecutionSettingsSummary({ host, cwd, agent, value }: Scope) {
  const { models, defaults } = useOptions(host, cwd)
  const options = effectiveOptions({ host, agent, value }, models || [], defaults)
  const effort = value?.effort || options.inheritedEffort
  const tier = value?.tier || options.inheritedTier
  return <span className="work-execution-settings-summary">
    {options.model || 'Codex 默认模型'} · {effort ? (effortLabels[effort] || effort) + '推理' : '默认推理'} · {tier ? tierLabel(tier) : '默认速度'}
  </span>
}

export function WorkExecutionSettingsFields({ host, cwd, agent, value, onChange, label = '执行设置', disabled }: Scope & {
  onChange: (value: WorkExecutionSettings | undefined) => void
  label?: string
  disabled?: boolean
}) {
  const { models, defaults, failed, retry } = useOptions(host, cwd)
  const options = effectiveOptions({ host, agent, value }, models || [], defaults)
  const effort = options.inheritedEffort
  const tier = options.inheritedTier
  const update = (key: keyof WorkExecutionSettings, next: string) => {
    const settings = { ...value }
    if (next) settings[key] = next
    else delete settings[key]
    if (key === 'model' && models?.length) {
      const selected = effectiveOptions({ host, agent, value: settings }, models, defaults)
      if (settings.effort && !selected.efforts.some(({ reasoningEffort }) => reasoningEffort === settings.effort)) delete settings.effort
      if (settings.tier && !selected.tiers.some(({ id }) => id === settings.tier)) delete settings.tier
    }
    onChange(Object.keys(settings).length ? settings : undefined)
  }
  return <fieldset className="work-execution-settings" disabled={disabled}>
    <legend>{label}</legend>
    <div className="work-execution-settings-grid">
      <label>模型
        <select value={value?.model || ''} disabled={!models?.length && !value?.model}
          onChange={event => update('model', event.target.value)}>
          <option value="">{options.inheritedModel ? '继承 · ' + options.inheritedModel : '沿用 Codex 默认模型'}</option>
          {value?.model && !models?.some(model => (model.model || model.id) === value.model) && <option value={value.model}>{value.model}</option>}
          {models?.map(model => <option key={model.id} value={model.model || model.id}>{modelName(model)}</option>)}
        </select>
      </label>
      <label>推理强度
        <select value={value?.effort || ''} disabled={!options.efforts.length && !value?.effort}
          onChange={event => update('effort', event.target.value)}>
          <option value="">{effort ? '继承 · ' + (effortLabels[effort] || effort) : '沿用默认推理强度'}</option>
          {value?.effort && !options.efforts.some(({ reasoningEffort }) => reasoningEffort === value.effort) &&
            <option value={value.effort}>{effortLabels[value.effort] || value.effort}</option>}
          {options.efforts.map(({ reasoningEffort }) => <option key={reasoningEffort} value={reasoningEffort}>{effortLabels[reasoningEffort] || reasoningEffort}</option>)}
        </select>
      </label>
      <label>速度档位
        <select value={value?.tier || ''} disabled={!options.tiers.length && !value?.tier}
          onChange={event => update('tier', event.target.value)}>
          <option value="">{tier ? '继承 · ' + tierLabel(tier) : '沿用默认速度档位'}</option>
          {value?.tier && !options.tiers.some(({ id }) => id === value.tier) && <option value={value.tier}>{tierLabel(value.tier)}</option>}
          {options.tiers.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
        </select>
      </label>
    </div>
    {!host && <small className="quiet">选择执行环境后可调整。</small>}
    {host && !models && !failed && <small className="quiet" role="status">正在读取可用模型…</small>}
    {failed && <div className="work-execution-settings-error"><small role="status">暂时无法读取可用模型。</small>
      <button type="button" className="button secondary compact" onClick={retry}>重试</button></div>}
  </fieldset>
}
