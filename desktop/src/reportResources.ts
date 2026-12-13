import { pocket, type ArtifactPreview, type ArtifactSource } from './desktop'
import { artifactDirectory } from './artifactPaths'
import { htmlSearchBridge } from './documentFind'
import { raster, reportResourcePath, scriptImages } from './reportImages'

const dataImage = /^data:image\/(?:png|jpeg|webp|gif|bmp|avif|x-icon);base64,/i

function relativeUrl(path: string) {
  return path.split('/').map(encodeURIComponent).join('/')
}

// The browser cannot use the app's private protocol or resolve relative paths
// against a single cached SSH file. Give linked reports their own lifetime.
export async function openExternalArtifact(source: ArtifactSource, preview?: ArtifactPreview) {
  if (source.kind === 'html' && source.host && navigator.platform.startsWith('Mac')) {
    // Oversized HTML can still be opened as an original file without a preview.
    const file = preview ?? await pocket.prepareArtifact(source).catch(() => undefined)
    if (file?.text && !file.truncated) {
      const { markup, images, linked } = await prepareReport(file.text, source, file.path, 'browser')
      if (linked) return pocket.openArtifactExternally({ ...source, browserReport: { markup, images, revision: file.revision } })
    }
  }
  return pocket.openArtifactExternally(source)
}

// Leave embedded images intact. Relative URLs resolve inside a per-report
// directory in the sandbox, never against the app or an arbitrary file URL.
export async function prepareReport(input: string, source: ArtifactSource, absolute: string, mode: boolean | 'browser',
  positionKey = '', retry: string[] = [], signal?: AbortSignal, widget?: { style: string; script: string }) {
  const interactive = mode !== false
  const nonce = crypto.randomUUID()
  const markup = document.createElement('template')
  markup.innerHTML = input
  if (widget && markup.content.querySelector('script[src]')) throw new Error('图表依赖外部脚本，聊天预览仅支持内嵌脚本。')
  const images = new Set<string>()
  const missing = new Set<string>()
  const directory = artifactDirectory(absolute, source.host) || source.cwd
  let requiresInteraction = false
  if (interactive || !markup.content.querySelector('img[src]')) {
    for (const script of markup.content.querySelectorAll('script:not([src])')) {
      for (const name of scriptImages(script.textContent ?? '', directory, !!source.host && !widget)) {
        if (!interactive) { requiresInteraction = true; break }
        images.add(name)
      }
      if (requiresInteraction) break
    }
  }
  const styles = new Map<string, string>()
  let styleBudget = 2 * 1024 * 1024
  for (const link of markup.content.querySelectorAll('link[rel="stylesheet"][href]')) {
    const path = reportResourcePath(link.getAttribute('href') || '')
    if (!path || !/\.css$/i.test(path) || missing.has(path)) continue
    if (!styles.has(path)) {
      signal?.throwIfAborted()
      try {
        if (styleBudget <= 0 || styles.size + missing.size >= 30) throw new Error()
        const file = await pocket.prepareArtifact({ ...source, kind: 'text', cwd: directory, path: './' + path, refresh: retry.includes(path) })
        if (file.text === undefined || file.truncated || file.text.length > styleBudget || /<\/style/i.test(file.text)) throw new Error()
        styleBudget -= file.text.length
        styles.set(path, file.text)
      } catch {
        missing.add(path)
        continue
      }
    }
    const style = document.createElement('style')
    style.textContent = styles.get(path)!
    link.replaceWith(style)
  }
  // Keep filter forms and their IDs/reset() in interactive mode. The iframe
  // sandbox and CSP block submissions, even for forms created by scripts.
  for (const node of markup.content.querySelectorAll(`iframe, object, embed, base, meta[http-equiv], link, audio, video, source, script[src]${interactive ? '' : ', script, form'}`)) {
    node.remove()
  }
  for (const image of markup.content.querySelectorAll('img[src]')) {
    const value = image.getAttribute('src') || ''
    if (dataImage.test(value)) continue
    const path = reportResourcePath(value)
    if (!path || !raster.test(path)) {
      image.removeAttribute('src')
      continue
    }
    images.add(path)
    image.setAttribute('src', relativeUrl(path))
    if (!image.hasAttribute('loading')) image.setAttribute('loading', 'lazy')
  }
  for (const node of markup.content.querySelectorAll('*')) {
    for (const attr of [...node.attributes]) {
      if (attr.name === 'href' && !attr.value.startsWith('#')) {
        // Interactive galleries build their left/right pairs from the original
        // anchor path. Only retain links to images already in the manifest.
        const path = interactive && node.localName === 'a' && reportResourcePath(attr.value)
        if (path && images.has(path)) node.setAttribute('href', relativeUrl(path))
        else node.removeAttribute(attr.name)
      } else if ((!interactive && attr.name.startsWith('on')) || ['autofocus', 'srcset', 'ping', 'action', 'formaction', 'xlink:href'].includes(attr.name) ||
          (attr.name === 'src' && node.localName !== 'img')) {
        node.removeAttribute(attr.name)
      }
    }
  }
  const head = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
  const linked = images.size > 0 || styles.size > 0
  // HTTP supplies the sandbox policy. Do not leak the Pocket bridge or its
  // position key into the browser, or restrict images to pocket-artifact:.
  if (mode === 'browser') {
    return { markup: linked ? head + markup.innerHTML : '', images: [...images], missing: [...missing], requiresInteraction, linked }
  }
  const scriptPolicy = interactive ? "'unsafe-inline'" : "'nonce-" + nonce + "'"
  const html = `${head}
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${scriptPolicy}; style-src 'unsafe-inline'; img-src data: pocket-artifact://reports; font-src data:; form-action 'none'; base-uri 'none'">
    <style>${widget?.style ?? '::highlight(artifact-match){background:#ffe488;color:#17120b}::highlight(artifact-match-active){background:#eea84a;color:#17120b}'}</style>
    <script nonce="${nonce}">${widget?.script ?? htmlSearchBridge(positionKey)}</script>${markup.innerHTML}`
  return { markup: html, images: [...images], missing: [...missing], requiresInteraction, linked }
}
