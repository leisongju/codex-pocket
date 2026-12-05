'use strict'

const { posix } = require('node:path')

// Rewrite relative targets only. Keep examples, anchors, titles and external links intact.
function movedLinks(text, document, oldPath, newPath) {
  let fence = ''
  const folder = posix.dirname(document)
  const destination = document === oldPath ? posix.dirname(newPath) : folder
  function change(raw) {
    const wrapped = raw.startsWith('<')
    const url = wrapped ? raw.slice(1, -1) : raw
    if (!url || /^[a-z][a-z\d+.-]*:|^[#/\\?]/i.test(url)) return raw
    const [, file, suffix] = /^([^?#]*)(.*)$/.exec(url)
    let decoded
    try { decoded = decodeURIComponent(file) } catch { return raw }
    const resolved = posix.normalize(posix.join(folder, decoded))
    if (resolved !== oldPath && destination === folder) return raw
    const next = posix.relative(destination, resolved === oldPath ? newPath : resolved)
    const target = next.split('/').map(s => encodeURIComponent(s).replaceAll('(', '%28').replaceAll(')', '%29')).join('/') + suffix
    return wrapped ? '<' + target + '>' : target
  }
  return text.split('\n').map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker && (!fence || marker[0] === fence[0] && marker.length >= fence.length)) { fence = fence ? '' : marker; return line }
    if (fence || /^(?:    |\t)/.test(line)) return line
    return line.replace(/(`+)(.*?)\1|(\]\(\s*|^ {0,3}\[[^\]]+\]:\s*)(<[^>\n]+>|[^\s)]+)/g,
      (match, code, _body, prefix, target) => code ? match : prefix + change(target))
  }).join('\n')
}
module.exports = { movedLinks }
