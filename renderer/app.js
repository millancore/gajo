// app.js — Lógica de la interfaz

const $ = (s) => document.querySelector(s)

let state = null            // { myKey, siteFolder, friends, groups, myName, httpPort, peers }
let currentFile = null      // archivo abierto en el editor de código
let dirty = false
let viewingKey = null       // clave del sitio mostrado en Vista previa

// ---------- Sello: identidad visual determinística a partir de la clave ----------
function sealStyle (z32Key) {
  let h1 = 0; let h2 = 0
  for (let i = 0; i < z32Key.length; i++) {
    const c = z32Key.charCodeAt(i)
    if (i % 2) h1 = (h1 * 31 + c) % 360
    else h2 = (h2 * 37 + c) % 360
  }
  return `background: conic-gradient(from ${h2}deg, hsl(${h1} 70% 60%), hsl(${h2} 70% 45%), hsl(${h1} 70% 60%))`
}

// ---------- Inicio ----------
async function init () {
  state = await window.p2p.getState()
  viewingKey = state.myKey

  $('#my-key').textContent = state.myKey
  $('#my-seal').style = sealStyle(state.myKey)
  $('#my-name').value = state.myName || ''
  updateFolderUI()
  renderGroups()
  renderFriends()
  updatePeers(state.peers)
  await refreshFiles()
  loadPreview()

  window.p2p.onPeersChanged(updatePeers)

  // Amigos que llegan solos vía grupos (claves anunciadas por otros miembros)
  window.p2p.onFriendsChanged((friends) => {
    state.friends = friends
    renderFriends()
    renderGroups()
  })
}

function updateFolderUI () {
  const has = !!state.siteFolder
  $('#folder-label').textContent = has ? state.siteFolder : 'Sin carpeta elegida'
  $('#folder-label').title = state.siteFolder || ''
  $('#publish').disabled = !has
}

function updatePeers (n) {
  $('#peer-count').textContent = `${n} peer${n === 1 ? '' : 's'} conectado${n === 1 ? '' : 's'}`
  $('#peer-dot').classList.toggle('online', n > 0)
}

// ---------- Mi sitio ----------
$('#copy-key').addEventListener('click', async () => {
  await navigator.clipboard.writeText(state.myKey)
  $('#copy-key').textContent = '¡Copiada!'
  setTimeout(() => { $('#copy-key').textContent = 'Copiar clave' }, 1500)
})

$('#choose-folder').addEventListener('click', async () => {
  const folder = await window.p2p.chooseFolder()
  if (!folder) return
  state.siteFolder = folder
  updateFolderUI()
  await refreshFiles()
})

$('#publish').addEventListener('click', async () => {
  const btn = $('#publish')
  btn.disabled = true
  btn.textContent = 'Publicando…'
  try {
    const r = await window.p2p.publish()
    $('#publish-status').textContent =
      `Publicado: ${r.added} nuevos, ${r.changed} cambiados, ${r.removed} eliminados`
    if (viewingKey === state.myKey) loadPreview()
  } catch (err) {
    $('#publish-status').textContent = err.message
  }
  btn.disabled = false
  btn.textContent = 'Publicar'
})

// ---------- Grupos ----------
function renderGroups () {
  const ul = $('#group-list')
  ul.innerHTML = ''

  for (const g of state.groups) {
    const li = document.createElement('li')

    const name = document.createElement('span')
    name.className = 'group-name'
    name.textContent = g.name

    const count = document.createElement('span')
    count.className = 'muted small'
    const n = 1 + state.friends.filter(f => f.group === g.id).length
    count.textContent = `${n} miembro${n === 1 ? '' : 's'}`

    const copy = document.createElement('button')
    copy.className = 'ghost'
    copy.textContent = '⧉'
    copy.title = 'Copiar código de invitación'
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(g.code)
      copy.textContent = '✓'
      setTimeout(() => { copy.textContent = '⧉' }, 1500)
    })

    const leave = document.createElement('button')
    leave.className = 'friend-remove'
    leave.textContent = '✕'
    leave.title = 'Salir del grupo'
    leave.addEventListener('click', async () => {
      if (!confirm(`¿Salir del grupo "${g.name}"? Los amigos ya agregados se conservan.`)) return
      state.groups = await window.p2p.leaveGroup(g.id)
      renderGroups()
    })

    li.append(name, count, copy, leave)
    ul.appendChild(li)
  }
}

$('#my-name').addEventListener('change', async () => {
  state.myName = await window.p2p.setMyName($('#my-name').value)
})

$('#create-group-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  $('#group-error').textContent = ''
  try {
    state.groups = await window.p2p.createGroup($('#new-group-name').value)
    $('#new-group-name').value = ''
    renderGroups()
  } catch (err) {
    $('#group-error').textContent = err.message
  }
})

$('#join-group-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  $('#group-error').textContent = ''
  const code = $('#join-group-code').value.trim()
  if (!code) return
  try {
    const name = $('#new-group-name').value.trim() || 'Grupo ' + code.slice(0, 6)
    state.groups = await window.p2p.joinGroup(name, code)
    $('#join-group-code').value = ''
    $('#new-group-name').value = ''
    renderGroups()
  } catch (err) {
    $('#group-error').textContent = 'Código inválido o grupo duplicado'
  }
})

