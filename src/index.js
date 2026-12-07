import { Boom } from '@hapi/boom'
import QRCode from 'qrcode'
import cron from 'node-cron'
import http from 'http'
import dotenv from 'dotenv'
import B, { makeWASocket } from './baileys.js'
import { db, pool } from './db.js'
import { getAIReply, getAdvisorInfo, createGroqChat } from './ai.js'
import { sendAdminAlert, setAdminSocket } from './alerts.js'
import { usePostgresAuthState } from './waAuth.js'
import { createInboundHandler } from './inbound.js'
import { conversationJid, lidPhonePair } from './waMessage.js'

dotenv.config()

const { DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, downloadHistory } = B

// Permite separar sesiones (p. ej. local vs. producción) usando la misma base de datos
const WA_SESSION_ID = process.env.WA_SESSION_ID || 'default'

let messageCount = 0
let restartCount = 0
const startTime = Date.now()
let latestQR = null
let connectionStatus = 'disconnected'  // 'disconnected' | 'qr' | 'connected' | 'logged_out'
let activeSock = null  // exposed for manual send + recontacto
const notifClients = new Set()  // SSE clients for live notifications

// ── Log capture para SSE ──────────────────────────────────────────────
const LOG_BUFFER_SIZE = 300
const logBuffer = []
const logClients = new Set()

function pushLog(level, ...args) {
  const msg = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')
  const entry = { t: Date.now(), level, msg }
  logBuffer.push(entry)
  if (logBuffer.length > LOG_BUFFER_SIZE) logBuffer.shift()
  const data = `data: ${JSON.stringify(entry)}\n\n`
  for (const client of logClients) {
    try { client.write(data) } catch { logClients.delete(client) }
  }
}

const _origLog   = console.log
const _origWarn  = console.warn
const _origError = console.error
console.log   = (...a) => { _origLog(...a);   pushLog('info',  ...a) }
console.warn  = (...a) => { _origWarn(...a);  pushLog('info',  ...a) }  // antes no se veían en el dashboard
console.error = (...a) => { _origError(...a); pushLog('error', ...a) }

// Una promesa rechazada sin catch no debe tumbar el worker (y con él la conexión de WhatsApp)
process.on('unhandledRejection', (err) => {
  const where = String(err?.stack || '').split('\n').slice(1, 4).map(s => s.trim()).join(' | ')
  const data = err?.data ? ` data=${JSON.stringify(err.data).slice(0, 200)}` : ''
  console.error('[unhandledRejection]', err?.message || err, where ? `@ ${where}` : '', data)
})

// ── Logger para Baileys (sin dependencia de pino) ─────────────────────
const WA_LOG_LEVEL = process.env.WA_LOG_LEVEL || 'error'  // silent | error | warn
const waLogger = (() => {
  const noop = () => {}
  const fmt = (obj, msg) => {
    if (typeof obj === 'string') return obj
    const detail = obj?.err?.message || obj?.error?.message || (typeof obj?.trace === 'string' ? obj.trace.split('\n')[0] : '')
    return [msg, detail].filter(Boolean).join(' — ')
  }
  const logger = {
    level: WA_LOG_LEVEL === 'warn' ? 'warn' : 'error',
    trace: noop,
    debug: noop,
    info: noop,
    warn: WA_LOG_LEVEL === 'warn' ? (obj, msg) => console.log('[Baileys warn]', fmt(obj, msg)) : noop,
    error: WA_LOG_LEVEL === 'silent' ? noop : (obj, msg) => console.error('[Baileys]', fmt(obj, msg)),
    fatal: (obj, msg) => console.error('[Baileys fatal]', fmt(obj, msg)),
  }
  logger.child = () => logger
  return logger
})()

// ── Mensajes enviados (para reintentos de WhatsApp) ───────────────────
// Si el celular del cliente no pudo descifrar un mensaje, WhatsApp pide reenviarlo y
// Baileys llama a getMessage(). Antes se devolvía un texto falso ("Mensaje desencriptado").
const sentMessages = new Map()
function rememberSent(m) {
  if (!m?.key?.id || !m.message) return
  sentMessages.set(m.key.id, m.message)
  if (sentMessages.size > 500) sentMessages.delete(sentMessages.keys().next().value)
}

// ── Eventos en vivo para el dashboard (SSE) ───────────────────────────
// Eventos con nombre ('chat', 'wa'): los dashboards viejos los ignoran (solo escuchan onmessage).
function pushEvent(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  for (const client of notifClients) {
    try { client.write(payload) } catch { notifClients.delete(client) }
  }
}

function setWaStatus(status) {
  if (connectionStatus === status) return
  connectionStatus = status
  pushEvent('wa', { status })
}

// ── Números reales detrás de los IDs internos (@lid) ──────────────────
// WhatsApp manda el número real en el historial de chats (al vincular) y en la agenda del
// celular. Se acumulan y se guardan por tandas; los contactos que estaban con el ID pasan a su número.
const pendingLids = new Map()
let lidFlushTimer = null
function learnLids(pairs) {
  for (const p of pairs || []) if (p) pendingLids.set(p.lid, p.phone)
  if (!pendingLids.size || lidFlushTimer) return
  lidFlushTimer = setTimeout(async () => {
    lidFlushTimer = null
    const batch = [...pendingLids].map(([lid, phone]) => ({ lid, phone }))
    pendingLids.clear()
    try {
      const r = await db.saveLidMappings(batch)
      console.log(`[LID] ${r.saved} números reales recibidos de WhatsApp; ${r.updated} contactos del dashboard actualizados`)
      if (r.updated) pushEvent('chat', { convId: null })  // refrescar la lista del dashboard
    } catch (err) {
      console.error('[LID] Error guardando números:', err.message)
    }
  }, 2000)
}

