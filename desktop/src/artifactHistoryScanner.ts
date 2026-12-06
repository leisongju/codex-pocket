export type ArtifactHistoryScope = { host?: string | null; cacheHost: string; id: string; cwd: string }
type ClearedArtifactScope = { host?: string; id?: string }
type Page = { ids: readonly string[]; nextCursor?: string | null; ready: boolean }
type Coverage = { scope: ArtifactHistoryScope; anchors: Set<string>; verifiedAt: number }

const maxThreads = 32
const fullScanInterval = 10 * 60_000

export function createArtifactHistoryScanner(readPage: (
  scope: ArtifactHistoryScope, cursor: string, shouldContinue: () => boolean, cachedFiles: Set<string>,
) => Promise<Page | undefined>) {
  const coverage = new Map<string, Coverage>()
  const scans = new Map<string, { scope: ArtifactHistoryScope; users: number; stopped: boolean }>()

  function start(scope: ArtifactHistoryScope, firstCursor: string) {
    const scopeKey = JSON.stringify([scope.host || '', scope.cacheHost, scope.id, scope.cwd])
    const requestKey = JSON.stringify([scopeKey, firstCursor])
    let scan = scans.get(requestKey)
    if (!scan) {
      const active = { scope, users: 0, stopped: false }
      scan = active
      scans.set(requestKey, active)
      const previous = coverage.get(scopeKey)
      const knownTail = previous && Date.now() - previous.verifiedAt < fullScanInterval ? previous : undefined
      void (async () => {
        const cursors = new Set<string>()
        const cachedFiles = new Set<string>()
        let cursor: string | null | undefined = firstCursor
        let anchors: Set<string> | undefined
        let tailVerifiedAt: number | undefined
        while (!active.stopped && cursor && !cursors.has(cursor)) {
          cursors.add(cursor)
          const page = await readPage(scope, cursor, () => !active.stopped, cachedFiles)
          if (active.stopped || !page) return
          // Leave pages with missing attachments eligible for another scan.
          if (!page.ready) anchors = undefined
          else if (!anchors && page.ids.length) anchors = new Set(page.ids)
          cursor = page.nextCursor
          if (knownTail && page.ids.some(id => knownTail.anchors.has(id))) {
            tailVerifiedAt = knownTail.verifiedAt
            break
          }
        }
        if (active.stopped || !anchors || (cursor && tailVerifiedAt === undefined)) return
        coverage.delete(scopeKey)
        coverage.set(scopeKey, { scope, anchors, verifiedAt: tailVerifiedAt ?? Date.now() })
        if (coverage.size > maxThreads) coverage.delete(coverage.keys().next().value!)
      })().catch(() => {})
    }
    scan.users++
    const owner = scan
    return () => {
      if (--owner.users) return
      owner.stopped = true
      if (scans.get(requestKey) === owner) scans.delete(requestKey)
    }
  }

  function clear(scope: ClearedArtifactScope) {
    const matches = (entry: ArtifactHistoryScope) => (!scope.host || scope.host === entry.cacheHost) && (!scope.id || scope.id === entry.id)
    for (const [key, value] of coverage) {
      if (matches(value.scope)) coverage.delete(key)
    }
    for (const [key, scan] of scans) {
      if (!matches(scan.scope)) continue
      scan.stopped = true
      scans.delete(key)
    }
  }

  return { start, clear }
}