// ---------- Amigos ----------
function renderFriends () {
  const ul = $('#friend-list')
  ul.innerHTML = ''

  // "Mi sitio" también aparece como entrada navegable
  const mine = friendItem({ name: 'Mi sitio', key: state.myKey }, false)
  ul.appendChild(mine)

  for (const f of state.friends) ul.appendChild(friendItem(f, true))
}

function friendItem (f, removable) {
  const li = document.createElement('li')
  li.classList.toggle('viewing', f.key === viewingKey)

  const seal = document.createElement('span')
  seal.className = 'seal'
  seal.style = sealStyle(f.key)

  const name = document.createElement('span')
  name.className = 'friend-name'
  name.textContent = f.name
  name.title = f.key

  li.append(seal, name)

  if (removable) {
    const rm = document.createElement('button')
    rm.className = 'friend-remove'
    rm.textContent = '✕'
    rm.title = 'Quitar amigo'
    rm.addEventListener('click', async (e) => {
      e.stopPropagation()
      state.friends = await window.p2p.removeFriend(f.key)
      if (viewingKey === f.key) { viewingKey = state.myKey; loadPreview() }
      renderFriends()
    })
    li.appendChild(rm)
  }

  li.addEventListener('click', () => {
    viewingKey = f.key
    renderFriends()
    switchTab('preview')
    loadPreview()
  })
  return li
}

$('#add-friend-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  $('#friend-error').textContent = ''
  try {
    state.friends = await window.p2p.addFriend($('#friend-name').value, $('#friend-key').value)
    $('#friend-name').value = ''
    $('#friend-key').value = ''
    renderFriends()
  } catch (err) {
    $('#friend-error').textContent = 'Clave inválida o duplicada'
  }
})

// ---------- Pestañas ----------
document.querySelectorAll('.tab').forEach(t =>
  t.addEventListener('click', () => switchTab(t.dataset.tab)))

function switchTab (name) {
  document.querySelectorAll('.tab').forEach(t =>
    t.classList.toggle('active', t.dataset.tab === name))
  document.querySelectorAll('.tab-body').forEach(b =>
    b.classList.toggle('active', b.id === 'tab-' + name))
  if (name === 'preview') loadPreview()
}

// ---------- Editor de código ----------
async function refreshFiles () {
  const files = await window.p2p.listFiles()
  const list = $('#file-list')
  list.innerHTML = ''
  for (const f of files) {
    const div = document.createElement('div')
    div.className = 'file-item' + (f === currentFile ? ' open' : '')
    div.textContent = f
    div.addEventListener('click', () => openFile(f))
    list.appendChild(div)
  }
}

async function openFile (rel) {
  if (dirty && !confirm('Hay cambios sin guardar. ¿Descartar?')) return
  currentFile = rel
  $('#code-editor').value = await window.p2p.readFile(rel)
  $('#current-file').textContent = rel
  $('#save-file').disabled = false
  dirty = false
  refreshFiles()
}

$('#code-editor').addEventListener('input', () => { dirty = true })

// Tab inserta dos espacios en lugar de cambiar el foco
$('#code-editor').addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault()
    const t = e.target
    const s = t.selectionStart
    t.value = t.value.slice(0, s) + '  ' + t.value.slice(t.selectionEnd)
    t.selectionStart = t.selectionEnd = s + 2
    dirty = true
  }
})

async function saveCurrentFile () {
  if (!currentFile) return
  await window.p2p.writeFile(currentFile, $('#code-editor').value)
  dirty = false
  $('#current-file').textContent = currentFile + ' ✓'
  setTimeout(() => { if (!dirty) $('#current-file').textContent = currentFile }, 1500)
}

$('#save-file').addEventListener('click', saveCurrentFile)

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
    e.preventDefault()
    saveCurrentFile()
  }
})

$('#new-file').addEventListener('click', async () => {
  if (!state.siteFolder) return alert('Primero elige una carpeta')
  const rel = prompt('Nombre del archivo (ej: estilos.css, blog/post1.html):')
  if (!rel) return
  try {
    await window.p2p.createFile(rel.trim())
    await refreshFiles()
    openFile(rel.trim())
  } catch (err) {
    alert(err.message)
  }
})

// ---------- Vista previa ----------
function loadPreview () {
  if (!state) return
  const isMine = viewingKey === state.myKey
  const friend = state.friends.find(f => f.key === viewingKey)
  const name = isMine ? ((state.myName || '').trim() || 'me') : (friend && friend.name)
  // Sin nombre conocido, cae a la clave z32 (el gateway acepta ambas)
  const ref = name ? '@' + encodeURIComponent(name) : viewingKey
  const url = `http://127.0.0.1:${state.httpPort}/${ref}/`
  $('#preview-frame').src = url
  // La barra muestra solo la dirección amigable; la URL real queda en el tooltip
  $('#preview-url').textContent = decodeURIComponent(ref) + '/'
  $('#preview-url').title = url
  $('#viewing-label').textContent = isMine
    ? 'Viendo: mi sitio'
    : `Viendo: ${friend ? friend.name : viewingKey.slice(0, 12) + '…'}`
}

$('#reload-preview').addEventListener('click', loadPreview)

init()
