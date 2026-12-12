const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('frankensteinDesktop', {
  isElectron: true,
  pickDirectory: () => ipcRenderer.invoke('dialog:pickDirectory'),
});
