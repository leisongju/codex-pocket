const { contextBridge, ipcRenderer } = require('electron')
const fileAction = (name, source) => ipcRenderer.invoke('image-viewer:action', { name, source })

contextBridge.exposeInMainWorld('pocket', {
  prepareArtifact: (source) => ipcRenderer.invoke('image-viewer:prepare', source),
  prefetchArtifacts: (sources) => ipcRenderer.invoke('image-viewer:prefetch', sources),
  stageReportFrame: (markup) => ipcRenderer.invoke('image-viewer:stage-report', markup),
  releaseReportFrame: (url) => ipcRenderer.invoke('image-viewer:release-report', url),
  openArtifactExternally: (source) => fileAction('open', source),
  revealArtifact: (source) => fileAction('reveal', source),
  copyArtifactPath: (source) => fileAction('copyPath', source),
  saveArtifactAs: (source) => fileAction('saveAs', source),
  copyText: (value) => ipcRenderer.invoke('image-viewer:copy-text', value),
  openLink: (url) => ipcRenderer.invoke('image-viewer:external-link', url),
})

contextBridge.exposeInMainWorld('imageViewer', {
  getState: () => ipcRenderer.invoke('image-viewer:state'),
  navigate: (step) => step === -1 || step === 1
    ? ipcRenderer.invoke('image-viewer:navigate', step)
    : Promise.reject(new TypeError('请选择上一张或下一张图片。')),
  togglePin: () => ipcRenderer.invoke('image-viewer:pin'),
  close: () => ipcRenderer.invoke('image-viewer:close'),
  fileAction: (name) => fileAction(name),
  openRelated: (source, gallery, options) => ipcRenderer.invoke('image-viewer:related', { source, gallery, options }),
  onState: (listener) => {
    const receive = (_event, state) => listener(state)
    ipcRenderer.on('image-viewer:changed', receive)
    return () => ipcRenderer.removeListener('image-viewer:changed', receive)
  },
})
