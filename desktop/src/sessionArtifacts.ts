import { useCallback, useEffect, useMemo, useRef } from 'react'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { artifactFileName, artifactKind, isAbsoluteArtifactPath, isFileReference, isInlineArtifactReference, isInlineImageData, localReferencePath } from './artifactPaths'
import { pocket } from './desktop'
import type { ArtifactSource } from './desktop'
import { createArtifactHistoryScanner } from './artifactHistoryScanner'
import { remarkVisualizations, visualizationMarker } from './visualization'

interface ArtifactMessage {
  role: string
  kind?: string
  cwd?: string
  text?: string
  images?: readonly { source: string }[]
}

interface ArtifactScope {
  cwd: string
  host?: string | null
  cacheHost: string
  id?: string
}

type MarkdownNode = {
  type: string
  data?: { hProperties?: Record<string, unknown> }
  url?: string
  value?: string
  identifier?: string
  children?: MarkdownNode[]
}

const parser = unified().use(remarkParse).use(remarkVisualizations)
const referenceCache = new Map<string, ReturnType<typeof parseReferences>>()
const referenceCacheLimit = 2_000_000
let referenceCacheChars = 0
const emptyReferences = { links: [] as string[], displayed: [] as string[], visualizations: [] as string[] }

export function artifactKey({ path, cwd, host, cacheHost, id }: ArtifactSource) {
  if (isInlineImageData(path)) return path
  return JSON.stringify([host || '', cacheHost, id || '', isAbsoluteArtifactPath(path, host) ? '' : cwd, path])
}

export function galleryKey(source: ArtifactSource) {
  if (source.kind !== 'image' || isInlineImageData(source.path)) return artifactKey(source)
  const separator = source.cwd.includes('\\') && !source.host ? '\\' : '/'
  const path = isAbsoluteArtifactPath(source.path, source.host) ? source.path
    : source.cwd + (source.cwd.endsWith(separator) ? '' : separator) + source.path
  return JSON.stringify([source.host || '', source.cacheHost, source.id || '', path.replace(/([/\\])\.(?=[/\\])/g, '')])
}

export function artifactName(source: ArtifactSource) {
  return isInlineImageData(source.path) ? '会话图片' : artifactFileName(source.path, source.host)
}

export function createArtifactSource(reference: string, scope: ArtifactScope): ArtifactSource | undefined {
  const trimmed = reference.trim()
  if (isInlineImageData(trimmed)) return { ...scope, path: trimmed, kind: 'image' }
  const file = localReferencePath(trimmed, scope.cwd, scope.host)
  if (!file || (!isAbsoluteArtifactPath(file, scope.host) && !scope.cwd)) return
  const kind = artifactKind(file) || (isFileReference(file) ? 'binary' : undefined)
  if (!kind) return
  return { ...scope, path: file, kind }
}

function parseReferences(text: string) {
  const links: string[] = []
  const displayed: string[] = []
  const visualizations: string[] = []
  const definitions = new Map<string, string>()
  const used = new Set<string>()
  function visit(node: MarkdownNode) {
    const chart = node.data?.hProperties?.dataVisualization
    if (typeof chart === 'string') visualizations.push(chart)
    if ((node.type === 'link' || node.type === 'image' || node.type === 'definition') && node.url) links.push(node.url)
    if ((node.type === 'image' || node.type === 'link' && !node.children?.some(child => child.type === 'image')) && node.url) displayed.push(node.url)
    if (node.type === 'definition' && node.identifier && node.url && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url)
    if ((node.type === 'linkReference' || node.type === 'imageReference') && node.identifier) used.add(node.identifier)
    if (node.type === 'inlineCode' && node.value && isInlineArtifactReference(node.value)) links.push(node.value)
    node.children?.forEach(visit)
  }
  visit(parser.parse(text))
  for (const name of used) {
    const link = definitions.get(name)
    if (link) displayed.push(link)
  }
  return { links, displayed, visualizations }
}

