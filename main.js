// main.js — Proceso principal de Electron
// Responsabilidades: publicar tu carpeta como Hyperdrive, replicar los drives
// de tus amigos vía Hyperswarm, y servir cualquier drive por HTTP local.

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron')
const path = require('path')
const fs = require('fs')
const http = require('http')

const Corestore = require('corestore')
const Hyperdrive = require('hyperdrive')
const Hyperswarm = require('hyperswarm')
const Localdrive = require('localdrive')
const MirrorDrive = require('mirror-drive')
const Protomux = require('protomux')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const z32 = require('z32')
const b4a = require('b4a')

// Permite correr una segunda instancia aislada en la misma máquina (pruebas):
//   P2P_PAGES_DATA=/tmp/p2p-pages-b npm start
if (process.env.P2P_PAGES_DATA) {
  app.setPath('userData', path.resolve(process.env.P2P_PAGES_DATA))
}

// ---------- Estado global ----------
let win = null
let store = null
let swarm = null
let myDrive = null
let httpPort = 0

const friendDrives = new Map() // z32Key -> Hyperdrive
const groupChannels = new Set() // canales protomux abiertos (uno por conexión)
const configPath = () => path.join(app.getPath('userData'), 'config.json')

function loadConfig () {
  let cfg = {}
  try {
    cfg = JSON.parse(fs.readFileSync(configPath(), 'utf8'))
  } catch {}
  // friends: [{ name, key, group? }]  groups: [{ name, secret }]
  return { siteFolder: null, friends: [], groups: [], myName: null, ...cfg }
}

function saveConfig (cfg) {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true })
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2))
}

let config = null

// ---------- Tipos MIME mínimos ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.pdf': 'application/pdf'
}

// ---------- Núcleo P2P ----------
async function startP2P () {
  store = new Corestore(path.join(app.getPath('userData'), 'corestore'))
  swarm = new Hyperswarm()

  // Toda conexión replica el corestore completo (mi drive + drives de amigos)
  // y abre el canal de grupos para intercambiar claves de miembros.
  swarm.on('connection', (conn) => {
    setupGroupChannel(conn)
    store.replicate(conn)
    notifyPeers()
    conn.on('close', notifyPeers)
  })

  // Mi drive (namespace fijo para que la clave sea estable entre sesiones)
  myDrive = new Hyperdrive(store.namespace('my-site'))
  await myDrive.ready()
  joinTopic(myDrive)

  // Drives de amigos guardados
  for (const f of config.friends) {
    await attachFriendDrive(f.key).catch(() => {})
  }

  // Grupos guardados: anunciarse en el topic de cada uno
  for (const g of config.groups) {
    swarm.join(groupTopic(z32.decode(g.secret)), { server: true, client: true })
  }
}

function joinTopic (drive) {
  swarm.join(drive.discoveryKey, { server: true, client: true })
}

async function attachFriendDrive (z32Key) {
  if (friendDrives.has(z32Key)) return friendDrives.get(z32Key)
  const keyBuf = z32.decode(z32Key)
  const drive = new Hyperdrive(store, keyBuf)
  await drive.ready()
  friendDrives.set(z32Key, drive)
  joinTopic(drive)
  // Descarga en segundo plano: así respaldas el sitio de tu amigo
  drive.download('/').catch(() => {})
  return drive
}

// Resuelve "@nombre" (mi sitio o un amigo) o una clave z32 directa
function getDriveByRef (ref) {
  if (ref.startsWith('@')) {
    let name
    try { name = decodeURIComponent(ref.slice(1)) } catch { return null }
    if (name === 'me' || name === myName()) return myDrive
    const friend = config.friends.find(f => f.name === name)
    return friend ? (friendDrives.get(friend.key) || null) : null
  }
  if (myDrive && z32.encode(myDrive.key) === ref) return myDrive
  return friendDrives.get(ref) || null
}

function notifyPeers () {
  if (win && !win.isDestroyed()) {
    win.webContents.send('peers-changed', swarm ? swarm.connections.size : 0)
  }
}

function notifyFriends () {
  if (win && !win.isDestroyed()) {
    win.webContents.send('friends-changed', config.friends)
  }
}

// ---------- Grupos ----------
// Un grupo es un secreto compartido de 32 bytes (el "código de invitación").
// En la DHT solo se anuncia su hash (el topic); el secreto nunca sale al aire.
// Sobre cada conexión, los peers que demuestran conocer el secreto se
// intercambian las claves de los drives de los miembros.

const GROUP_NS = b4a.from('p2p-pages/group/v1')

function groupTopic (secretBuf) {
  return crypto.hash([GROUP_NS, secretBuf])
}

function groupId (secretBuf) {
  return b4a.toString(groupTopic(secretBuf), 'hex')
}

function myName () {
  return (config.myName || '').trim() || z32.encode(myDrive.key).slice(0, 8)
}