// Lee la lista oficial de equivalencias que trae cada bloque de historial (uno por vez)
let historyScan = Promise.resolve()
function scanHistoryForLids(notification) {
  if (!notification?.directPath) return
  historyScan = historyScan.then(async () => {
    const data = await downloadHistory(notification, {})
    learnLids([
      ...(data.phoneNumberToLidMappings || []).map(m => lidPhonePair(m.pnJid, m.lidJid)),
      ...(data.conversations || []).map(c => lidPhonePair(c.id, c.pnJid, c.lidJid)),
    ])
  }).catch(err => console.error('[LID] No se pudo leer el historial:', err.message))
}

// ── Procesamiento de mensajes entrantes ───────────────────────────────
const inbound = createInboundHandler({
  notify: (...args) => createAndPushNotif(...args),
  emitChat: (convId) => pushEvent('chat', { convId }),
  isOwnMessage: (id) => sentMessages.has(id),
  onReplied: () => { messageCount++ },
  getAIReply,
  logger: waLogger,
})

// ── WhatsApp ──────────────────────────────────────────────────────────
// La sesión se guarda en Postgres: sobrevive reinicios y deploys de Render.
let authStore = null
let reconnectTimer = null
let connecting = false
let shuttingDown = false
let consecutiveFailures = 0

async function getAuthStore() {
  if (!authStore) authStore = await usePostgresAuthState(pool, WA_SESSION_ID)
  return authStore
}

const backoffMs = () => Math.min(60000, 2000 * 2 ** Math.min(consecutiveFailures, 5))

function scheduleReconnect(ms, why = '') {
  if (shuttingDown) return
  if (reconnectTimer) clearTimeout(reconnectTimer)
  console.log(`[WA] Reconectando en ${Math.max(1, Math.round(ms / 1000))}s${why ? ` (${why})` : ''}...`)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connectToWhatsApp().catch(err => {
      console.error('[WA] Error iniciando la conexión:', err.message)
      consecutiveFailures++
      scheduleReconnect(backoffMs(), 'error al iniciar')
    })
  }, ms)
}

async function connectToWhatsApp() {
  if (connecting || shuttingDown) return
  connecting = true
  try {
    const auth = await getAuthStore()
    const { version, error } = await fetchLatestBaileysVersion().catch(e => ({ error: e }))
    if (error) console.log('[WA] No se pudo consultar la versión de WhatsApp Web; se usa la incluida en Baileys.')
    if (shuttingDown) return
    if (auth !== authStore) {
      // La sesión se reinició mientras se conectaba: reintentar con la sesión nueva
      scheduleReconnect(500, 'sesión reiniciada durante la conexión')
      return
    }

    // Cerrar el socket anterior (sus eventos se ignoran porque deja de ser el activo)
    const previous = activeSock
    activeSock = null
    if (previous) { try { previous.end(undefined) } catch {} }

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, waLogger) },
      logger: waLogger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      getMessage: async (key) => sentMessages.get(key.id),
      // Se procesa el historial normal y además se leen las equivalencias ID -> número
      shouldSyncHistoryMessage: (notification) => {
        scanHistoryForLids(notification)
        return true
      },
    })
    activeSock = sock

    // Registrar todo lo que envía el bot (respuestas, derivaciones, alertas)
    const rawSend = sock.sendMessage
    sock.sendMessage = async (...args) => {
      const sent = await rawSend(...args)
      rememberSent(sent)
      return sent
    }
    setAdminSocket(sock)

    sock.ev.on('creds.update', auth.saveCreds)
    sock.ev.on('connection.update', (update) => {
      onConnectionUpdate(sock, update).catch(err => console.error('[WA] Error en connection.update:', err.message))
    })
    sock.ev.on('messages.upsert', (event) => {
      if (sock !== activeSock) return
      inbound.handleUpsert(sock, event)
    })
    // Números reales: historial de chats y agenda de contactos del celular
    sock.ev.on('messaging-history.set', ({ chats = [], contacts = [] }) => {
      learnLids([
        ...chats.map(c => lidPhonePair(c.id, c.pnJid, c.lidJid)),
        ...contacts.map(c => lidPhonePair(c.id, c.jid, c.lid)),
      ])
    })
    sock.ev.on('contacts.upsert', (list) => learnLids((list || []).map(c => lidPhonePair(c.id, c.jid, c.lid))))
    sock.ev.on('contacts.update', (list) => learnLids((list || []).map(c => lidPhonePair(c.id, c.jid, c.lid))))
  } finally {
    connecting = false
  }
}

