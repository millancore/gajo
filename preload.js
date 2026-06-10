const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('p2p', {
  getState: () => ipcRenderer.invoke('get-state'),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  publish: () => ipcRenderer.invoke('publish'),
  addFriend: (name, key) => ipcRenderer.invoke('add-friend', { name, key }),
  removeFriend: (key) => ipcRenderer.invoke('remove-friend', key),
  setMyName: (name) => ipcRenderer.invoke('set-my-name', name),
  createGroup: (name) => ipcRenderer.invoke('create-group', name),
  joinGroup: (name, code) => ipcRenderer.invoke('join-group', { name, code }),
  leaveGroup: (id) => ipcRenderer.invoke('leave-group', id),
  listFiles: () => ipcRenderer.invoke('list-files'),
  readFile: (rel) => ipcRenderer.invoke('read-file', rel),
  writeFile: (rel, content) => ipcRenderer.invoke('write-file', { rel, content }),
  createFile: (rel) => ipcRenderer.invoke('create-file', rel),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  onPeersChanged: (cb) => ipcRenderer.on('peers-changed', (_e, n) => cb(n)),
  onFriendsChanged: (cb) => ipcRenderer.on('friends-changed', (_e, friends) => cb(friends))
})
