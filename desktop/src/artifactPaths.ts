import type { ArtifactKind } from './desktop'

const windowsDrive = /^[a-z]:[\\/]/i
const urlScheme = /^[a-z][a-z\d+.-]*:/i
const fileUrl = /^file:\/\//i
const sandboxPath = /^sandbox:(\/(?!\/))/i
const rasterData = /^data:image\/(?:png|jpeg|webp|gif|bmp|avif);base64,/i
const formats: ReadonlyArray<[ArtifactKind, RegExp]> = [
  ['markdown', /\.(md|markdown)$/i],
  ['html', /\.(html|htm)$/i],
  ['pdf', /\.pdf$/i],
  ['image', /\.(png|jpe?g|gif|webp|bmp|avif|ico)$/i],
  ['audio', /\.(mp3|wav|flac|aac|oga|ogg|m4a)$/i],
  ['video', /\.(mp4|m4v|webm|ogv|mov)$/i],
  ['text', /\.(txt|log|csv|tsv|jsonl?|py|jsx?|tsx?|css|xml|svg|ya?ml|toml|ini|sh|swift|mm?|rs|go|java|c|cpp|h|sql|rtf|diff|patch)$/i],
]

export function artifactKind(path: string): ArtifactKind | undefined {
  return formats.find(([, extension]) => extension.test(path))?.[0]
}

export function isFileReference(path: string) {
  return !/[\\/]$/.test(path) && (/(?:^|[\\/])[^\\/]*\.[\p{L}\p{N}_-]{1,24}$/u.test(path) || /[\\/]/.test(path))
}

export function isInlineImageData(reference: string) {
  return reference.length <= 16 * 1024 * 1024 && rasterData.test(reference)
}

export function isInlineArtifactReference(path: string) {
  if (path.includes('\n')) return false
  const pathLike = path.startsWith('/') || /^\.\.?[\\/]/.test(path) || windowsDrive.test(path) || fileUrl.test(path) || sandboxPath.test(path) ||
    (path.includes('\\') && !path.startsWith('\\\\') && !urlScheme.test(path))
  const file = pathLike && localReferencePath(path, '')
  return !!file && /\.[\p{L}\p{N}_-]{1,24}$/u.test(file)
}

export function isAbsoluteArtifactPath(path: string, host?: string | null) {
  return path.startsWith('/') || (!host && windowsDrive.test(path))
}

export function localReferencePath(reference: string, cwd: string, host?: string | null): string | undefined {
  let path = reference.trim()
  if (!path || path.startsWith('#')) return
  const fromUrl = fileUrl.test(path)
  if (fromUrl) {
    try {
      const url = new URL(path)
      if (url.hostname) return
      path = url.pathname
    } catch { return }
  } else if (sandboxPath.test(path)) {
    path = path.slice('sandbox:'.length)
  } else if (path.startsWith('//') || (urlScheme.test(path) && (host || !windowsDrive.test(path)))) return

  if (!artifactKind(path)) path = path.split(/[?#]/, 1)[0] || ''
  try { path = decodeURIComponent(path) } catch { /* A literal percent sign is valid in a filename. */ }
  if (!path || path.includes('\0') || (host && windowsDrive.test(path))) return
  if (fromUrl && !host && windowsDrive.test(path.slice(1))) path = path.slice(1)
  const withoutPosition = path.replace(/:\d+(?::\d+)?$/, '')
  if (artifactKind(withoutPosition)) path = withoutPosition
  return !host && (windowsDrive.test(cwd) || windowsDrive.test(path)) ? path.replace(/\//g, '\\') : path
}

function finalSeparator(path: string, host?: string | null) {
  const slash = path.lastIndexOf('/')
  return !host && windowsDrive.test(path) ? Math.max(slash, path.lastIndexOf('\\')) : slash
}

export function artifactDirectory(path: string, host?: string | null) {
  const separator = finalSeparator(path, host)
  return separator < 0 ? '' : path.slice(0, separator + 1)
}

export function artifactFileName(path: string, host?: string | null) {
  return path.slice(finalSeparator(path, host) + 1)
}

export function deliveryReferencePath(reference: string, cwd: string, host?: string | null): string | undefined {
  const value = reference.trim()
  if (!value || /[\r\n\0]/.test(value)) return
  // A registered deliverable is a literal filesystem path, including #, ?,
  // and % in a filename. Decode only explicit file URLs.
  if (fileUrl.test(value)) return localReferencePath(value, cwd, host)
  if (urlScheme.test(value) && (host || !windowsDrive.test(value))) return
  return value
}

export function deliveryDisplayPath(reference: string, cwd: string, host?: string | null) {
  const path = deliveryReferencePath(reference, cwd, host) || reference
  if (!cwd || isAbsoluteArtifactPath(path, host) || /^\\\\/.test(path) || /^[a-z][a-z\d+.-]*:/i.test(path)) return path
  const separator = !host && (windowsDrive.test(cwd) || cwd.startsWith('\\\\')) ? '\\' : '/'
  return cwd.endsWith(separator) ? cwd + path : cwd + separator + path
}
