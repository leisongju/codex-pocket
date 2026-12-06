import './viewer-file-tools.css'

const bridge = window.imageViewer
const byId = (id) => document.getElementById(id)
const menu = byId('viewer-file-actions')
const info = byId('viewer-file-info')
const refresh = byId('viewer-refresh')
const openWith = byId('viewer-open-with')
const dragFile = byId('viewer-drag-file')
const onTop = byId('viewer-on-top')
const inspector = byId('viewer-inspector')
const fields = byId('viewer-inspector-fields')
const inspectorStatus = byId('viewer-inspector-status')
const status = byId('viewer-action-status')
const cacheLabels = { local: '本机文件', cached: '已缓存，可离线读取', remote: '远端文件', unavailable: '源文件暂不可用' }
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })
let state
let liveRequest = 0
let dragRequest
let dragPrepared = false
let messageTimer

function notice(message, error = false) {
  clearTimeout(messageTimer)
  status.textContent = message
  status.dataset.error = String(error)
  status.hidden = false
  messageTimer = setTimeout(() => { status.hidden = true }, error ? 5000 : 2000)
}

function closeMenu() {
  if (menu.matches(':popover-open')) menu.hidePopover()
}

async function inspect() {
  closeMenu()
  if (!inspector.open) inspector.showModal()
  const request = ++liveRequest
  fields.replaceChildren()
  inspectorStatus.textContent = '正在读取文件信息…'
  try {
    const result = await bridge.getInfo()
    if (request !== liveRequest || !inspector.open) return
    const image = byId('viewer-image')
    const width = result.width || (state?.kind === 'image' && image.naturalWidth)
    const height = result.height || (state?.kind === 'image' && image.naturalHeight)
    const pdf = state?.kind === 'pdf' && document.querySelector('#viewer-document .artifact-body iframe')?.src.split('#')[0]
    const location = pdf && await bridge.pdfLocation(pdf).catch(() => null)
    if (request !== liveRequest || !inspector.open) return
    for (const [name, value] of [
      ['名称', result.name],
      ['格式', result.mime],
      ['主机', result.host || '本机'],
      ['原始路径', result.path],
      ['大小', Number.isFinite(result.size) && new Intl.NumberFormat('zh-CN').format(result.size) + ' 字节'],
      ['像素尺寸', width && height && width + ' × ' + height],
      ['页数', location?.pages],
      ['修改时间', Number.isFinite(result.modifiedAt) && date.format(result.modifiedAt)],
      ['缓存时间', Number.isFinite(result.cachedAt) && date.format(result.cachedAt)],
      ['来源状态', cacheLabels[result.cacheState]],
    ]) {
      if (!value) continue
      const term = document.createElement('dt')
      const definition = document.createElement('dd')
      term.textContent = name
      definition.textContent = value
      fields.append(term, definition)
    }
    inspectorStatus.textContent = ''
  } catch (error) {
    if (request === liveRequest && inspector.open) inspectorStatus.textContent = error.message
  }
}

function prepareDrag() {
  if (dragRequest) return dragRequest
  if (!state?.controls?.reveal) return Promise.resolve(false)
  const revision = state.revision
  dragRequest = bridge.prepareDrag().then(ready => {
    if (revision !== state?.revision) return false
    dragPrepared = ready
    return ready
  }).catch(error => {
    notice(error.message, true)
    return false
  }).finally(() => {
    if (state?.revision === revision) dragRequest = undefined
  })
  return dragRequest
}

function render(next) {
  const changed = state?.revision !== next.revision
  state = next
  if (changed) {
    dragPrepared = false
    dragRequest = undefined
    if (inspector.open) inspector.close()
  }
  openWith.hidden = !state.controls?.openWith || !navigator.platform.startsWith('Mac')
  refresh.hidden = dragFile.hidden = !state.controls?.reveal
  info.hidden = !state.controls?.info
  onTop.setAttribute('aria-pressed', String(state.onTop === true))
  onTop.setAttribute('aria-label', state.onTop ? '取消窗口置顶' : '窗口置顶')
  onTop.textContent = state.onTop ? '已置顶' : '置顶'
}

if (bridge) {
  let received = false
  bridge.onState((next) => { received = true; render(next) })
  void bridge.getState().then(next => { if (!received) render(next) }).catch(() => {})
  bridge.onCopyCommand(() => {
    const selection = window.getSelection()?.toString()
    if (selection) void window.pocket.copyText(selection).catch(error => notice(error.message, true))
    else document.dispatchEvent(new Event('viewer-copy-image'))
  })
  byId('viewer-inspector-close').addEventListener('click', () => inspector.close())
  inspector.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') event.stopPropagation()
  })
  info.addEventListener('click', () => { void inspect() })
  openWith.addEventListener('click', () => {
    closeMenu()
    void bridge.fileAction('openWith').catch(error => notice(error.message, true))
  })
  onTop.addEventListener('click', () => { void bridge.toggleOnTop().catch(error => notice(error.message, true)) })
  refresh.addEventListener('click', () => {
    closeMenu()
    if (state?.kind !== 'image') {
      document.dispatchEvent(new Event('viewer-refresh-document'))
      return
    }
    refresh.disabled = true
    notice('正在重新读取源文件…')
    void bridge.reloadImage().then(() => notice('已更新文件')).catch(error => {
      notice('无法刷新源文件，继续显示当前预览。' + error.message, true)
    }).finally(() => { refresh.disabled = false })
  })
  dragFile.addEventListener('pointerenter', () => { if (!dragPrepared) void prepareDrag() })
  dragFile.addEventListener('pointerdown', () => { if (!dragPrepared) void prepareDrag() })
  dragFile.addEventListener('dragstart', (event) => {
    event.preventDefault()
    if (dragPrepared) {
      bridge.startDrag()
      closeMenu()
    } else {
      void prepareDrag().then(ready => { if (ready) notice('文件已准备好，可以拖出。') })
    }
  })
  window.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'i' && !info.hidden && !event.shiftKey && !event.altKey) {
      event.preventDefault()
      void inspect()
    }
  })
}
