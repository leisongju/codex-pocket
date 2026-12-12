const { contextBridge, ipcRenderer, webUtils } = require('electron')
const fileAction = (name, source) => ipcRenderer.invoke('image-viewer:action', { name, source })

contextBridge.exposeInMainWorld('pocket', {
  artifactBookmark: (request) => ipcRenderer.invoke('image-viewer:bookmark', request),
  prepareArtifact: (source) => ipcRenderer.invoke('image-viewer:prepare', source),
  prepareInlineImage: (source) => ipcRenderer.invoke('image-viewer:inline-image', source),
  refreshMarkdown: (source, knownRevision) => ipcRenderer.invoke('image-viewer:refresh-markdown', { source, knownRevision }),
  artifactInfo: (source) => ipcRenderer.invoke('image-viewer:info', source),
  artifactPdfLocation: (url) => ipcRenderer.invoke('image-viewer:pdf-location', url),
  refreshArtifact: (source) => ipcRenderer.invoke('image-viewer:refresh-file', source),
  chooseArtifactComparison: () => ipcRenderer.invoke('image-viewer:choose-comparison'),
  prefetchArtifacts: (sources) => ipcRenderer.invoke('image-viewer:prefetch', sources),
  stageReportFrame: (options) => ipcRenderer.invoke('image-viewer:stage-report', options),
  releaseReportFrame: (url) => ipcRenderer.invoke('image-viewer:release-report', url),
  openArtifactExternally: (source) => fileAction('open', source),
  openArtifactWith: (source) => fileAction('openWith', source),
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
  toggleOnTop: () => ipcRenderer.invoke('image-viewer:on-top'),
  close: () => ipcRenderer.invoke('image-viewer:close'),
  fileAction: (name) => fileAction(name),
  libraryPage: (query) => ipcRenderer.invoke('image-viewer:library-page', query),
  libraryQuick: (entry) => ipcRenderer.invoke('image-viewer:library-quick', entry),
  saveBatch: (options) => ipcRenderer.invoke('image-viewer:library-save-batch', options),
  onBatchProgress: (listener) => {
    const receive = (_event, progress) => listener(progress)
    ipcRenderer.on('image-viewer:batch-progress', receive)
    return () => ipcRenderer.removeListener('image-viewer:batch-progress', receive)
  },
  libraryOpen: (entry) => ipcRenderer.invoke('image-viewer:library-open', entry),
  libraryThumbnail: (entry) => ipcRenderer.invoke('image-viewer:library-thumbnail', entry),
  exitFilter: () => ipcRenderer.invoke('image-viewer:library-exit-filter'),
  ocr: (dataUrl) => ipcRenderer.invoke('image-viewer:ocr', dataUrl),
  libraryClear: () => ipcRenderer.invoke('image-viewer:library-clear'),
  libraryChoose: () => ipcRenderer.invoke('image-viewer:library-choose'),
  libraryDrop: (files) => ipcRenderer.invoke('image-viewer:library-drop', [...files].map(file => webUtils.getPathForFile(file)).filter(Boolean)),
  galleryEntries: () => ipcRenderer.invoke('image-viewer:gallery-entries'),
  prepareImage: (index) => ipcRenderer.invoke('image-viewer:prepare-image', index),
  comparisonFiles: () => ipcRenderer.invoke('image-viewer:comparison-files'),
  getInfo: () => ipcRenderer.invoke('image-viewer:info'),
  pdfLocation: (url) => ipcRenderer.invoke('image-viewer:pdf-location', url),
  reloadImage: () => ipcRenderer.invoke('image-viewer:reload-image'),
  copyImage: (args) => ipcRenderer.invoke('image-viewer:copy-image', args),
  cite: (citation) => ipcRenderer.invoke('image-viewer:cite', citation),
  sendReference: (citation) => ipcRenderer.invoke('image-viewer:cite', citation),
  prepareDrag: () => ipcRenderer.invoke('image-viewer:prepare-drag'),
  startDrag: () => ipcRenderer.send('image-viewer:drag-out'),
  onCopyCommand: (listener) => {
    const receive = () => listener()
    ipcRenderer.on('image-viewer:copy-command', receive)
    return () => ipcRenderer.removeListener('image-viewer:copy-command', receive)
  },
  openRelated: (source, gallery, options) => ipcRenderer.invoke('image-viewer:related', { source, gallery, options }),
  onState: (listener) => {
    const receive = (_event, state) => listener(state)
    ipcRenderer.on('image-viewer:changed', receive)
    return () => ipcRenderer.removeListener('image-viewer:changed', receive)
  },
})
