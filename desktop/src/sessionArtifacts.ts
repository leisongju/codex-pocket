import { useCallback, useEffect, useMemo, useRef } from 'react'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { artifactFileName, artifactKind, isAbsoluteArtifactPath, isFileReference, isInlineArtifactReference, isInlineImageData, localReferencePath } from './artifactPaths'
import { pocket } from './desktop'
import type { ArtifactSource } from './desktop'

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
  url?: string
  value?: string
  identifier?: string
  children?: MarkdownNode[]
}

const parser = unified().use(remarkParse)
const historyScans = new Map<string, { users: number; stopped: boolean }>()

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

function referencesIn(text: string) {
  const links: string[] = []
  const displayed: string[] = []
  const definitions = new Map<string, string>()
  const used = new Set<string>()
  function visit(node: MarkdownNode) {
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
  return { links, displayed }
}

function messageReferences(message: ArtifactMessage) {
  const images = (message.images ?? []).map(({ source }) => source)
  if (!message.text || message.role === 'activity' && message.kind !== 'plan') return { links: images, displayed: [] }
  const { links, displayed } = referencesIn(message.text)
  return { links: [...images, ...links], displayed }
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
  for (let at = 0; at < files.length && shouldContinue(); at += 50) {
    await pocket.prefetchArtifacts(files.slice(at, at + 50)).catch(() => {})
  }
}

function scanEarlierArtifacts(scope: ArtifactScope & { id: string }, firstCursor: string) {
  const key = JSON.stringify([scope.host || '', scope.cacheHost, scope.id, firstCursor])
  let state = historyScans.get(key)
  if (!state) {
    const scan = { users: 0, stopped: false }
    state = scan
    historyScans.set(key, scan)
    void (async () => {
      const seenCursors = new Set<string>()
      const seenFiles = new Set<string>()
      let cursor: string | null | undefined = firstCursor
      while (!scan.stopped && cursor && !seenCursors.has(cursor)) {
        seenCursors.add(cursor)
        const page = await pocket.readThread({ id: scope.id, host: scope.host ?? undefined, cursor, limit: 70 })
        if (scan.stopped || page.thread.id !== scope.id) return
        const pageScope = { ...scope, cwd: page.thread.cwd || scope.cwd }
        const pending: ArtifactSource[] = []
        for (const message of page.messages) {
          for (const reference of messageReferences(message).links) {
            if (isInlineImageData(reference)) continue
            const source = createArtifactSource(reference, { ...pageScope, cwd: message.cwd || pageScope.cwd })
            if (!source) continue
            const fileKey = artifactKey(source)
            if (seenFiles.has(fileKey)) continue
            seenFiles.add(fileKey)
            pending.push(source)
          }
        }
        await prefetchArtifacts(pending, () => !scan.stopped)
        cursor = page.nextCursor
      }
    })().catch(() => {})
  }
  state.users++
  const scan = state
  return () => {
    scan.users--
    if (scan.users) return
    scan.stopped = true
    historyScans.delete(key)
  }
}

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
    return scanEarlierArtifacts({ id, cwd, host, cacheHost }, olderCursor)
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
