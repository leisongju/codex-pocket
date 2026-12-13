import { useEffect, useState } from 'react'
import { artifactName } from './sessionArtifacts'
import { openExternalArtifact } from './reportResources'
import type { ArtifactSource } from './desktop'
import { pocket } from './desktop'
import { Dialog, errorText } from './components'
import { DocumentPane } from './DocumentPane'

export function QuickFilePreview({ source, onClose }: { source: ArtifactSource; onClose: () => void }) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    if (source.kind !== 'image') return
    let current = true
    if (source.path.startsWith('data:image/')) { setUrl(source.path); return }
    void pocket.prepareInlineImage(source).then(preview => {
      if (current) setUrl(preview.url)
    }).catch(cause => { if (current) setError(errorText(cause)) })
    return () => { current = false }
  }, [source])
  return <Dialog title={artifactName(source)} onClose={onClose}>
    <div className="quick-file-preview" onKeyDown={event => {
      if (event.key === ' ' &&
          !(event.target instanceof Element && event.target.closest('button, textarea, select, input'))) {
        event.preventDefault()
        onClose()
      }
    }}>
      {source.kind === 'image' ? url ? <img src={url} alt={artifactName(source)} /> :
        <p role={error ? 'alert' : 'status'}>{error || '正在读取图片…'}</p> :
        <DocumentPane source={source} standalone active onClose={onClose}
          onOpenArtifact={target => void openExternalArtifact(target)} />}
    </div>
  </Dialog>
}
