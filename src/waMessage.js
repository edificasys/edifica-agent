// Helpers puros para interpretar mensajes de WhatsApp (Baileys).
import B from './baileys.js'

const { normalizeMessageContent, getContentType, jidDecode } = B

// Tipos de mensaje que no son contenido del cliente (reacciones, borrados,
// ediciones, claves de cifrado, votos de encuestas, etc.): no se guardan ni se responden.
const IGNORED_TYPES = new Set([
  'protocolMessage',
  'reactionMessage',
  'encReactionMessage',
  'senderKeyDistributionMessage',
  'pollUpdateMessage',
  'pollCreationMessage',
  'pollCreationMessageV2',
  'pollCreationMessageV3',
  'keepInChatMessage',
  'pinInChatMessage',
  'callLogMesssage',
  'scheduledCallCreationMessage',
  'requestPhoneNumberMessage',
])

/** Parte "usuario" de un JID, sin dispositivo: 5493511234567:12@s.whatsapp.net -> 5493511234567 */
export function jidUser(jid) {
  if (!jid) return null
  return jidDecode(jid)?.user || String(jid).split('@')[0].split(':')[0] || null
}

export function isLidJid(jid) {
  return String(jid || '').endsWith('@lid')
}

export function isPhoneJid(jid) {
  return String(jid || '').endsWith('@s.whatsapp.net')
}

/** Solo chats 1 a 1 (número o LID). Excluye grupos, estados, canales y broadcasts. */
export function isDirectChat(jid) {
  return isPhoneJid(jid) || isLidJid(jid)
}

/** Timestamp del mensaje en ms (messageTimestamp puede ser number o Long). */
export function messageTimeMs(msg) {
  const t = msg?.messageTimestamp
  if (t == null) return null
  const n = typeof t === 'object' ? (typeof t.toNumber === 'function' ? t.toNumber() : Number(t.low)) : Number(t)
  return Number.isFinite(n) && n > 0 ? n * 1000 : null
}

/**
 * Extrae el contenido útil de un mensaje.
 * kind: text | image | audio | video | document | sticker | location | contact | ignore
 */
export function extractContent(message) {
  const m = normalizeMessageContent(message)
  if (!m) return { kind: 'ignore', text: '' }
  const type = getContentType(m)
  if (!type || IGNORED_TYPES.has(type)) return { kind: 'ignore', text: '' }

  const text = String(
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.templateButtonReplyMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    m.interactiveResponseMessage?.body?.text ||
    ''
  ).trim()

  switch (type) {
    case 'conversation':
    case 'extendedTextMessage':
      return text ? { kind: 'text', text } : { kind: 'ignore', text: '' }
    case 'imageMessage':
      return { kind: 'image', text, mimetype: m.imageMessage.mimetype || 'image/jpeg' }
    case 'audioMessage':
      return { kind: 'audio', text: '', mimetype: m.audioMessage.mimetype || 'audio/ogg' }
    case 'videoMessage':
    case 'ptvMessage':
      return { kind: 'video', text }
    case 'documentMessage':
      return { kind: 'document', text, fileName: m.documentMessage.fileName || m.documentMessage.title || '' }
    case 'stickerMessage':
      return { kind: 'sticker', text: '' }
    case 'locationMessage':
    case 'liveLocationMessage': {
      const loc = m.locationMessage || m.liveLocationMessage
      const label = [loc?.name, loc?.address].filter(Boolean).join(' - ')
      const coords = loc?.degreesLatitude != null ? `${loc.degreesLatitude},${loc.degreesLongitude}` : ''
      return { kind: 'location', text: label || coords, coords }
    }
    case 'contactMessage':
      return { kind: 'contact', text: m.contactMessage?.displayName || '' }
    case 'contactsArrayMessage':
      return { kind: 'contact', text: (m.contactsArrayMessage?.contacts || []).map(c => c.displayName).filter(Boolean).join(', ') }
    default:
      // Respuestas a botones/listas u otros tipos con texto: se tratan como texto
      return text ? { kind: 'text', text } : { kind: 'ignore', text: '' }
  }
}

/** Texto que se guarda en el historial / se muestra en el dashboard antes de procesar con IA. */
export function placeholderFor(content) {
  const t = content.text
  switch (content.kind) {
    case 'text': return t
    case 'image': return t ? `${t} 🖼️ [Imagen]` : '🖼️ [Imagen]'
    case 'audio': return '🎤 [Audio recibido]'
    case 'video': return t ? `🎬 [Video] ${t}` : '🎬 [Video]'
    case 'document': return `📄 [Documento${content.fileName ? `: ${content.fileName}` : ''}]${t ? ` ${t}` : ''}`
    case 'sticker': return '[Sticker]'
    case 'location': return `📍 [Ubicación${t ? `: ${t}` : ''}]`
    case 'contact': return `👤 [Contacto compartido${t ? `: ${t}` : ''}]`
    default: return t || '[Mensaje]'
  }
}

/** Texto que recibe la IA para tipos sin texto propio (video, documento, ubicación...). */
export function textForAI(content) {
  switch (content.kind) {
    case 'video': return content.text || 'El cliente envió un video.'
    case 'document': return content.text || `El cliente envió un documento${content.fileName ? ` (${content.fileName})` : ''}.`
    case 'location': return `El cliente compartió su ubicación${content.text ? `: ${content.text}` : ''}.`
    case 'contact': return `El cliente compartió un contacto${content.text ? `: ${content.text}` : ''}.`
    default: return content.text
  }
}

/**
 * Identifica al remitente de un mensaje entrante (no fromMe).
 * En cuentas nuevas WhatsApp usa @lid (ID interno) en vez del número; el número
 * real viene en senderPn (Baileys 6.7.x) o remoteJidAlt (Baileys 7).
 */
export function resolveSender(key) {
  const jid = key?.remoteJid || ''
  const isLid = isLidJid(jid)
  const pnJid = [key?.remoteJidAlt, key?.senderPn].find(isPhoneJid) || null
  const phone = isLid ? jidUser(pnJid) : jidUser(jid)
  const lidJid = isLid ? jid : [key?.remoteJidAlt, key?.senderLid].find(isLidJid) || null
  const lid = jidUser(lidJid)
  return {
    jid,                         // chat al que se responde
    isLid,
    phone,                       // número real si se conoce
    lid,                         // ID interno si se conoce
    phoneJid: phone ? `${phone}@s.whatsapp.net` : null,
    identifier: phone || lid,    // clave del contacto en la BD
  }
}

/**
 * Par { lid, phone } a partir de varios JIDs de la misma persona (historial de chats,
 * agenda del celular, mensajes). Devuelve null si no están los dos.
 */
export function lidPhonePair(...jids) {
  const lidJid = jids.find(isLidJid)
  const pnJid = jids.find(isPhoneJid)
  if (!lidJid || !pnJid) return null
  const lid = jidUser(lidJid)
  const phone = jidUser(pnJid)
  return lid && phone && lid !== phone ? { lid, phone } : null
}

/** JID para enviar a una conversación guardada en la BD. */
export function conversationJid(conv) {
  const stored = [conv?.contact_jid, conv?.jid].find(isDirectChat)
  if (stored) return stored
  const phone = String(conv?.phone || '')
  if (phone.includes('@')) return phone
  // Heurística vieja para contactos guardados con LID sin JID: los LID son largos y no empiezan con 549
  const looksLid = phone.length >= 14 && !phone.startsWith('549')
  return looksLid ? `${phone}@lid` : `${phone}@s.whatsapp.net`
}
