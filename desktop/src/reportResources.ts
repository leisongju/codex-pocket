import { pocket, type ArtifactSource } from './desktop'
import { artifactDirectory } from './artifactPaths'
import { createArtifactSource } from './sessionArtifacts'

type Resource = { path: string; kind: 'image' | 'style' }
type Loaded = { path: string; value: string; kind: Resource['kind'] }
const raster = /\.(?:png|jpe?g|webp|gif|bmp|avif|ico)$/i
const dataImage = /^data:image\/(?:png|jpeg|webp|gif|bmp|avif);base64,/i

export function reportResourcePath(value: string) {
  try {
    const relative = decodeURIComponent(value.trim().split(/[?#]/, 1)[0]).replace(/^(?:\.\/)+/, '')
    if (!relative || relative.length > 800 || /^[~/]/.test(relative) || /[:\\\x00-\x1f]/.test(relative) ||
        relative.split('/').some(part => !part || part.startsWith('.'))) return
    return relative
  } catch { return undefined }
}

export function reportResources(input: string) {
  const template = document.createElement('template')
  template.innerHTML = input
  const values = new Map<string, Resource>()
  for (const image of template.content.querySelectorAll('img[src]')) {
    const path = reportResourcePath(image.getAttribute('src') || '')
    if (path && raster.test(path)) values.set(path, { path, kind: 'image' })
  }
  for (const link of template.content.querySelectorAll('link[rel="stylesheet"][href]')) {
    const path = reportResourcePath(link.getAttribute('href') || '')
    if (path && /\.css$/i.test(path)) values.set(path, { path, kind: 'style' })
  }
  return [...values.values()].slice(0, 30)
}

async function imageData(url: string) {
  // Decode in the trusted renderer and generate a raster-only data URL for the sandboxed report.
  const image = new Image()
  image.crossOrigin = 'anonymous'
  image.src = url
  await image.decode()
  const scale = Math.min(1, 1200 / Math.max(image.naturalWidth, image.naturalHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height)
  const value = canvas.toDataURL('image/png')
  if (!dataImage.test(value)) throw new Error('无法生成安全图片预览。')
  return value
}

export async function loadReportResources(input: string, file: ArtifactSource, absolute: string, retry = false) {
  const directory = artifactDirectory(absolute, file.host) || file.cwd
  const loaded: Loaded[] = []
  const missing: string[] = []
  let budget = 2 * 1024 * 1024
  for (const resource of reportResources(input)) {
    try {
      const target = createArtifactSource('./' + resource.path.split('/').map(encodeURIComponent).join('/'), { ...file, cwd: directory })
      if (!target) throw new Error('无可用文件路径。')
      if (retry) await pocket.refreshArtifact(target)
      let value: string | undefined
      if (resource.kind === 'image') {
        const preview = await pocket.prepareInlineImage(target)
        value = await imageData(preview.url)
      } else {
        value = (await pocket.prepareArtifact(target)).text
        if (value?.length && /<\/style/i.test(value)) throw new Error('该样式包含结束标签。')
      }
      if (value === undefined || value.length > budget) throw new Error('附属资源超过预览预算。')
      budget -= value.length
      loaded.push({ ...resource, value })
    } catch {
      missing.push(resource.path)
    }
  }
  return { loaded, missing }
}
