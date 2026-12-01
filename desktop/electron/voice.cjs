const { spawn } = require('node:child_process')
const { existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { createInterface } = require('node:readline')

const windowsVoiceFallback = '可在输入框按 Win+H 使用 Windows 联机语音输入。'
const macVoiceFallback = '可在输入框使用 macOS 系统听写。'

function voiceCommand(locale) {
  const requested = typeof locale === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,34}$/.test(locale) ? locale : ''
  if (process.platform === 'win32') {
    const command = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = readFileSync(join(__dirname, 'voice-windows.ps1'), 'utf8')
    return {
      command,
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Mta', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      options: { windowsHide: true, env: { ...process.env, CODEX_POCKET_VOICE_LOCALE: requested, CODEX_POCKET_VOICE_PROBE: '' } },
    }
  }
  if (process.platform === 'darwin') {
    const command = join(__dirname, 'voice-helper').replace('app.asar/', 'app.asar.unpacked/')
    if (existsSync(command)) return { command, args: requested ? [requested] : [], options: {} }
  }
  return undefined
}

function createVoiceController(emit) {
  let active
  const fallback = process.platform === 'win32' ? windowsVoiceFallback : process.platform === 'darwin' ? macVoiceFallback : ''

  function start(locale) {
    if (active) return false
    let target
    try {
      target = voiceCommand(locale)
    } catch { /* Surface helper availability through the existing dictation event. */ }
    if (!target) {
      emit({ type: 'error', message: '本机听写组件不可用。' + fallback })
      return false
    }
    const child = spawn(target.command, target.args, { ...target.options, stdio: ['pipe', 'pipe', 'ignore'] })
    const run = { child, cancelled: false, stopping: false, sawError: false, timeout: undefined }
    active = run
    child.stdin.on('error', () => {})

    const lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => {
      if (active !== run || run.cancelled) return
      let event
      try { event = JSON.parse(line) } catch { return }
      if (event.type === 'error') run.sawError = true
      emit(event)
    })
    child.once('error', () => {
      if (active !== run || run.cancelled) return
      run.sawError = true
      emit({ type: 'error', message: '无法启动本机听写组件。' + fallback })
    })
    child.once('close', (code) => {
      lines.close()
      clearTimeout(run.timeout)
      if (active !== run) return
      active = undefined
      if (code !== 0 && !run.cancelled && !run.stopping && !run.sawError) {
        emit({ type: 'error', message: '本机听写已中断。请在系统设置中检查麦克风权限。' + fallback })
      }
      emit({ type: 'state', state: 'stopped' })
    })
    return true
  }

  function stop() {
    if (!active || active.stopping || active.cancelled) return false
    const run = active
    run.stopping = true
    run.child.stdin.write('stop\n')
    run.timeout = setTimeout(() => run.child.kill('SIGTERM'), 3500)
    run.timeout.unref()
    return true
  }

  function cancel() {
    if (!active || active.cancelled) return false
    const run = active
    run.cancelled = true
    clearTimeout(run.timeout)
    run.child.stdin.write('cancel\n')
    run.timeout = setTimeout(() => run.child.kill('SIGTERM'), 1000)
    run.timeout.unref()
    return true
  }

  return { start, stop, cancel }
}

module.exports = { createVoiceController }
