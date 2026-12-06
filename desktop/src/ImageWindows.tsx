import { useCallback, useEffect, useRef } from 'react'
import { errorText } from './components'
import { pocket } from './desktop'
import type { ArtifactOpenOptions, ArtifactSource } from './desktop'
import { artifactKey } from './sessionArtifacts'

export function useImageWindows(notify: (message: string) => void) {
  const galleries = useRef(new Map<string, readonly ArtifactSource[]>())

  useEffect(() => {
    if (!pocket?.onImageWindowRequest || !pocket.onImageWindowReleased) return
    const unsubscribeRequest = pocket.onImageWindowRequest(({ galleryId, requestId, index }) => {
      const source = galleries.current.get(galleryId)?.[index]
      void pocket.provideImageWindowSource({ galleryId, requestId, source }).catch(() => {})
    })
    const unsubscribeReleased = pocket.onImageWindowReleased((galleryId) => galleries.current.delete(galleryId))
    return () => { unsubscribeRequest(); unsubscribeReleased(); galleries.current.clear() }
  }, [])

  return useCallback((source: ArtifactSource, gallery: readonly ArtifactSource[], options?: ArtifactOpenOptions) => {
    const key = artifactKey(source)
    const collection = options?.collection || gallery
    const matched = collection.findIndex((item) => item === source || artifactKey(item) === key)
    const items = matched < 0 ? [...collection, source] : collection
    const index = matched < 0 ? items.length - 1 : matched
    const galleryId = crypto.randomUUID()
    galleries.current.set(galleryId, items)
    const sources = items.map(item => item.path.startsWith('data:') ? null : item)
    void pocket.openImageWindow({ independent: options?.independent, anchor: options?.anchor, context: options?.context,
      galleryId, index, count: items.length, source, sources }).catch((error) => {
      galleries.current.delete(galleryId)
      notify(errorText(error))
    })
  }, [notify])
}
