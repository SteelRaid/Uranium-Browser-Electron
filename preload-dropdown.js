const { contextBridge, ipcRenderer } = require('electron');
// Dropdown overlay bridge. `resize` carries layout meta (parent card
// offset inside the view, submenu side/size) so the main process can
// pin the parent menu in window coordinates when a submenu opens
// instead of letting it shift. `onBounds` receives the exact view
// position and window size ({ winW, winH, viewX, viewY }) from the main
// process after it positions the view, for submenu side flipping and
// clamping inside the window.
const api = {
  onModel: (cb) => ipcRenderer.on('dropdown:model', (_e, m) => cb(m)),
  onBounds: (cb) => ipcRenderer.on('dropdown:bounds', (_e, b) => cb(b)),
  choose: (act, value, keepOpen) => ipcRenderer.send('dropdown:choose', { act, value, keepOpen: !!keepOpen }),
  close: () => ipcRenderer.send('dropdown:close'),
  resize: (w, h, meta) => ipcRenderer.send('dropdown:resize', { w, h, ...(meta || {}) }),
};
contextBridge.exposeInMainWorld('gooseDropdown', api);
contextBridge.exposeInMainWorld('uraniumDropdown', api);