function referencesIn(text: string) {
  if (!/[`[<]/.test(text) && !text.includes(visualizationMarker)) return emptyReferences
  const parsed = referenceCache.get(text)
  if (parsed) {
    referenceCache.delete(text)
    referenceCache.set(text, parsed)
    return parsed
  }
  const result = parseReferences(text)
  if (text.length <= 64_000) {
    referenceCache.set(text, result)
    referenceCacheChars += text.length
    while (referenceCache.size > 1000 || referenceCacheChars > referenceCacheLimit) {
      const oldest = referenceCache.keys().next().value!
      referenceCache.delete(oldest)
      referenceCacheChars -= oldest.length
    }
  }
  return result
}

function messageReferences(message: ArtifactMessage) {
  const images = (message.images ?? []).map(({ source }) => source)
  if (!message.text || message.role === 'activity' && message.kind !== 'plan') return { links: images, displayed: [] }
  const { links, displayed, visualizations } = referencesIn(message.text)
  return { links: [...images, ...links, ...(message.role === 'assistant' ? visualizations : [])], displayed }
}

export function artifactSources(text: string, scope: ArtifactScope) {
  return referencesIn(text).links.flatMap((reference) => {
    const source = createArtifactSource(reference, scope)
    return source ? [source] : []
  })
}

export async function prefetchArtifacts(sources: ArtifactSource[], shouldContinue = () => true) {
  const unique = new Map(sources.filter((source) => !isInlineImageData(source.path) && !['audio', 'video', 'binary'].includes(source.kind))
    .map((source) => [artifactKey(source), source]))
  const files = [...unique.values()]
  let ready = true
  for (let at = 0; at < files.length && shouldContinue(); at += 50) {
    const result = await pocket.prefetchArtifacts(files.slice(at, at + 50)).catch(() => undefined)
    if (!result || result.failed) ready = false
  }
  return ready && shouldContinue()
}

const historyScanner = createArtifactHistoryScanner(async (scope, cursor, shouldContinue, cachedFiles) => {
  const page = await pocket.readThread({ id: scope.id, host: scope.host ?? undefined, cursor, limit: 70, conversation: true, deferProfile: true })
  if (!shouldContinue() || page.thread.id !== scope.id) return
  const cwd = page.thread.cwd || scope.cwd
  const pending = new Map<string, ArtifactSource>()
  for (const message of page.messages) {
    const messageScope = { ...scope, cwd: message.cwd || cwd }
    for (const reference of messageReferences(message).links) {
      if (isInlineImageData(reference)) continue
      const source = createArtifactSource(reference, messageScope)
      if (source) {
        const key = artifactKey(source)
        if (!cachedFiles.has(key)) pending.set(key, source)
      }
    }
  }
  const ready = await prefetchArtifacts([...pending.values()], shouldContinue)
  if (ready) for (const key of pending.keys()) cachedFiles.add(key)
  return { ids: page.messages.map(message => message.id), nextCursor: page.nextCursor, ready }
})

export const invalidateArtifactPrefetch = historyScanner.clear

export function useSessionArtifacts({ messages, cwd, host, cacheHost, id, olderCursor }: ArtifactScope & {
  messages: readonly ArtifactMessage[]; olderCursor?: string
}) {
  const requested = useRef(new Set<string>())
  const parsed = useRef(new WeakMap<ArtifactMessage, ReturnType<typeof messageReferences>>())
  const sourceFor = useCallback((path: string, directory = cwd) => createArtifactSource(path, { cwd: directory, host, cacheHost, id }), [cwd, host, cacheHost, id])

  const { sources, gallery, documents } = useMemo(() => {
    const unique = new Map<string, ArtifactSource>()
    for (const message of messages) {
      let references = parsed.current.get(message)
      if (!references) {
        references = messageReferences(message)
        parsed.current.set(message, references)
      }
      for (const path of references.links) {
        const source = sourceFor(path, message.cwd)
        if (source) unique.set(galleryKey(source), source)
      }
    }
    const sources = [...unique.values()]
    return {
      sources,
      gallery: sources.filter((source) => source.kind === 'image'),
      documents: sources.filter((source) => source.kind !== 'image'),
    }
  }, [messages, sourceFor])

  useEffect(() => {
    if (!pocket.prefetchArtifacts || host === 'pocket-demo') return
    const pending = sources.filter((source) => !requested.current.has(artifactKey(source)))
    for (const source of pending) requested.current.add(artifactKey(source))
    void prefetchArtifacts(pending)
  }, [host, sources])

  useEffect(() => {
    if (!id || !olderCursor || !pocket.prefetchArtifacts || host === 'pocket-demo') return
    return historyScanner.start({ id, cwd, host, cacheHost }, olderCursor)
  }, [id, olderCursor, cwd, host, cacheHost])

  function attachedImages<T extends { source: string }>(message: Omit<ArtifactMessage, 'images'> & { images?: T[] }) {
    const visible = parsed.current.get(message)?.displayed
    if (!visible?.length || !message.images?.length) return message.images
    function displayKey(reference: string) {
      const file = sourceFor(reference, message.cwd)
      return file?.kind === 'image' ? galleryKey(file) : reference
    }
    const inline = new Set(visible.map(displayKey))
    return message.images.filter(image => !inline.has(displayKey(image.source)))
  }

  return { sourceFor, gallery, documents, collection: sources, attachedImages }
}