async function onConnectionUpdate(sock, update) {
  if (sock !== activeSock) return  // eventos de un socket viejo
  const { connection, lastDisconnect, qr } = update

  if (qr) {
    latestQR = qr
    connectionStatus = 'qr'
    pushEvent('wa', { status: 'qr' })  // el dashboard muestra el QR nuevo al instante
    console.log('Nuevo QR generado. Escanealo en el dashboard.')
  }

  if (connection === 'open') {
    latestQR = null
    consecutiveFailures = 0
    setWaStatus('connected')
    console.log('Conectado a WhatsApp correctamente')
    await sendAdminAlert(
      'Worker conectado y funcionando.\n' +
      `Hora: ${new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' })}`
    )
  }

  if (connection === 'close') {
    latestQR = null
    activeSock = null
    restartCount++
    const err = lastDisconnect?.error
    const code = err?.output?.statusCode ?? new Boom(err)?.output?.statusCode
    const reason = DisconnectReason[code] || 'desconocido'
    console.log(`Conexión cerrada. Código: ${code} (${reason}). ${err?.message || ''}`)
    const auth = await getAuthStore()

    if (code === DisconnectReason.loggedOut || code === DisconnectReason.multideviceMismatch) {
      // Desvinculado desde el celular (o sesión inválida): borrar y generar un QR nuevo
      setWaStatus('logged_out')
      console.log('Sesión cerrada. Necesita nuevo QR. Limpiando sesión y generando nuevo QR...')
      await createAndPushNotif('wa_status', 'WhatsApp desvinculado', 'La sesión de WhatsApp se cerró. Escaneá el nuevo QR desde Configuración.', {})
      await auth.clear().catch(e => console.error('[WA] Error borrando sesión:', e.message))
      authStore = null
      scheduleReconnect(2000, 'sesión cerrada')
      return
    }

    setWaStatus('disconnected')
    if (code === DisconnectReason.connectionReplaced) {
      console.error('[WA] Otra conexión abrió esta misma sesión (código 440). Si hay otro servidor o un "npm run dev" usando la misma base de datos, apagalo o configurale otro WA_SESSION_ID.')
      scheduleReconnect(60000, 'sesión abierta en otro lado')
    } else if (code === DisconnectReason.restartRequired) {
      scheduleReconnect(500, 'reinicio requerido después de vincular')
    } else if (!auth.isRegistered()) {
      scheduleReconnect(1000, 'el QR expiró, generando otro')
    } else if (code === DisconnectReason.forbidden) {
      scheduleReconnect(5 * 60000, 'WhatsApp rechazó la conexión (403)')
    } else {
      consecutiveFailures++
      scheduleReconnect(backoffMs())
    }
  }
}

// Desvincula el número y genera un QR nuevo (botón del dashboard)
async function resetWhatsAppSession() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
  const sock = activeSock
  activeSock = null
  latestQR = null
  if (sock) {
    if (connectionStatus === 'connected') {
      try { await sock.logout('Reinicio desde el dashboard') } catch (e) { console.error('[WA] Error en logout:', e.message) }
    }
    try { sock.end(undefined) } catch {}
  }
  const auth = await getAuthStore()
  await auth.clear()
  authStore = null
  setWaStatus('disconnected')
  scheduleReconnect(1000, 'sesión reiniciada desde el dashboard')
}

// Envía a una conversación guardada; si el chat es @lid y falla, reintenta al número real
async function sendToConversation(conv, content) {
  const primary = conversationJid(conv)
  const phone = String(conv.phone || '')
  const alt = primary.endsWith('@lid') && /^\d{8,15}$/.test(phone) && !primary.startsWith(`${phone}@`)
    ? `${phone}@s.whatsapp.net`
    : null
  try {
    await activeSock.sendMessage(primary, content)
    return primary
  } catch (err) {
    if (!alt) throw err
    console.error(`[WA Send Error to ${primary}]:`, err.message, '— reintentando al número')
    await activeSock.sendMessage(alt, content)
    return alt
  }
}

// ── Push notification to SSE clients ─────────────────────────────────
function pushNotification(notif) {
  const data = `data: ${JSON.stringify(notif)}\n\n`
  for (const client of notifClients) {
    try { client.write(data) } catch { notifClients.delete(client) }
  }
}

async function createAndPushNotif(type, title, body, data = {}) {
  try {
    const n = await db.createNotification(type, title, body, data)
    pushNotification(n)
  } catch (e) {
    console.error('[Notif]', e.message)
  }
}

