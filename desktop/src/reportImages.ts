export const raster = /\.(?:png|jpe?g|webp|gif|bmp|avif|ico)$/i

export function reportResourcePath(value: string) {
  try {
    const relative = decodeURIComponent(value.trim().split(/[?#]/, 1)[0]).replace(/^(?:\.\/)+/, '')
    if (!relative || relative.length > 800 || /^[~/]/.test(relative) || /[:\\\x00-\x1f]/.test(relative) ||
        relative.split('/').some(part => !part || part.startsWith('.'))) return
    return relative
  } catch { return undefined }
}

function parentDirectory(path: string) {
  return path.slice(0, path.lastIndexOf('/', path.lastIndexOf('/') - 1) + 1)
}

// Resolve a failed URL back to its manifest key for the retry button.
// The caller still checks exact membership before accepting a message.
export function reportImageRequest(value: string, report?: string) {
  if (!report || !value.startsWith('../')) return reportResourcePath(value)
  const sibling = reportResourcePath(value.slice(3))
  const parent = parentDirectory(report)
  if (parent.length > 1 && sibling?.includes('/')) return parent + sibling
}

// Gallery scripts often store absolute filenames in inline JSON, then
// compute relative URLs at display time. Never evaluate the script here.
export function* scriptImages(script: string, directory: string, remote: boolean) {
  const parent = parentDirectory(directory)
  const literals = /(["'`])([^"'`\\<>\r\n]{1,800}\.(?:png|jpe?g|webp|gif|bmp|avif|ico)(?:[?#][^"'`\\<>\r\n]{0,160})?)\1/gi
  for (const [, , value] of script.matchAll(literals)) {
    if (value.includes('${')) continue
    if (value.startsWith('/') && !value.startsWith(directory)) {
      // A combined remote report can reference a second export next to it.
      // Require the full literal filename. Never accept arbitrary ../ URLs.
      if (!remote || parent.length <= 1 || !value.startsWith(parent)) continue
      const sibling = reportResourcePath(value.slice(parent.length))
      if (sibling?.includes('/') && raster.test(sibling)) yield parent + sibling
    } else {
      const name = reportResourcePath(value.startsWith(directory) ? value.slice(directory.length) : value)
      if (name && raster.test(name)) yield name
    }
  }
}
