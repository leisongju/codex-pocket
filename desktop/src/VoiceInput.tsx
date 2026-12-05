import { useEffect, useRef, useState } from 'react'
import { Mic } from 'lucide-react'
import { pocket } from './desktop'
import { errorText } from './components'

type DictationEvent = { type: 'state'; state: 'listening' | 'stopped' }
  | { type: 'transcript'; text: string; final: boolean }
  | { type: 'meter'; level: number }
  | { type: 'error'; message: string }

const voice = pocket as typeof pocket & {
  startDictation?: () => Promise<boolean>
  stopDictation?: () => Promise<boolean>
  cancelDictation?: () => Promise<boolean>
  onDictation?: (listener: (event: DictationEvent) => void) => () => void
}

export function VoiceInput({ onAppend, label }: { onAppend: (text: string) => void; label: string }) {
  const [state, setState] = useState<'idle' | 'starting' | 'listening' | 'review'>('idle')
  const [text, setText] = useState('')
  const [failure, setFailure] = useState('')
  const active = useRef(false)
  useEffect(() => {
    const unsubscribe = voice.onDictation?.((event) => {
      if (!active.current) return
      if (event.type === 'transcript') setText(event.text)
      if (event.type === 'state') setState(event.state === 'listening' ? 'listening' : 'review')
      if (event.type === 'error') {
        setFailure(event.message)
        setState('review')
      }
    })
    return () => {
      unsubscribe?.()
      if (active.current) void voice.cancelDictation?.().catch(() => {})
      active.current = false
    }
  }, [])

  async function start() {
    setText('')
    setFailure('')
    active.current = true
    setState('starting')
    try {
      if (await voice.startDictation?.()) return
      active.current = false
      setState('idle')
      setFailure('听写未启动。可在输入框使用系统听写快捷键。')
    } catch (error) {
      active.current = false
      setState('idle')
      setFailure(errorText(error))
    }
  }

  function finish(append: boolean) {
    active.current = false
    setState('idle')
    setFailure('')
    if (append && text.trim()) onAppend(text.trim())
    else void voice.cancelDictation?.().catch((error) => setFailure(errorText(error)))
  }

  return <div className="pocket-voice-field">
    {state === 'idle' ? <button className="button secondary compact" type="button" onClick={() => void start()}><Mic size={14} />{label}</button> : <>
      <span role="status">{state === 'starting' ? '正在打开麦克风' : state === 'listening' ? '正在听写' : '听写结果'}</span>
      {text && <p>{text}</p>}
      {state === 'listening' && <button className="button secondary compact" type="button" onClick={() => void voice.stopDictation?.().catch((error) => setFailure(errorText(error)))}>停止听写</button>}
      {state === 'review' && <button className="button primary compact" type="button" disabled={!text.trim()} onClick={() => finish(true)}>加入文字</button>}
      <button className="button secondary compact" type="button" onClick={() => finish(false)}>取消听写</button>
    </>}
    {failure && <span role="alert">{failure}</span>}
  </div>
}