function setupGroupChannel (conn) {
  const mux = Protomux.from(conn)
  const channel = mux.createChannel({
    protocol: 'p2p-pages/groups',
    onclose () { groupChannels.delete(channel) }
  })
  if (!channel) return // ya existe un canal con este protocolo en la conexión

  const announce = channel.addMessage({
    encoding: c.json,
    onmessage (msgs) { handleAnnouncements(conn, msgs).catch(() => {}) }
  })
  channel.userData = { conn, announce }
  channel.open()
  groupChannels.add(channel)
  sendAnnouncements(channel)
}

// Por cada grupo: prueba de conocimiento del secreto (ligada a la clave Noise
// de esta conexión, así no es reutilizable) + miembros que conozco.
function buildAnnouncements (conn) {
  const out = []
  for (const g of config.groups) {
    const secret = z32.decode(g.secret)
    const id = groupId(secret)
    const members = [{ name: myName(), key: z32.encode(myDrive.key) }]
    for (const f of config.friends) {
      if (f.group === id) members.push({ name: f.name, key: f.key })
    }
    out.push({
      id,
      proof: b4a.toString(crypto.hash([secret, conn.publicKey]), 'hex'),
      members
    })
  }
  return out
}

function sendAnnouncements (channel) {
  const msgs = buildAnnouncements(channel.userData.conn)
  if (msgs.length) channel.userData.announce.send(msgs)
}

function broadcastAnnouncements () {
  for (const ch of groupChannels) sendAnnouncements(ch)
}

async function handleAnnouncements (conn, msgs) {
  if (!Array.isArray(msgs)) return
  let added = false

  for (const g of config.groups) {
    const secret = z32.decode(g.secret)
    const id = groupId(secret)
    const ann = msgs.find(m => m && m.id === id)
    if (!ann) continue

    // El peer debe demostrar que conoce el secreto del grupo
    const expected = b4a.toString(crypto.hash([secret, conn.remotePublicKey]), 'hex')
    if (ann.proof !== expected) continue

    for (const m of (Array.isArray(ann.members) ? ann.members : [])) {
      if (!m || typeof m.key !== 'string') continue
      let keyBuf
      try { keyBuf = z32.decode(m.key) } catch { continue }
      if (keyBuf.length !== 32) continue
      if (m.key === z32.encode(myDrive.key)) continue
      if (config.friends.some(f => f.key === m.key)) continue

      try { await attachFriendDrive(m.key) } catch { continue }
      const name = (typeof m.name === 'string' && m.name.trim())
        ? m.name.trim().slice(0, 40)
        : m.key.slice(0, 8)
      config.friends.push({ name, key: m.key, group: id })
      added = true
    }
  }

  if (added) {
    saveConfig(config)
    notifyFriends()
    // Propaga los miembros nuevos al resto de conexiones (convergencia transitiva)
    broadcastAnnouncements()
  }
}

function publicGroups () {
  return config.groups.map(g => {
    const secret = z32.decode(g.secret)
    const id = groupId(secret)
    return {
      id,
      name: g.name,
      code: g.secret,
      members: 1 + config.friends.filter(f => f.group === id).length
    }
  })
}

// ---------- Publicar: espejar carpeta local -> hyperdrive ----------
async function publishFolder (folder) {
  const local = new Localdrive(folder)
  const mirror = new MirrorDrive(local, myDrive)
  await mirror.done()
  return {
    added: mirror.count.add,
    changed: mirror.count.change,
    removed: mirror.count.remove
  }
}

// ---------- Gateway HTTP local ----------
function startGateway () {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost')
      const parts = url.pathname.split('/').filter(Boolean)
      const ref = parts.shift()
      if (!ref) { res.writeHead(404); return res.end('Falta el sitio: usa /@nombre/ruta') }

      const drive = getDriveByRef(ref)
      if (!drive) { res.writeHead(404); return res.end('Sitio desconocido: ' + ref + '. Agrégalo primero como amigo.') }

      let filePath = '/' + parts.join('/')
      if (filePath === '/' || filePath.endsWith('/')) filePath += 'index.html'

      let entry = await drive.entry(filePath)
      if (!entry && !path.extname(filePath)) {
        // Permite rutas tipo /about -> /about/index.html
        entry = await drive.entry(filePath + '/index.html')
        if (entry) filePath += '/index.html'
      }
      if (!entry) { res.writeHead(404); return res.end('Archivo no encontrado: ' + filePath) }

      const buf = await drive.get(filePath)
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Content-Length': buf.length,
        'Cache-Control': 'no-cache'
      })
      res.end(buf)
    } catch (err) {
      res.writeHead(500)
      res.end('Error: ' + err.message)
    }
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      httpPort = server.address().port
      resolve(httpPort)
    })
  })
}

