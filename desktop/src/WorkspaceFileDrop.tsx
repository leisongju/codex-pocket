import { useEffect, useState } from 'react'
import { FilePlus2 } from 'lucide-react'
import { errorText } from './components'
import { pocket } from './desktop'
import './WorkspaceFileDrop.css'

function carriesFiles(event: DragEvent) {
  return event.dataTransfer?.types.includes('Files')
}

export function WorkspaceFileDrop({ notify }: { notify: (text: string) => void }) {
  const [show, setShow] = useState(false)

  useEffect(() => {
    let idle: ReturnType<typeof setTimeout> | undefined
    const clear = () => {
      clearTimeout(idle)
      setShow(false)
    }
    const update = (event: DragEvent) => {
      if (!carriesFiles(event)) return
      setShow(true)
      clearTimeout(idle)
      idle = setTimeout(clear, 400)
    }
    window.addEventListener('dragenter', update)
    window.addEventListener('dragover', update)
    window.addEventListener('dragend', clear)
    window.addEventListener('drop', clear)
    return () => {
      clearTimeout(idle)
      window.removeEventListener('dragenter', update)
      window.removeEventListener('dragover', update)
      window.removeEventListener('dragend', clear)
      window.removeEventListener('drop', clear)
    }
  }, [])

  if (!show) return null
  return <div className="workspace-file-drop" role="status"
    onDragOver={(event) => {
      if (!carriesFiles(event.nativeEvent)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    }}
    onDrop={(event) => {
      const files = Array.from(event.dataTransfer.files)
      if (!files.length) return
      event.preventDefault()
      event.stopPropagation()
      setShow(false)
      void pocket.openDroppedArtifactFiles(files).catch((error) => notify(errorText(error)))
    }}>
    <FilePlus2 size={15} aria-hidden="true" />
    <span>拖到这里打开文件预览</span>
  </div>
}
