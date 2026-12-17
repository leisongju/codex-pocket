export type CatalogPage<T> = {
  threads: T[]
  nextCursor?: string | null
  verifiedAt?: number
  paginated?: boolean
}

export const catalogFreshMs = 45_000

export function appendCatalogThreads<T extends { id: string }>(current: T[], next: T[]) {
  const seen = new Set(current.map(({ id }) => id))
  return [...current, ...next.filter(({ id }) => {
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })]
}

export function mergeCatalogPage<T extends { id: string }>(
  previous: CatalogPage<T> | undefined, result: CatalogPage<T>, after: string | undefined, verifiedAt?: number,
): CatalogPage<T> {
  if (after) {
    // Reading older conversations says nothing about the freshness of the first page.
    return {
      threads: appendCatalogThreads(previous?.threads || [], result.threads), nextCursor: result.nextCursor,
      verifiedAt: previous?.verifiedAt, paginated: true,
    }
  }
  const threads = appendCatalogThreads([], result.threads)
  const boundary = threads.at(-1)
  if (previous?.paginated && result.nextCursor && boundary) {
    // Keep the previously loaded tail only when we know where the new first page ends.
    const index = previous.threads.findIndex(item => item.id === boundary.id)
    if (index >= 0) return {
      threads: appendCatalogThreads(threads, previous.threads.slice(index + 1)),
      nextCursor: previous.nextCursor, verifiedAt, paginated: true,
    }
  }
  return { threads, nextCursor: result.nextCursor, verifiedAt }
}