// ── Recontacto cron (cada 5 min) ─────────────────────────────────────
cron.schedule('*/5 * * * *', async () => {
  if (!activeSock || connectionStatus !== 'connected') return
  try {
    const settings = await db.getAISettings().catch(() => null)
    // Desactivado por defecto. Solo actúa si el usuario activó explícitamente recontact_enabled
    if (!settings?.recontact_enabled) return

    const convs = await db.getConversationsForRecontact()
    for (const conv of convs) {
      const targetPhone = String(conv.phone || '').trim()
      // Filtros de protección: no recontactar grupos, broadcasts ni canales
      if (!targetPhone ||
          targetPhone.includes('broadcast') ||
          targetPhone.includes('@g.us') ||
          targetPhone.includes('newsletter') ||
          targetPhone === 'status') {
        await db.setRecontactSent(conv.conversation_id)
        continue
      }

      // Si hay whitelist activa, no recontactar números fuera de whitelist
      const ALLOWED = (settings?.allowed_phones?.length)
        ? settings.allowed_phones
        : (process.env.ALLOWED_PHONES || '').split(',').map(p => p.trim()).filter(Boolean)
      if (ALLOWED.length > 0 && !ALLOWED.includes(targetPhone)) {
        await db.setRecontactSent(conv.conversation_id)
        continue
      }

      // No recontactar conversaciones que un operador tomó
      const convInfo = await db.getConversationWithContact(conv.conversation_id).catch(() => null)
      if (convInfo?.bot_paused) {
        await db.setRecontactSent(conv.conversation_id)
        continue
      }

      const history = await db.getRecentMessages(conv.conversation_id, 10)
      const result  = await getAIReply({ text: '', hasImage: false, imageBuffer: null, hasAudio: false, audioBuffer: null, history, clientName: conv.name || conv.phone, agentTypeOverride: 'recontacto' })
      if (result.reply && !result.isError) {
        await sendToConversation(conv, { text: result.reply })
        await db.saveMessage(conv.conversation_id, 'ai', result.reply, 'recontacto')
        await db.setRecontactSent(conv.conversation_id)
        pushEvent('chat', { convId: conv.conversation_id })
        await createAndPushNotif('recontacto', 'Recontacto enviado', `Seguimiento automático a ${conv.name || conv.phone}`, { convId: conv.conversation_id, phone: conv.phone, name: conv.name })
        console.log(`[Recontacto] Enviado a ${conv.phone}`)
      }
    }
  } catch (e) {
    console.error('[Recontacto cron]', e.message)
  }
})

// ── HTTP Server ───────────────────────────────────────────────────────
const DASHBOARD_SECRET = process.env.DASHBOARD_SECRET || ''

function setCORS(res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Dashboard-Key, X-Session-Token')
}

async function checkAuth(req, res) {
  // EventSource (SSE) no puede mandar headers: para los streams se acepta ?token= / ?key=
  const query = new URL(req.url, 'http://localhost').searchParams
  const dashKey = req.headers['x-dashboard-key'] || query.get('key')
  // Legacy secret key
  if (DASHBOARD_SECRET && dashKey === DASHBOARD_SECRET) return { role: 'superadmin', username: 'system' }
  const token = req.headers['x-session-token'] || query.get('token')
  if (!DASHBOARD_SECRET && !token) return { role: 'superadmin', username: 'system' }
  // Session token
  if (token) {
    const user = await db.getUserByToken(token).catch(() => null)
    if (user) return user
  }
  res.writeHead(401, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: 'Unauthorized' }))
  return null
}

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(data))
}

function parseBody(req) {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', chunk => body += chunk)
    req.on('end', () => { try { resolve(JSON.parse(body)) } catch { resolve({}) } })
  })
}

