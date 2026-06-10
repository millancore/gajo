# Páginas P2P

App de escritorio para que un grupo de amigos cree y comparta páginas estáticas
sin hosting ni dominio. Cada sitio es un **Hyperdrive** (Hypercore) identificado
por su clave pública; los amigos se replican entre sí vía **Hyperswarm**, así
que con que uno esté en línea, las páginas de todos cargan.

## Stack

- **Electron** — ventana de escritorio (sin Pear, sin sus problemas de Wayland)
- **Hyperdrive + Corestore** — el sitio como sistema de archivos P2P
- **Hyperswarm** — descubrimiento de peers y replicación (con hole-punching)
- **Localdrive + Mirror-drive** — espeja tu carpeta local al drive al publicar

## Instalación

```bash
npm install
npm start
```

### Manjaro / Wayland

```bash
npm run start:wayland
```

Si la ventana no aparece o se ve mal, alternativas:

```bash
# Opción A: variable de entorno
ELECTRON_OZONE_PLATFORM_HINT=auto npm start

# Opción B: forzar XWayland (siempre funciona)
ELECTRON_OZONE_PLATFORM_HINT=x11 npm start
```

## Cómo se usa

1. **Elegir carpeta** — selecciona (o crea) la carpeta de tu sitio. Si está
   vacía, la app genera un `index.html` de arranque.
2. **Editar** — pestaña *Código* (cualquier archivo del sitio).
3. **Publicar** — espeja la carpeta a tu Hyperdrive. Tu sitio queda disponible
   en la red bajo tu clave.
4. **Crear un grupo** — botón *Crear grupo*. Copia el código de invitación
   (⧉) y mándaselo a tus amigos por donde quieras (un solo código para todo
   el grupo).
5. **Unirse a un grupo** — pega el código en *Unirse con código*. Los
   miembros se descubren solos: sus sitios aparecen en tu lista de amigos
   automáticamente, sin intercambiar claves una por una.
6. **Agregar amigos a mano** (opcional) — también puedes pegar la clave
   individual de un amigo, como antes. En ambos casos su sitio se descarga y
   **se respalda automáticamente** en tu máquina: tú lo sirves cuando él está
   desconectado, y viceversa.
7. **Ver sitios** — clic en cualquier amigo de la lista abre su página en la
   pestaña *Vista previa* (servida por el gateway HTTP local de la app).

## Cómo funciona por dentro

```
tu carpeta ──(mirror al publicar)──▶ Hyperdrive (clave pública = dirección)
                                          │
                                     Hyperswarm
                                    (DHT pública,
                                     hole-punching)
                                          │
                              drives de tus amigos
                                          │
                          gateway HTTP local 127.0.0.1
                                          │
                                  iframe / navegador
```

- La clave del drive se codifica en **z32** (texto corto y legible).
- Cada app hace `drive.download('/')` de los drives de sus amigos: replicación
  completa en segundo plano.
- El gateway local sirve `http://127.0.0.1:PUERTO/@nombre/ruta` (el nombre
  del amigo, o `@me` / tu nombre para tu propio sitio), así puedes abrir
  cualquier sitio también en tu navegador normal. Las claves z32 directas
  (`/clave/ruta`) siguen funcionando.

### Grupos

Un grupo es un **secreto compartido de 32 bytes**: el código de invitación.

- En la DHT solo se anuncia `hash(secreto)` (el *topic*); el secreto nunca
  sale al aire.
- Al conectar dos peers, cada uno abre un canal Protomux
  (`p2p-pages/groups`) sobre la misma conexión cifrada de la replicación y
  anuncia, por cada grupo: una **prueba de conocimiento del secreto**
  (`hash(secreto ‖ clave Noise de la conexión)`, no reutilizable) y la lista
  de miembros que conoce (`{ nombre, clave }`).
- Si la prueba es válida, las claves nuevas se agregan como amigos y se
  re-anuncian al resto de conexiones: la lista de miembros **converge
  transitivamente** aunque no todos estén en línea a la vez.
- Quien conoce el topic pero no el secreto puede conectarse, pero no pasa la
  prueba y no aprende ninguna clave.

⚠️ El código es la única llave del grupo: trátalo como una contraseña. No hay
expulsión: para sacar a alguien hay que crear un grupo nuevo y re-compartir.

## Limitaciones del MVP (siguientes pasos)

- Los nombres `@nombre` son locales (cada quien nombra a sus amigos); en la
  red las direcciones reales siguen siendo claves z32.
- No se puede expulsar a un miembro de un grupo (el código no es revocable).
- Sin versionado visible (Hyperdrive sí guarda historial; falta UI).