// ---------- Utilidades del editor (archivos locales) ----------
function listFilesRecursive (dir, base = dir) {
  const out = []
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('.') || name === 'node_modules') continue
    const full = path.join(dir, name)
    const rel = path.relative(base, full)
    if (fs.statSync(full).isDirectory()) out.push(...listFilesRecursive(full, base))
    else out.push(rel.split(path.sep).join('/'))
  }
  return out.sort()
}

const TEMPLATE_INDEX = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Mi página P2P</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 640px; margin: 4rem auto; padding: 0 1rem; line-height: 1.6; }
    h1 { font-size: 2rem; }
  </style>
</head>
<body>
  <h1>Hola desde la red P2P 👋</h1>
  <p>Esta página vive en las computadoras de mis amigos, no en un servidor.</p>
</body>
</html>
`

// ---------- IPC ----------
function setupIPC () {
  ipcMain.handle('get-state', async () => ({
    myKey: z32.encode(myDrive.key),
    siteFolder: config.siteFolder,
    friends: config.friends,
    groups: publicGroups(),
    myName: config.myName,
    httpPort,
    peers: swarm.connections.size
  }))

  ipcMain.handle('choose-folder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })
    if (r.canceled || !r.filePaths[0]) return null
    config.siteFolder = r.filePaths[0]
    // Si la carpeta está vacía, crea un index.html de arranque
    const idx = path.join(config.siteFolder, 'index.html')
    if (!fs.existsSync(idx)) fs.writeFileSync(idx, TEMPLATE_INDEX)
    saveConfig(config)
    return config.siteFolder
  })

  ipcMain.handle('publish', async () => {
    if (!config.siteFolder) throw new Error('Primero elige una carpeta')
    return publishFolder(config.siteFolder)
  })

  ipcMain.handle('add-friend', async (_e, { name, key }) => {
    key = key.trim()
    z32.decode(key) // valida; lanza error si la clave es inválida
    if (key === z32.encode(myDrive.key)) throw new Error('Esa es tu propia clave')
    if (config.friends.some(f => f.key === key)) throw new Error('Ese amigo ya existe')
    await attachFriendDrive(key)
    config.friends.push({ name: name.trim() || key.slice(0, 8), key })
    saveConfig(config)
    return config.friends
  })

  ipcMain.handle('remove-friend', async (_e, key) => {
    config.friends = config.friends.filter(f => f.key !== key)
    saveConfig(config)
    return config.friends
  })

  ipcMain.handle('set-my-name', async (_e, name) => {
    config.myName = (name || '').trim() || null
    saveConfig(config)
    broadcastAnnouncements()
    return config.myName
  })

  ipcMain.handle('create-group', async (_e, name) => {
    const secretBuf = crypto.randomBytes(32)
    config.groups.push({ name: (name || '').trim() || 'Grupo', secret: z32.encode(secretBuf) })
    saveConfig(config)
    swarm.join(groupTopic(secretBuf), { server: true, client: true })
    broadcastAnnouncements()
    return publicGroups()
  })

  ipcMain.handle('join-group', async (_e, { name, code }) => {
    code = code.trim()
    const secretBuf = z32.decode(code) // valida; lanza error si es inválido
    if (secretBuf.length !== 32) throw new Error('Código inválido')
    if (config.groups.some(g => g.secret === code)) throw new Error('Ya estás en ese grupo')
    config.groups.push({ name: (name || '').trim() || 'Grupo', secret: code })
    saveConfig(config)
    swarm.join(groupTopic(secretBuf), { server: true, client: true })
    broadcastAnnouncements()
    return publicGroups()
  })

  ipcMain.handle('leave-group', async (_e, id) => {
    const group = config.groups.find(g => groupId(z32.decode(g.secret)) === id)
    if (group) {
      await swarm.leave(groupTopic(z32.decode(group.secret))).catch(() => {})
      config.groups = config.groups.filter(g => g !== group)
      saveConfig(config)
    }
    return publicGroups()
  })

  ipcMain.handle('list-files', async () => {
    if (!config.siteFolder) return []
    return listFilesRecursive(config.siteFolder)
  })

  ipcMain.handle('read-file', async (_e, rel) => {
    return fs.readFileSync(path.join(config.siteFolder, rel), 'utf8')
  })

  ipcMain.handle('write-file', async (_e, { rel, content }) => {
    const full = path.join(config.siteFolder, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
    return true
  })

  ipcMain.handle('create-file', async (_e, rel) => {
    const full = path.join(config.siteFolder, rel)
    if (fs.existsSync(full)) throw new Error('Ese archivo ya existe')
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, '')
    return true
  })

  ipcMain.handle('open-external', async (_e, url) => shell.openExternal(url))
}

// ---------- Ventana ----------
function createWindow () {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    backgroundColor: '#14151c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'))
}

app.whenReady().then(async () => {
  config = loadConfig()
  await startP2P()
  await startGateway()
  setupIPC()
  createWindow()
  setInterval(notifyPeers, 5000)
})

app.on('window-all-closed', async () => {
  if (swarm) await swarm.destroy().catch(() => {})
  app.quit()
})
