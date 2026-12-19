const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('frankensteinDesktop', {
  isElectron: true,
  platform: process.platform,
  exportDiagnostics: () => ipcRenderer.invoke('diagnostics:export'),
  pickDirectory: () => ipcRenderer.invoke('dialog:pickDirectory'),
  isFullScreen: () => ipcRenderer.invoke('window:isFullScreen'),
  onFullScreenChange: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, isFullScreen) => {
      callback(Boolean(isFullScreen));
    };
    ipcRenderer.on('window:fullscreen-change', listener);
    return () => {
      ipcRenderer.removeListener('window:fullscreen-change', listener);
    };
  },
});
