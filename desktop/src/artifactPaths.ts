const windowsDrive = /^[a-z]:[\\/]/i
const urlScheme = /^[a-z][a-z\d+.-]*:/i
const fileUrl = /^file:\/\//i
export const artifactExtension = /\.(md|markdown|html|htm|pdf|png|jpe?g|gif|webp|bmp)$/i

export function isInlineArtifactReference(path: string) {
  if (path.includes('\n')) return false
  const pathLike = path.startsWith('/') || /^\.\.?[\\/]/.test(path) || windowsDrive.test(path) || fileUrl.test(path) ||
    (path.includes('\\') && !path.startsWith('\\\\') && !urlScheme.test(path))
  return pathLike && artifactExtension.test(localReferencePath(path, '') || '')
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
  } else if (path.startsWith('//') || (urlScheme.test(path) && (host || !windowsDrive.test(path)))) return

  if (!artifactExtension.test(path)) path = path.split(/[?#]/, 1)[0] || ''
  try { path = decodeURIComponent(path) } catch { /* A literal percent sign is valid in a filename. */ }
  if (!path || path.includes('\0') || (host && windowsDrive.test(path))) return
  if (fromUrl && !host && windowsDrive.test(path.slice(1))) path = path.slice(1)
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
