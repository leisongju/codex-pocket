import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Clock3, RefreshCw, Server } from 'lucide-react'
import { Dialog, errorText } from './components'
import { pocket, type CodexRateWindow, type HostProfile } from './desktop'

type Quota = { weekly?: CodexRateWindow; loading?: boolean; error?: string }
const resetTime = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const refreshInterval = 5 * 60_000
const retryIntervals = [15_000, 30_000, 60_000, refreshInterval]

export function WeeklyQuota({ host }: { host: HostProfile }) {
  const [quota, setQuota] = useState<Quota>({})
  const [open, setOpen] = useState(false)
  const refresh = useRef<(force?: boolean) => void>(() => {})
  const alias = host.alias || undefined
  const demo = host.id === 'demo'

  useEffect(() => {
    if (demo) return
    let disposed = false
    let pending = false
    let failures = 0
    let nextRead = 0
    let timer: number | undefined
    function load(force = false) {
      if (pending || !force && (document.hidden || Date.now() < nextRead)) return
      window.clearTimeout(timer)
      pending = true
      setQuota(previous => ({ ...previous, loading: true, error: undefined }))
      void pocket.readRateLimits({ host: alias, allowCached: !force }).then(({ limits }) => {
        if (disposed) return
        failures = 0
        const account = limits.find(entry => entry.id.toLowerCase() === 'codex') ?? (limits.length === 1 ? limits[0] : undefined)
        const weekly = [account?.primary, account?.secondary].find(window => window?.windowDurationMins === 7 * 24 * 60)
        setQuota({ weekly })
      }).catch(error => {
        if (disposed) return
        failures += 1
        setQuota(previous => ({ weekly: previous.weekly, error: errorText(error) }))
      }).finally(() => {
        pending = false
        if (disposed) return
        const delay = failures ? retryIntervals[Math.min(failures - 1, retryIntervals.length - 1)] : refreshInterval
        nextRead = Date.now() + (failures ? delay : 60_000)
        timer = window.setTimeout(() => {
          nextRead = 0
          load()
        }, delay)
      })
    }
    refresh.current = load
    const refreshVisible = () => load()
    refreshVisible()
    document.addEventListener('visibilitychange', refreshVisible)
    window.addEventListener('focus', refreshVisible)
    return () => {
      disposed = true
      refresh.current = () => {}
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', refreshVisible)
      window.removeEventListener('focus', refreshVisible)
    }
  }, [alias, demo])

  const remaining = quota.weekly && Math.max(0, Math.min(100, 100 - quota.weekly.usedPercent))
  const percentage = remaining?.toLocaleString('zh-CN', { maximumFractionDigits: 1 }) ?? ''
  const reset = quota.weekly?.resetsAt
  const resetDate = reset && new Date(reset < 1e12 ? reset * 1000 : reset)
  const resetLabel = resetDate && Number.isFinite(resetDate.getTime()) ? resetTime.format(resetDate) + ' 重置' : ''
  const unavailable = demo ? '离线演示无账户额度' : quota.loading ? '正在读取周额度…' : quota.error ? '周额度暂不可用' : '此账户未返回周额度'
  const status = remaining === undefined ? unavailable : [`周额度剩余 ${percentage}%`, resetLabel, quota.error && '上次读取'].filter(Boolean).join(' · ')
  const meter = {
    'data-low': remaining !== undefined && remaining <= 10 ? true : undefined,
    style: { '--weekly-remaining': `${remaining ?? 0}%` } as CSSProperties,
  }
  return <>
    <button type="button" className="rail-button rail-weekly-quota" aria-label={status} title={host.name + ' · ' + status}
      aria-haspopup="dialog" onClick={() => { setOpen(true); refresh.current() }}>
      <span className="quota-ring rail-quota-ring" aria-hidden="true" {...meter} />
    </button>
    {open && <Dialog title="Codex 周额度" className="weekly-quota-dialog" onClose={() => setOpen(false)}>
      <div className="weekly-quota-summary">
        <div className="weekly-quota-card">
          <span className="weekly-quota-environment"><Server size={13} aria-hidden="true" />{host.name}</span>
          {remaining === undefined ? <p className="weekly-quota-empty" role="status">{unavailable}</p> :
            <div className="quota-ring weekly-quota-meter" role="meter" aria-label="剩余周额度"
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining} aria-valuetext={percentage + '%'} {...meter}>
              <div className="weekly-quota-value" aria-hidden="true"><strong>{percentage}<small>%</small></strong><span>剩余</span></div>
            </div>}
          {quota.error && <p className="weekly-quota-note" role="status" title={quota.error}>
            {remaining === undefined ? quota.error : '显示上次读取的额度，稍后自动重试'}
          </p>}
        </div>
        {(resetLabel || !demo) && <div className="weekly-quota-footer">
          {resetLabel && <time dateTime={resetDate ? resetDate.toISOString() : undefined}><Clock3 size={14} aria-hidden="true" />{resetLabel}</time>}
          {!demo && <button className="icon-button weekly-quota-refresh" type="button" title="刷新额度" aria-label="刷新额度"
            disabled={quota.loading} onClick={() => refresh.current(true)}><RefreshCw size={15} /></button>}
        </div>}
      </div>
    </Dialog>}
  </>
}
