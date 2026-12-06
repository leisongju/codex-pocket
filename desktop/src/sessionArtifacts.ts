import { useCallback, useEffect, useMemo, useRef } from 'react'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { artifactFileName, artifactKind, isAbsoluteArtifactPath, isFileReference, isInlineArtifactReference, localReferencePath } from './artifactPaths'
import { pocket } from './desktop'
import type { ArtifactSource } from './desktop'

interface ArtifactMessage {
  role: string
  kind?: string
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
  children?: MarkdownNode[]
}

const parser = unified().use(remarkParse)
const inlineImage = /^data:image\/(?:png|jpeg|webp|gif|bmp);base64,/i
const historyScans = new Map<string, { users: number; stopped: boolean }>()

export function artifactKey({ path, cwd, host, cacheHost, id }: ArtifactSource) {
  if (inlineImage.test(path)) return path
  return JSON.stringify([host || '', cacheHost, id || '', isAbsoluteArtifactPath(path, host) ? '' : cwd, path])
}

export function artifactName(source: ArtifactSource) {
  return inlineImage.test(source.path) ? '会话图片' : artifactFileName(source.path, source.host)
}

export function createArtifactSource(reference: string, scope: ArtifactScope): ArtifactSource | undefined {
  const trimmed = reference.trim()
  if (inlineImage.test(trimmed)) return { ...scope, path: trimmed, kind: 'image' }
  const file = localReferencePath(trimmed, scope.cwd, scope.host)
  if (!file || (!isAbsoluteArtifactPath(file, scope.host) && !scope.cwd)) return
  const kind = artifactKind(file) || (isFileReference(file) ? 'binary' : undefined)
  if (!kind) return
  return { ...scope, path: file, kind }
}

function referencesIn(text: string) {
  const links: string[] = []
  function visit(node: MarkdownNode) {
    if ((node.type === 'link' || node.type === 'image' || node.type === 'definition') && node.url) links.push(node.url)
    if (node.type === 'inlineCode' && node.value && isInlineArtifactReference(node.value)) links.push(node.value)
    node.children?.forEach(visit)
  }
  visit(parser.parse(text))
  return links
}

function messageReferences(message: ArtifactMessage) {
  const references = (message.images ?? []).map(({ source }) => source)
  if (message.text && (message.role !== 'activity' || message.kind === 'plan')) references.push(...referencesIn(message.text))
  return references
}

export function artifactSources(text: string, scope: ArtifactScope) {
  return referencesIn(text).flatMap((reference) => {
    const source = createArtifactSource(reference, scope)
    return source ? [source] : []
  })
}

export async function prefetchArtifacts(sources: ArtifactSource[], shouldContinue = () => true) {
  const unique = new Map(sources.filter((source) => !inlineImage.test(source.path) && !['audio', 'video', 'binary'].includes(source.kind))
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
          for (const reference of messageReferences(message)) {
            if (inlineImage.test(reference)) continue
            const source = createArtifactSource(reference, pageScope)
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
  const parsed = useRef(new WeakMap<ArtifactMessage, string[]>())
  const sourceFor = useCallback((path: string, directory = cwd) => createArtifactSource(path, { cwd: directory, host, cacheHost, id }), [cwd, host, cacheHost, id])

  const { sources, gallery, documents } = useMemo(() => {
    const unique = new Map<string, ArtifactSource>()
    for (const message of messages) {
      let references = parsed.current.get(message)
      if (!references) {
        references = messageReferences(message)
        parsed.current.set(message, references)
      }
      for (const path of references) {
        const source = sourceFor(path)
        if (source) unique.set(artifactKey(source), source)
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

  return { sourceFor, gallery, documents, collection: sources }
}
