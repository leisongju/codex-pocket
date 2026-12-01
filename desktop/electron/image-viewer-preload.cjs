const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('imageViewer', {
  getState: () => ipcRenderer.invoke('image-viewer:state'),
  navigate: (step) => step === -1 || step === 1
    ? ipcRenderer.invoke('image-viewer:navigate', step)
    : Promise.reject(new TypeError('请选择上一张或下一张图片。')),
  togglePin: () => ipcRenderer.invoke('image-viewer:pin'),
  close: () => ipcRenderer.invoke('image-viewer:close'),
  onState: (listener) => {
    const receive = (_event, state) => listener(state)
    ipcRenderer.on('image-viewer:changed', receive)
    return () => ipcRenderer.removeListener('image-viewer:changed', receive)
  },
})
