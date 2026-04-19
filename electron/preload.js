const { contextBridge, ipcRenderer } = require('electron');

const mpvListeners = new Map();

contextBridge.exposeInMainWorld('electronAPI', {
  openExternalPlayer: (url) => ipcRenderer.invoke('open-external-player', url),
  mpv: {
    start: (url, bounds) => ipcRenderer.invoke('mpv:start', { url, bounds }),
    stop: () => ipcRenderer.invoke('mpv:stop'),
    setBounds: (bounds) => ipcRenderer.invoke('mpv:bounds', bounds),
    command: (cmd) => ipcRenderer.invoke('mpv:command', cmd),
    setProperty: (name, value) => ipcRenderer.invoke('mpv:set-property', name, value),
    getState: () => ipcRenderer.invoke('mpv:get-state'),
    on: (channel, cb) => {
      if (!['mpv:property', 'mpv:event', 'mpv:exit'].includes(channel)) return () => {};
      const listener = (_e, payload) => cb(payload);
      ipcRenderer.on(channel, listener);
      mpvListeners.set(cb, { channel, listener });
      return () => {
        const entry = mpvListeners.get(cb);
        if (entry) {
          ipcRenderer.removeListener(entry.channel, entry.listener);
          mpvListeners.delete(cb);
        }
      };
    },
  },
});
