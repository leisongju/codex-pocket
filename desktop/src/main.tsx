import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter/wght.css'
import '@fontsource-variable/geist-mono/wght.css'
import './styles.css'
import './Controls.css'

const { default: Window } = new URLSearchParams(location.search).has('workspace-assistant')
  ? await import('./WorkspaceAssistant')
  : await import('./App')
createRoot(document.getElementById('root')!).render(<Window />)
