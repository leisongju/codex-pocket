const { execFile } = require('node:child_process')
const fs = require('node:fs/promises')
const path = require('node:path')
const { promisify } = require('node:util')
const { resolveReference } = require('./artifact-store.cjs')
const exec = promisify(execFile)
const inlineImage = /^data:image\/(?:png|jpeg|webp|gif|bmp|avif);base64,/i

function createViewerActions({ dialog, nativeImage, clipboard, openFile, localArtifact, settingsFile, hosts, sendCitation }) {
  let preferences = {}
  let write = Promise.resolve()
  const ready = fs.readFile(settingsFile, 'utf8').then(text => {
    const value = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) preferences = value
  }).catch(() => {})

  const extension = (filename) => path.extname(filename).toLowerCase() || '(无扩展名)'
  const isApplication = (filename) => typeof filename === 'string' && path.isAbsolute(filename) && /\.app$/i.test(filename)
  const openWithApp = (filename, application) => exec('/usr/bin/open', ['-a', application, filename], { timeout: 10_000 })

  async function openRemembered(record) {
    await ready
    const preferred = preferences[extension(record.name)]
    if (process.platform !== 'darwin' || !isApplication(preferred)) return false
    if (!(await fs.stat(preferred).catch(() => null))?.isDirectory()) return false
    await openWithApp(record.filename, preferred)
    return true
  }

  async function openWith(source, window) {
    if (process.platform !== 'darwin') return openFile(source)
    const selection = await dialog.showOpenDialog(window, {
      title: '选择打开文件的应用', defaultPath: '/Applications', properties: ['openFile'],
      filters: [{ name: 'macOS 应用', extensions: ['app'] }],
    })
    const application = selection.filePaths[0]
    if (selection.canceled || !application) return false
    if (!isApplication(application)) throw new Error('请选择一个 macOS 应用。')
    const record = await localArtifact(source)
    const suffix = extension(record.name)
    const confirmation = await dialog.showMessageBox(window, {
      type: 'question', buttons: ['打开', '取消'], defaultId: 0, cancelId: 1,
      message: '用 ' + path.basename(application, '.app') + ' 打开 ' + record.name,
      checkboxLabel: '记住 Pocket 中 ' + suffix + ' 文件的打开方式',
    })
    if (confirmation.response !== 0) return false
    await openWithApp(record.filename, application)
    if (confirmation.checkboxChecked) {
      await ready
      preferences[suffix] = application
      write = write.catch(() => {}).then(async () => {
        const temporary = settingsFile + '.tmp'
        await fs.writeFile(temporary, JSON.stringify(preferences), { mode: 0o600 })
        await fs.rename(temporary, settingsFile)
      })
      await write
    }
    return true
  }

  async function copyImage(source, dataUrl) {
    if (source.kind !== 'image') throw new Error('请选择图片。')
    const encoded = dataUrl ?? (inlineImage.test(source.path) ? source.path : undefined)
    if (encoded !== undefined && (typeof encoded !== 'string' || !inlineImage.test(encoded) || encoded.length > 24 * 1024 * 1024)) {
      throw new Error('图片选区太大或格式无效。')
    }
    const image = encoded ? nativeImage.createFromDataURL(encoded)
      : nativeImage.createFromPath((await localArtifact(source)).filename)
    if (image.isEmpty()) throw new Error('当前图片无法复制。')
    clipboard.writeImage(image)
  }

  function cite(source, citation = {}, owner) {
    const inline = inlineImage.test(source.path)
    const host = hosts().find(item => item.id === source.cacheHost && (item.alias || '') === (source.host || '')) ||
      hosts().find(item => (item.alias || '') === (source.host || ''))
    if (!host) throw new Error('找不到此文件的执行环境。')
    const capped = (input, max) => typeof input === 'string' ? input.trim().slice(0, max) : ''
    const literal = inline ? '会话图片' : resolveReference(source.path, source.cwd, source.host)
    const location = []
    if (Number.isSafeInteger(citation.page) && citation.page > 0) location.push('第 ' + citation.page + ' 页')
    if (Number.isSafeInteger(citation.line) && citation.line > 0) location.push('第 ' + citation.line + ' 行')
    const heading = capped(citation.heading, 300)
    if (heading) location.push('章节「' + heading + '」')
    const region = citation.region
    if (region && [region.x, region.y, region.width, region.height].every(value => Number.isSafeInteger(value) && value >= 0)
        && region.width > 0 && region.height > 0) {
      location.push(`像素选区 (x=${region.x}, y=${region.y}, 宽=${region.width}, 高=${region.height})`)
    }
    const quote = capped(citation.text, 4800)
    const text = [
      '参考文件 ' + literal + (location.length ? ' · ' + location.join(' · ') : ''),
      quote && quote.split('\n').map(line => '> ' + line).join('\n'),
    ].filter(Boolean).join('\n\n')
    sendCitation(owner, { text, target: { id: source.id, hostId: host.id, directory: source.cwd }, ...(inline ? { image: source.path } : {}) })
  }

  return { openWith, openRemembered, copyImage, cite }
}

module.exports = { createViewerActions }
