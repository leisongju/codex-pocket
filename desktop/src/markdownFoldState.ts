export type MarkdownFoldState = Record<string, boolean>

type FoldPath = readonly (readonly [title: string, occurrence: number])[]

export function markdownFoldIds(view: HTMLElement): Map<HTMLDetailsElement, string> {
  const ids = new Map<HTMLDetailsElement, string>()
  const markdown = view.matches('.artifact-markdown') ? view : view.querySelector('.artifact-markdown')
  if (!markdown) return ids

  const paths = new Map<HTMLDetailsElement, FoldPath>()
  const occurrences = new Map<HTMLDetailsElement | null, Map<string, number>>()
  for (const fold of markdown.querySelectorAll<HTMLDetailsElement>('details')) {
    const parent = fold.parentElement?.closest<HTMLDetailsElement>('details') ?? null
    const title = (fold.querySelector(':scope > summary')?.textContent ?? '').replace(/\s+/g, ' ').trim()
    let siblings = occurrences.get(parent)
    if (!siblings) {
      siblings = new Map()
      occurrences.set(parent, siblings)
    }
    const occurrence = siblings.get(title) ?? 0
    siblings.set(title, occurrence + 1)
    const ancestor = parent && paths.get(parent)
    const path: FoldPath = [...(ancestor || []), [title, occurrence]]
    paths.set(fold, path)
    ids.set(fold, JSON.stringify(path))
  }
  return ids
}

export function readMarkdownFolds(view: HTMLElement): MarkdownFoldState {
  const state: MarkdownFoldState = {}
  for (const [fold, id] of markdownFoldIds(view)) state[id] = fold.open
  return state
}

export function restoreMarkdownFolds(view: HTMLElement, state?: MarkdownFoldState) {
  for (const [fold, id] of markdownFoldIds(view)) {
    let open = state?.[id]
    if (typeof open !== 'boolean') {
      // A new fold can reuse a DOM element previously toggled by the reader.
      const original = fold.dataset.markdownFoldOpen
      if (original !== 'true' && original !== 'false') continue
      open = original === 'true'
    }
    if (fold.open !== open) fold.open = open
  }
}
