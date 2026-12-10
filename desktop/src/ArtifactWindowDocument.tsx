import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter/wght.css'
import '@fontsource-variable/geist-mono/wght.css'
import './styles.css'
import { DocumentPane } from './DocumentPane'
import type { ArtifactCitation, ArtifactOpenOptions, ArtifactReadingBookmark, ArtifactSource } from './desktop'
import { errorText } from './components'

interface ViewerDocumentState { file?: ArtifactSource; revision: number; bookmark?: ArtifactReadingBookmark }

const bridge = (window as Window & { imageViewer?: {
  getState: () => Promise<ViewerDocumentState>
  onState: (listener: (state: ViewerDocumentState) => void) => () => void
  close: () => Promise<void>
  cite: (citation: ArtifactCitation) => Promise<void>
  comparisonFiles: () => Promise<ArtifactSource[]>
  openRelated: (source: ArtifactSource, gallery: ArtifactSource[], options?: ArtifactOpenOptions) => Promise<void>
} }).imageViewer

const loadComparisonFiles = bridge ? () => bridge.comparisonFiles() : undefined

function ViewerDocument() {
  const [state, setState] = useState<ViewerDocumentState>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (!bridge) return
    let received = false
    let alive = true
    const unsubscribe = bridge.onState((snapshot) => { received = true; setState(snapshot) })
    void bridge.getState().then(snapshot => { if (alive && !received) setState(snapshot) }).catch(() => {})
    return () => { alive = false; unsubscribe() }
  }, [])
  useEffect(() => { setError('') }, [state?.revision])
  if (!state?.file || !bridge) return null
  return <>
    {error && <p className="viewer-action-status" role="alert" data-error="true">{error}</p>}
    <DocumentPane key={state.revision} source={state.file} initialBookmark={state.bookmark} standalone onClose={() => { void bridge.close() }}
      comparisonFiles={loadComparisonFiles}
      onCite={(_source, citation) => bridge.cite(citation)}
      onOpenArtifact={(source, gallery, options) => {
        setError('')
        void bridge.openRelated(source, gallery, options).catch((failure) => setError(errorText(failure)))
      }} />
  </>
}

createRoot(document.getElementById('viewer-document')!).render(<ViewerDocument />)