const server = http.createServer(async (req, res) => {
  setCORS(res)

  // Preflight CORS
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  const url = req.url.split('?')[0]

  // ── Endpoints públicos ───────────────────────────────────────────────

  if (url === '/health') {
    return json(res, {
      status: 'ok',
      uptime_minutes: Math.floor((Date.now() - startTime) / 60000),
      messages_processed: messageCount,
      restarts: restartCount,
      wa_status: connectionStatus,
      timestamp: new Date().toISOString()
    })
  }

  if (url === '/qr') {
    if (!latestQR) {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<h2 style="font-family:sans-serif;padding:40px">No hay QR — WhatsApp ya está conectado o esperando reconexión.</h2>')
      return
    }
    const qrImage = await QRCode.toDataURL(latestQR)
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(`<!DOCTYPE html><html><body style="display:flex;flex-direction:column;align-items:center;font-family:sans-serif;padding:40px">
      <h2>Escaneá con WhatsApp</h2>
      <img src="${qrImage}" style="width:300px;height:300px"/>
      <p>Abrí WhatsApp → Dispositivos vinculados → Vincular dispositivo</p>
      <p><small>Recargá si expiró</small></p>
    </body></html>`)
    return
  }

  // ── EDY Dashboard Assistant (público, sin auth) ───────────────────────

  if (url === '/api/assistant' && req.method === 'POST') {
    try {
      const { message, history = [] } = await parseBody(req)
      if (!message?.trim()) return json(res, { reply: '¿En qué te ayudo?' })

      const settings = await db.getAISettings().catch(() => null)
      const advisor = getAdvisorInfo(settings)
      const escalationMsg = advisor.link
        ? `contactar a un asesor o soporte técnico: ${advisor.link}`
        : 'contactar a un asesor de EDIFICA.'

      const SYSTEM = `Sos EDY, el asistente virtual del dashboard de AIWorker para EDIFICA.
Ayudás a los usuarios del sistema (administradores y asesores) a:
- Navegar el dashboard: Panel de Control, Conversaciones (inbox WhatsApp), Mi Negocio (productos/servicios/turnos), Agentes IA, Notificaciones, Usuarios
- Resolver problemas comunes: WhatsApp desconectado (ir a Panel → escanear QR), notificaciones que no llegan (revisar conexión SSE), imágenes que no se envían (verificar que el producto tenga "puede enviar imagen" activado y la imagen cargada), login que falla (verificar que el servidor Render esté activo — puede tardar 30s en iniciar)
- Explicar módulos: Conversaciones tiene inbox en tiempo real + toma de control manual; Agentes IA muestra los 5 agentes nativos (generalista, servicios, productos, cotización, redirección, planilla de medidas) más personalizados; Gestión de Turnos tiene calendario semanal/mensual; Notificaciones tiene SSE en tiempo real con filtros
- Diagnóstico: si el usuario reporta que algo no funciona, pedile que te describa qué ve, qué intentó y el error si hay uno
- Escalado: si no podés resolver el problema en 2-3 intentos, recomendá ${escalationMsg}

Respondé en español rioplatense, mensajes cortos y claros. Sé amigable pero directo. Si el problema es técnico y complejo, decí honestamente qué podés y qué no podés resolver remotamente.`

      // EDY assistant using createGroqChat (Groq + Gemini fallback)
      const messages = [
        { role: 'system', content: SYSTEM },
        ...history.slice(-6).map(m => ({ role: m.role, content: m.content || m.text || '' })),
        { role: 'user', content: message }
      ]
      const r = await createGroqChat(messages, 250, 0.5)
      return json(res, { reply: r.choices[0].message.content })
    } catch (err) {
      console.error('[Assistant]', err.message)
      const settings = await db.getAISettings().catch(() => null)
      const advisor = getAdvisorInfo(settings)
      const fallbackHelp = advisor.link ? `\n\nPodés contactar al asesor aquí:\n${advisor.link}` : ''
      return json(res, { reply: `Tuve un problema técnico.${fallbackHelp}` })
    }
  }

  // ── Auth público ─────────────────────────────────────────────────────

  if (url === '/api/auth/login' && req.method === 'POST') {
    try {
      const { username, password } = await parseBody(req)
      if (!username || !password) return json(res, { error: 'Credenciales requeridas' }, 400)
      const user = await db.loginUser(username, password)
      if (!user) return json(res, { error: 'Usuario o contraseña incorrectos' }, 401)
      await db.logActivity(user.id, user.username, 'login', { ip: req.socket?.remoteAddress })
      return json(res, { ok: true, user: { id: user.id, username: user.username, name: user.name, role: user.role }, token: user.token })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // ── GET /api/users/me — validate session token (protected via token only) ─
  if (url === '/api/users/me' && req.method === 'GET') {
    const token = req.headers['x-session-token']
    if (!token) return json(res, { error: 'No token' }, 401)
    const user = await db.getUserByToken(token).catch(() => null)
    if (!user) return json(res, { error: 'Invalid token' }, 401)
    return json(res, { user })
  }

  // ── Endpoints protegidos (Dashboard API) ─────────────────────────────

  const authUser = await checkAuth(req, res)
  if (!authUser) return

  // GET /api/status
  if (url === '/api/status' && req.method === 'GET') {
    return json(res, {
      wa_status: connectionStatus,
      uptime_minutes: Math.floor((Date.now() - startTime) / 60000),
      messages_processed: messageCount,
      restarts: restartCount,
    })
  }

  // GET /api/qr — QR como base64 JSON para el dashboard
  if (url === '/api/qr' && req.method === 'GET') {
    if (!latestQR) {
      return json(res, { hasQR: false, status: connectionStatus })
    }
    const qrImage = await QRCode.toDataURL(latestQR)
    return json(res, { hasQR: true, qrImage, status: connectionStatus })
  }

  // POST /api/wa/reset — desvincula el número y genera un QR nuevo
  if (url === '/api/wa/reset' && req.method === 'POST') {
    if (!['superadmin', 'administracion'].includes(authUser.role)) return json(res, { error: 'Sin permiso' }, 403)
    try {
      await resetWhatsAppSession()
      await db.logActivity(authUser.id, authUser.username, 'reset_whatsapp', {}).catch(() => {})
      return json(res, { ok: true })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // GET /api/stats
  if (url === '/api/stats' && req.method === 'GET') {
    try {
      const stats = await db.getStats()
      return json(res, {
        ...stats,
        uptime_minutes: Math.floor((Date.now() - startTime) / 60000),
        messages_processed: messageCount,
        restarts: restartCount,
        wa_status: connectionStatus,
      })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // GET /api/stats/weekly
  if (url === '/api/stats/weekly' && req.method === 'GET') {
    try {
      const data = await db.getWeeklyActivity()
      return json(res, { data })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // GET /api/stats/hourly
  if (url === '/api/stats/hourly' && req.method === 'GET') {
    try {
      const data = await db.getHourlyActivity()
      return json(res, { data })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // GET /api/conversations
  if (url === '/api/conversations' && req.method === 'GET') {
    try {
      const conversations = await db.getConversations()
      return json(res, { conversations })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // GET /api/conversations/:id/messages
  const convMsgMatch = url.match(/^\/api\/conversations\/(\d+)\/messages$/)
  if (convMsgMatch && req.method === 'GET') {
    try {
      const messages = await db.getMessages(parseInt(convMsgMatch[1]))
      return json(res, { messages })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // GET /api/settings
  if (url === '/api/settings' && req.method === 'GET') {
    try {
      const settings = await db.getAISettings()
      return json(res, { settings })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // PUT /api/settings
  if (url === '/api/settings' && req.method === 'PUT') {
    try {
      const body = await parseBody(req)
      const settings = await db.updateAISettings(body)
      console.log('[Config] Configuración actualizada desde el dashboard')
      return json(res, { ok: true, settings })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // ── Products CRUD ────────────────────────────────────────────────

  // GET /api/products
  if (url === '/api/products' && req.method === 'GET') {
    try {
      const products = await db.getProducts()
      return json(res, { products })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // POST /api/products
  if (url === '/api/products' && req.method === 'POST') {
    try {
      const body = await parseBody(req)
      const product = await db.createProduct(body)
      // Save images if provided
      if (body.images?.length) {
        for (const img of body.images) {
          if (img.src) await db.addProductImage(product.id, img.src, img.name || null)
        }
      }
      console.log(`[Productos] Creado: ${product.name}`)
      return json(res, { ok: true, product })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // PUT /api/products/:id
  const prodMatch = url.match(/^\/api\/products\/(\d+)$/)
  if (prodMatch && req.method === 'PUT') {
    try {
      const body = await parseBody(req)
      const id = parseInt(prodMatch[1])
      const product = await db.updateProduct(id, body)
      // New images (have src but no id) → insert
      if (Array.isArray(body.images)) {
        for (const img of body.images) {
          if (img.src && !img.id) await db.addProductImage(id, img.src, img.name || null)
        }
      }
      console.log(`[Productos] Actualizado: ${product?.name}`)
      return json(res, { ok: true, product })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // DELETE /api/products/:id
  if (prodMatch && req.method === 'DELETE') {
    try {
      await db.deleteProduct(parseInt(prodMatch[1]))
      return json(res, { ok: true })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // ── Catalog images CRUD ──────────────────────────────────────────

  // GET /api/catalog
  if (url === '/api/catalog' && req.method === 'GET') {
    try {
      const images = await db.getCatalogImages()
      return json(res, { images })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // POST /api/catalog
  if (url === '/api/catalog' && req.method === 'POST') {
    try {
      const body = await parseBody(req)
      if (!body.name || !body.image_data) return json(res, { error: 'name e image_data requeridos' }, 400)
      const image = await db.addCatalogImage(body)
      console.log(`[Catálogo] Imagen agregada: ${body.name}`)
      return json(res, { ok: true, image })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // PUT /api/catalog/:id
  const catEditMatch = url.match(/^\/api\/catalog\/(\d+)$/)
  if (catEditMatch && req.method === 'PUT') {
    try {
      const body = await parseBody(req)
      const image = await db.updateCatalogImage(parseInt(catEditMatch[1]), body)
      return json(res, { ok: true, image })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // DELETE /api/catalog/:id
  const catDelMatch = url.match(/^\/api\/catalog\/(\d+)$/)
  if (catDelMatch && req.method === 'DELETE') {
    try {
      await db.deleteCatalogImage(parseInt(catDelMatch[1]))
      return json(res, { ok: true })
    } catch (err) {
      return json(res, { error: err.message }, 500)
    }
  }

  // ── Users CRUD ───────────────────────────────────────────────────

  // GET /api/users
  if (url === '/api/users' && req.method === 'GET') {
    try {
      const users = await db.getUsers()
      return json(res, { users })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // POST /api/users
  if (url === '/api/users' && req.method === 'POST') {
    try {
      const body = await parseBody(req)
      if (!body.username || !body.password) return json(res, { error: 'username y password requeridos' }, 400)
      const user = await db.createUser(body)
      await db.logActivity(authUser.id, authUser.username, 'crear_usuario', { username: body.username, role: body.role })
      return json(res, { ok: true, user })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // PUT /api/users/:id
  const userMatch = url.match(/^\/api\/users\/(\d+)$/)
  if (userMatch && req.method === 'PUT') {
    try {
      const body = await parseBody(req)
      const user = await db.updateUser(parseInt(userMatch[1]), body)
      await db.logActivity(authUser.id, authUser.username, 'editar_usuario', { id: userMatch[1] })
      return json(res, { ok: true, user })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // DELETE /api/users/:id
  if (userMatch && req.method === 'DELETE') {
    try {
      await db.deleteUser(parseInt(userMatch[1]))
      await db.logActivity(authUser.id, authUser.username, 'eliminar_usuario', { id: userMatch[1] })
      return json(res, { ok: true })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // ── Activity log ─────────────────────────────────────────────────

  // GET /api/activity
  if (url === '/api/activity' && req.method === 'GET') {
    try {
      const logs = await db.getActivityLog(200)
      return json(res, { logs })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // POST /api/activity
  if (url === '/api/activity' && req.method === 'POST') {
    try {
      const { action, details } = await parseBody(req)
      await db.logActivity(authUser.id, authUser.username, action, details)
      return json(res, { ok: true })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // ── Conversations send ───────────────────────────────────────────
  // POST /api/conversations/:id/send
  const convSendMatch = url.match(/^\/api\/conversations\/(\d+)\/send$/)
  if (convSendMatch && req.method === 'POST') {
    try {
      const { message } = await parseBody(req)
      const convId = parseInt(convSendMatch[1])
      if (!message?.trim()) return json(res, { error: 'Mensaje vacío' }, 400)
      if (!activeSock || connectionStatus !== 'connected') return json(res, { error: 'WhatsApp no conectado' }, 503)
      const conv = await db.getConversationWithContact(convId)
      if (!conv) return json(res, { error: 'Conversación no encontrada' }, 404)
      try {
        await sendToConversation(conv, { text: message.trim() })
      } catch (sendErr) {
        console.error(`[Envío manual] Error enviando a conversación ${convId}:`, sendErr.message)
        return json(res, { error: `WhatsApp no aceptó el mensaje: ${sendErr.message}` }, 502)
      }
      await db.saveMessage(convId, 'human', message.trim(), 'human', null, 'text')
      pushEvent('chat', { convId })
      await db.logActivity(authUser.id, authUser.username, 'mensaje_manual', { convId, phone: conv.phone, preview: message.substring(0, 50) })
      await createAndPushNotif('human_msg', 'Mensaje manual enviado', `${authUser.name || authUser.username} → ${conv.name || conv.phone}: "${message.substring(0, 50)}"`, { convId, phone: conv.phone })
      return json(res, { ok: true })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // ── Planillas de Medidas ──────────────────────────────────────────
  // GET /api/planillas
  if (url === '/api/planillas' && req.method === 'GET') {
    try {
      const planillas = await db.getPlanillasMedidas(50)
      return json(res, { planillas })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // GET /api/conversations/:id/planilla
  const convPlanillaMatch = url.match(/^\/api\/conversations\/(\d+)\/planilla$/)
  if (convPlanillaMatch && req.method === 'GET') {
    try {
      const planilla = await db.getPlanillaByConvId(parseInt(convPlanillaMatch[1]))
      return json(res, { planilla })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // POST /api/conversations/:id/pause
  const convPauseMatch = url.match(/^\/api\/conversations\/(\d+)\/pause$/)
  if (convPauseMatch && req.method === 'POST') {
    try {
      const { paused } = await parseBody(req)
      const convId = parseInt(convPauseMatch[1])
      await db.setBotPaused(convId, !!paused)
      await db.logActivity(authUser.id, authUser.username, paused ? 'pausar_bot' : 'reanudar_bot', { convId }).catch(() => {})
      pushEvent('chat', { convId })
      return json(res, { ok: true })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // DELETE /api/conversations/:id (Eliminar conversación)
  const convDeleteMatch = url.match(/^\/api\/conversations\/(\d+)$/)
  if (convDeleteMatch && req.method === 'DELETE') {
    try {
      const convId = parseInt(convDeleteMatch[1])
      await db.deleteConversation(convId)
      await db.logActivity(authUser.id, authUser.username, 'eliminar_conversacion', { convId })
      return json(res, { ok: true, deleted: convId })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // GET /api/planillas/:id/pdf (Descargar PDF oficial de planilla de medidas)
  const planillaPdfMatch = url.match(/^\/api\/planillas\/(\d+)\/pdf$/)
  if (planillaPdfMatch && req.method === 'GET') {
    try {
      const id = parseInt(planillaPdfMatch[1])
      const planilla = await db.getPlanillaById(id).catch(() => null)
      if (!planilla || !planilla.pdf_base64) return json(res, { error: 'PDF no disponible' }, 404)
      const pdfBuf = Buffer.from(planilla.pdf_base64, 'base64')
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="Planilla_Medidas_${String(planilla.obra || id).replace(/[^a-zA-Z0-9]/g, '_')}.pdf"`,
        'Content-Length': pdfBuf.length
      })
      res.end(pdfBuf)
      return
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // ── Notifications ────────────────────────────────────────────────
  // GET /api/notifications
  if (url === '/api/notifications' && req.method === 'GET') {
    try {
      const notifications = await db.getNotifications(100)
      const unread = await db.getUnreadCount()
      return json(res, { notifications, unread })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // PUT /api/notifications/read-all
  if (url === '/api/notifications/read-all' && req.method === 'PUT') {
    try {
      await db.markAllNotificationsRead()
      return json(res, { ok: true })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // PUT /api/notifications/:id/read
  const notifReadMatch = url.match(/^\/api\/notifications\/(\d+)\/read$/)
  if (notifReadMatch && req.method === 'PUT') {
    try {
      await db.markNotificationRead(parseInt(notifReadMatch[1]))
      return json(res, { ok: true })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // GET /api/notifications/stream — SSE para notificaciones en tiempo real
  if (url === '/api/notifications/stream' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    })
    notifClients.add(res)
    // Estado actual de WhatsApp al conectarse (el dashboard actualiza el badge/QR)
    res.write(`event: wa\ndata: ${JSON.stringify({ status: connectionStatus })}\n\n`)
    const keepAlive = setInterval(() => res.write(':ping\n\n'), 25000)
    req.on('close', () => { notifClients.delete(res); clearInterval(keepAlive) })
    return
  }

  // ── Appointments ─────────────────────────────────────────────────
  // GET /api/appointments?from=YYYY-MM-DD&to=YYYY-MM-DD
  if (url.startsWith('/api/appointments') && req.method === 'GET') {
    const apptMatch = url.match(/^\/api\/appointments\/(\d+)$/)
    if (apptMatch) {
      try {
        const a = await db.getAppointment(parseInt(apptMatch[1]))
        if (!a) return json(res, { error: 'No encontrado' }, 404)
        return json(res, { appointment: a })
      } catch (err) { return json(res, { error: err.message }, 500) }
    }
    try {
      const params = new URL(url, 'http://x').searchParams
      const appts = await db.getAppointments({ from: params.get('from'), to: params.get('to') })
      return json(res, { appointments: appts })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // POST /api/appointments
  if (url === '/api/appointments' && req.method === 'POST') {
    try {
      const data = await parseBody(req)
      if (!data.service || !data.appt_date || !data.time_start) return json(res, { error: 'Faltan campos: service, appt_date, time_start' }, 400)
      data.agent_name = data.agent_name || authUser.name || authUser.username
      const appt = await db.createAppointment(data)
      await db.logActivity(authUser.id, authUser.username, 'crear_turno', { apptId: appt.id, service: appt.service, date: appt.appt_date })
      // Notificar al asesor por WhatsApp
      if (activeSock && connectionStatus === 'connected') {
        const msg = `📅 *Nuevo turno agendado*\n\nServicio: ${appt.service}\nFecha: ${appt.appt_date}\nHorario: ${appt.time_start}\nDuración: ${appt.duration}min\nAgente: ${appt.agent_name || '-'}\nNotas: ${appt.notes || '-'}\n\n⏰ ${new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' })}`
        const settings = await db.getAISettings().catch(() => null)
        const advisorInfo = getAdvisorInfo(settings)
        const notifyPhone = settings?.admin_phone || process.env.ADMIN_PHONE || advisorInfo.phone
        if (notifyPhone) {
          try { await activeSock.sendMessage(`${String(notifyPhone).replace(/[^0-9]/g, '')}@s.whatsapp.net`, { text: msg }) } catch {}
        }
      }
      await createAndPushNotif('turno', 'Turno agendado', `${appt.service} — ${appt.appt_date} ${appt.time_start}`, { apptId: appt.id })
      return json(res, { ok: true, appointment: appt })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // PUT /api/appointments/:id
  const apptEditMatch = url.match(/^\/api\/appointments\/(\d+)$/)
  if (apptEditMatch && req.method === 'PUT') {
    try {
      const data = await parseBody(req)
      const appt = await db.updateAppointment(parseInt(apptEditMatch[1]), data)
      return json(res, { ok: true, appointment: appt })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // DELETE /api/appointments/:id
  if (apptEditMatch && req.method === 'DELETE') {
    try {
      await db.deleteAppointment(parseInt(apptEditMatch[1]))
      return json(res, { ok: true })
    } catch (err) { return json(res, { error: err.message }, 500) }
  }

  // GET /logs/stream — SSE en tiempo real
  if (url === '/logs/stream' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    })

    // Enviar historial reciente
    for (const entry of logBuffer) {
      res.write(`data: ${JSON.stringify(entry)}\n\n`)
    }

    // Agregar cliente a la lista de streaming
    logClients.add(res)

    // Keepalive cada 25s
    const keepAlive = setInterval(() => res.write(':ping\n\n'), 25000)

    req.on('close', () => {
      logClients.delete(res)
      clearInterval(keepAlive)
    })
    return
  }

  res.writeHead(404)
  res.end()
})

server.listen(process.env.PORT || 3000, () => {
  console.log(`AIWorker corriendo en puerto ${process.env.PORT || 3000}`)
})

// ── Reporte diario 9am Argentina ──────────────────────────────────────
cron.schedule('0 12 * * *', async () => {
  try {
    const stats = await db.getStats()
    const uptimeHrs = Math.floor((Date.now() - startTime) / 3600000)
    await sendAdminAlert(
      `*Reporte diario*\n` +
      `Mensajes hoy: ${stats.messages_24h}\n` +
      `Contactos totales: ${stats.total_contacts}\n` +
      `Mensajes totales: ${stats.total_messages}\n` +
      `Uptime: ${uptimeHrs}hs\n` +
      `Reinicios: ${restartCount}\n` +
      `Estado: ${connectionStatus}`
    )
  } catch (err) {
    console.error('Error enviando reporte diario:', err.message)
  }
}, { timezone: 'America/Argentina/Buenos_Aires' })

// ── Alerta RAM ────────────────────────────────────────────────────────
setInterval(async () => {
  const used = process.memoryUsage().heapUsed / 1024 / 1024
  const total = 512
  const pct = Math.round((used / total) * 100)
  if (pct > 70) {
    await sendAdminAlert(
      `*Alerta de RAM*\nUso: ${used.toFixed(0)}MB / ${total}MB (${pct}%)\nConsidera el plan pago.`
    )
  }
}, 1000 * 60 * 30)

// ── Arrancar ──────────────────────────────────────────────────────────
console.log(`Iniciando worker de WhatsApp (sesión "${WA_SESSION_ID}", guardada en la base de datos)...`)
connectToWhatsApp().catch(err => {
  console.error('[WA] Error iniciando la conexión:', err.message)
  scheduleReconnect(5000, 'error al iniciar')
})

// Keep-alive cada 10 min. Render free apaga el servicio tras 15 min sin tráfico ENTRANTE:
// un ping a localhost no cuenta, por eso se usa la URL pública (Render define RENDER_EXTERNAL_URL).
const SELF_URL = (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '')
cron.schedule('*/10 * * * *', async () => {
  try {
    const r = await fetch(`${SELF_URL}/health`, { signal: AbortSignal.timeout(20000) })
    console.log('[Ping] Keep-alive enviado. Status:', r.status)
  } catch (err) {
    console.error('[Ping Error]', err.message)
  }
})

// Cierre ordenado (deploys/reinicios de Render): se guarda la sesión y se cierra el
// socket SIN desvincular el número.
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[${signal}] Cerrando worker...`)
  if (reconnectTimer) clearTimeout(reconnectTimer)
  const sock = activeSock
  activeSock = null
  try { sock?.end(undefined) } catch {}
  try { await authStore?.flush() } catch {}
  server.close()
  setTimeout(() => process.exit(0), 1000).unref()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
