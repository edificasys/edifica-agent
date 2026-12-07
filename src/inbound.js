// Procesamiento de mensajes entrantes de WhatsApp: los guarda en la BD (para que
// aparezcan en el módulo Conversaciones), respeta la pausa del bot, genera la
// respuesta con IA, la envía y dispara las derivaciones a asesores.
import { put } from '@vercel/blob'
import B from './baileys.js'
import { db } from './db.js'
import { getAIReply as defaultGetAIReply, getAdvisorInfo } from './ai.js'
import { parsePlanillaText, generatePlanillaPDF } from './pdfPlanilla.js'
import {
  extractContent, placeholderFor, textForAI, resolveSender,
  isDirectChat, jidUser, messageTimeMs,
} from './waMessage.js'

const { downloadMediaMessage } = B

// Mensajes más viejos que esto (p. ej. tras horas con el bot caído) se registran
// en el dashboard pero no se responden automáticamente.
const MAX_REPLY_AGE_MS = 6 * 60 * 60 * 1000

const digits = (s) => String(s || '').replace(/[^0-9]/g, '')
const nowAR = () => new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' })

export function createInboundHandler({
  notify = async () => {},
  emitChat = () => {},
  isOwnMessage = () => false,
  onReplied = () => {},
  getAIReply = defaultGetAIReply,
  logger,
} = {}) {
  const seen = new Map()     // mensajes ya procesados (WhatsApp a veces entrega dos veces)
  const queues = new Map()   // una cola por chat: los mensajes de un cliente se procesan en orden
  const knownLids = new Set() // IDs internos cuya equivalencia con el número ya se guardó

  function markSeen(key) {
    if (seen.has(key)) return false
    seen.set(key, Date.now())
    if (seen.size > 3000) {
      let i = 0
      for (const k of seen.keys()) { seen.delete(k); if (++i >= 1000) break }
    }
    return true
  }

  function enqueue(chatJid, task) {
    const prev = queues.get(chatJid) || Promise.resolve()
    const next = prev.then(task).catch(err => {
      console.error(`Error procesando mensaje de ${chatJid}:`, err?.message || err)
    })
    queues.set(chatJid, next)
    next.then(() => { if (queues.get(chatJid) === next) queues.delete(chatJid) })
    return next
  }

  /**
   * Handler de 'messages.upsert'.
   * 'notify' = mensaje en vivo. 'append' = mensajes que llegaron mientras el bot estaba
   * desconectado (o reenvíos de mensajes que no se pudieron descifrar): antes se descartaban.
   */
  function handleUpsert(sock, { messages, type }) {
    if (type !== 'notify' && type !== 'append') return []
    const tasks = []
    for (const msg of messages || []) {
      const jid = msg?.key?.remoteJid
      if (!jid || !msg.message) continue
      if (!isDirectChat(jid)) continue                 // grupos, estados, canales, broadcasts
      const id = msg.key.id

      if (msg.key.fromMe) {
        // Escrito desde el celular del negocio (no por el bot): se muestra en el chat del dashboard.
        // Los mensajes del propio bot llegan como 'append' y además están en el cache de enviados.
        if (type !== 'notify' || !id || isOwnMessage(id)) continue
        if (!markSeen(`${jid}:${id}`)) continue
        tasks.push(enqueue(jid, () => recordOutgoingFromPhone(msg)))
        continue
      }

      if (id && !markSeen(`${jid}:${id}`)) continue
      const ts = messageTimeMs(msg)
      const replyAllowed = !ts || Date.now() - ts < MAX_REPLY_AGE_MS
      if (type === 'append') {
        console.log(`[WA] Mensaje pendiente recibido al reconectar (${jid})${replyAllowed ? '' : ' — antiguo: solo se registra'}`)
      }
      tasks.push(enqueue(jid, () => processIncoming(sock, msg, { replyAllowed })))
    }
    return tasks
  }

  async function recordOutgoingFromPhone(msg) {
    const content = extractContent(msg.message)
    if (content.kind === 'ignore') return
    const jid = msg.key.remoteJid
    const conv = await db.findConversationByJid(jid, jidUser(jid))
    if (!conv) return  // solo chats que ya existen en el sistema
    await db.saveMessage(conv.id, 'human', placeholderFor(content), 'telefono', null, content.kind)
    emitChat(conv.id)
    console.log(`[WA] Mensaje enviado desde el celular registrado en la conversación ${conv.id}`)
  }

  async function storeMedia(buffer, mimetype, isAudio) {
    const cleanMime = String(mimetype || (isAudio ? 'audio/ogg' : 'image/jpeg')).split(';')[0]
    if (process.env.BLOB_READ_WRITE_TOKEN) {
      try {
        const ext = isAudio
          ? (cleanMime.includes('mp4') ? 'm4a' : cleanMime.includes('mpeg') ? 'mp3' : 'ogg')
          : (cleanMime.includes('png') ? 'png' : cleanMime.includes('webp') ? 'webp' : 'jpg')
        const blob = await put(`whatsapp/${Date.now()}.${ext}`, buffer, {
          access: 'public',
          token: process.env.BLOB_READ_WRITE_TOKEN,
        })
        console.log(`[Blob] ${isAudio ? 'Audio' : 'Imagen'} subido a Vercel:`, blob.url)
        return blob.url
      } catch (err) {
        console.error(`[Blob] Error subiendo ${isAudio ? 'audio' : 'imagen'}:`, err.message)
      }
    }
    // Fallback: data URL para que el dashboard igual lo muestre/reproduzca
    return `data:${cleanMime};base64,${buffer.toString('base64')}`
  }

  // Envía texto al chat; si el chat es @lid y falla, reintenta al número real.
  async function sendText(sock, who, text) {
    const targets = [who.jid]
    if (who.isLid && who.phoneJid) targets.push(who.phoneJid)
    for (const jid of targets) {
      try {
        await sock.sendMessage(jid, { text })
        if (jid !== who.jid) console.log(`[WA Send] Reintento exitoso a ${jid}`)
        return jid
      } catch (err) {
        console.error(`[WA Send Error to ${jid}]:`, err.message)
      }
    }
    return null
  }

  async function processIncoming(sock, msg, { replyAllowed }) {
    const content = extractContent(msg.message)
    if (content.kind === 'ignore') return   // reacciones, borrados, ediciones, etc.

    const who = resolveSender(msg.key)
    if (!who.phone && who.lid) {
      // WhatsApp mandó solo el ID interno: buscar el número real aprendido del historial/agenda
      const pn = await db.getPhoneForLid(who.lid).catch(() => null)
      if (pn) {
        who.phone = pn
        who.phoneJid = `${pn}@s.whatsapp.net`
        who.identifier = pn
      }
    } else if (who.phone && who.lid && !knownLids.has(who.lid)) {
      knownLids.add(who.lid)
      db.saveLidMappings([{ lid: who.lid, phone: who.phone }]).catch(e => console.error('[LID]', e.message))
    }
    if (!who.identifier) {
      console.log(`[SKIP] No se pudo identificar el remitente de ${who.jid}`)
      return
    }
    const identifier = who.identifier
    const clientName = msg.pushName || identifier
    const waNumber = who.phone || identifier
    const ids = [who.phone, who.lid].filter(Boolean)
    console.log(`[MSG] jid=${who.jid} id=${identifier}${who.isLid ? ` lid=${who.lid}` : ''} tipo=${content.kind} name=${msg.pushName || ''}`)

    // Config desde la BD (teléfonos se gestionan desde el dashboard en Mi Negocio -> Asesores)
    const settings = await db.getAISettings().catch(() => null)
    const advisorInfo = getAdvisorInfo(settings)
    const ADMIN = digits(settings?.admin_phone || process.env.ADMIN_PHONE || advisorInfo.phone)
    const REDIRECT = settings?.redirect_phone || process.env.REDIRECT_PHONE || advisorInfo.phone || ''

    if (ADMIN && ids.includes(ADMIN)) return

    // Blacklist global (nadie puede chatear)
    if (settings?.blacklist_all) {
      console.log(`[BLOQUEADO] Blacklist global activa — ignorando ${identifier}`)
      return
    }
    // Whitelist (solo ciertos números permitidos)
    const ALLOWED = ((settings?.allowed_phones?.length)
      ? settings.allowed_phones
      : (process.env.ALLOWED_PHONES || '').split(',')).map(digits).filter(Boolean)
    if (ALLOWED.length > 0 && !ids.some(i => ALLOWED.includes(i))) {
      console.log(`[BLOQUEADO] "${identifier}" no está en whitelist [${ALLOWED.join(', ')}]`)
      return
    }
    // Blacklist específica
    const BLACKLIST = (settings?.blacklist_phones || []).map(digits).filter(Boolean)
    if (ids.some(i => BLACKLIST.includes(i))) {
      console.log(`[BLOQUEADO] "${identifier}" está en blacklist`)
      return
    }
    console.log(`[PERMITIDO] ${identifier} (${msg.pushName || ''})`)

    const hasImage = content.kind === 'image'
    const hasAudio = content.kind === 'audio'
    let mediaBuffer = null
    if (hasImage || hasAudio) {
      try {
        mediaBuffer = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage })
      } catch (e) {
        console.error(`[${hasImage ? 'IMG' : 'AUDIO'}] Error descarga:`, e.message)
      }
    }

    const contact = await db.upsertContact(identifier, msg.pushName || '', who.jid, who.phone && who.lid ? who.lid : null)
    const convId = contact.conversation_id

    // Historial ANTES de guardar este mensaje (getAIReply lo agrega como último turno)
    const history = await db.getRecentMessages(convId, 10)
    const isFirstMessage = history.length === 0

    // 1) Guardar el mensaje del cliente de inmediato para que aparezca en el dashboard
    const mediaUrl = mediaBuffer ? await storeMedia(mediaBuffer, content.mimetype, hasAudio) : null
    const placeholder = placeholderFor(content)
    const clientMsgId = await db.saveMessage(convId, 'client', placeholder, 'cliente', mediaUrl, content.kind)
    emitChat(convId)

    // Reset recontacto porque el cliente volvió a escribir
    await db.resetRecontact(convId).catch(() => {})

    // 2) Bot en pausa: el operador responde desde el dashboard
    const convInfo = await db.getConversationWithContact(convId)
    if (convInfo?.bot_paused) {
      await notify('conv_active', 'Mensaje (bot en pausa)', `${clientName}: "${placeholder.substring(0, 60)}"`, { convId, phone: identifier, name: msg.pushName || '' })
      return
    }
    if (!replyAllowed || content.kind === 'sticker') {
      await notify('conv_active', 'Conversación activa', `${clientName}: "${placeholder.substring(0, 60)}"`, { convId, phone: identifier, name: msg.pushName || '' })
      return
    }

    // 3) Respuesta de la IA
    let aiText = textForAI(content)
    if (!aiText && hasImage && !mediaBuffer) aiText = 'El cliente envió una imagen.'
    if (hasAudio && !mediaBuffer) aiText = 'El cliente envió un audio que no se pudo escuchar. Pedile amablemente que lo escriba.'

    const imagesSent = await db.getImagesSent(convId).catch(() => ({}))
    const result = await getAIReply({
      text: aiText,
      hasImage: hasImage && !!mediaBuffer,
      imageBuffer: hasImage ? mediaBuffer : null,
      imageMime: content.mimetype,
      hasAudio: hasAudio && !!mediaBuffer,
      audioBuffer: hasAudio ? mediaBuffer : null,
      audioMime: content.mimetype,
      history,
      clientName,
      imagesSent,
      isFirstMessage,
    })
    const { reply, agentType, isHandoff, isPlanillaHandoff, summary, imageInfo, imageDescription, transcribedText } = result

    // Completar el mensaje del cliente con la transcripción / descripción de la imagen
    let savedClient = placeholder
    if (hasAudio && transcribedText) {
      savedClient = `🎤 [Audio transcripto]: "${transcribedText}"`
    } else if (hasImage && imageDescription) {
      savedClient = content.text
        ? `${content.text} 🖼️ [Imagen: ${imageDescription.substring(0, 100)}]`
        : `🖼️ [Imagen: ${imageDescription.substring(0, 120)}]`
    }
    if (savedClient !== placeholder) await db.updateMessageContent(clientMsgId, savedClient).catch(() => {})

    if (!reply || !String(reply).trim()) {
      console.error(`[AI] Respuesta vacía para ${identifier}; no se envía nada.`)
      return
    }

    // Si el operador tomó el control mientras se generaba la respuesta, no se envía
    const latest = await db.getConversationWithContact(convId)
    if (latest?.bot_paused) {
      console.log(`[WA] Conversación ${convId} pausada durante la generación; respuesta descartada.`)
      return
    }

    // 4) Enviar al cliente y guardar
    const targetJid = await sendText(sock, who, reply)
    await db.saveMessage(convId, 'ai', targetJid ? reply : `⚠️ [No se pudo enviar por WhatsApp] ${reply}`, agentType, null, 'text')
    emitChat(convId)
    if (!targetJid) {
      await notify('send_error', 'No se pudo enviar la respuesta', `${clientName}: el bot generó la respuesta pero WhatsApp no la aceptó. Revisá la conexión.`, { convId, phone: identifier, name: msg.pushName || '' })
      return
    }

    // Enviar imagen de producto (solo si no fue enviada ya en esta conversación)
    if (imageInfo) {
      const productKey = String(imageInfo.productId || imageInfo.productName || 'unknown')
      const alreadySent = !!imagesSent[productKey]

      if (!alreadySent && imageInfo.imageData) {
        try {
          const base64 = imageInfo.imageData.replace(/^data:image\/\w+;base64,/, '')
          const imgBuffer = Buffer.from(base64, 'base64')
          await sock.sendMessage(targetJid, { image: imgBuffer, caption: imageInfo.productName || '' })
          await db.markImageSent(convId, imageInfo.productId, imageInfo.productName)
          await notify('image_sent', 'Imagen enviada', `Se envió imagen de "${imageInfo.productName}" a ${clientName}`, { convId, phone: identifier, productName: imageInfo.productName })
        } catch (imgErr) {
          console.error('[IMG] Error enviando imagen:', imgErr.message)
        }
      }
      // Si el producto existe pero no tiene imagen cargada
      if (!imageInfo.imageData) {
        const prodDesc = imageInfo.productDescription ? `\n\n${imageInfo.productDescription}` : ''
        const advisorLinkMsg = advisorInfo.link
          ? `\n\nPronto las podrás ver aquí. Si querés más detalles, podés contactar a nuestro asesor 👇\n${advisorInfo.link}`
          : `\n\nPronto las podrás ver aquí. Dejanos tu consulta y te responderemos a la brevedad.`
        await sock.sendMessage(targetJid, { text: `Por el momento estamos cargando las imágenes de ${imageInfo.productName}.${prodDesc}${advisorLinkMsg}` }).catch(e => console.error('[IMG] Error enviando aviso:', e.message))
        await notify('missing_image', `Imagen faltante: ${imageInfo.productName}`, `${clientName} pidió ver "${imageInfo.productName}" pero no tiene imágenes cargadas`, { convId, phone: identifier, productId: imageInfo.productId, productName: imageInfo.productName })
      }
    } else if (agentType === 'productos' && /foto|imagen|ver|mostrá|catálogo/i.test(content.text || '')) {
      await notify('missing_image', 'Cliente pide imágenes', `${clientName} pidió ver imágenes/catálogo pero no se encontró producto específico`, { convId, phone: identifier })
    }

    // Notificación: primer contacto o conversación activa
    if (isFirstMessage) {
      await notify('new_contact', 'Nuevo cliente', `${clientName} se contactó por primera vez`, { convId, phone: identifier, name: msg.pushName || '' })
    } else {
      await notify('conv_active', 'Conversación activa', `${clientName}: "${(content.text || savedClient).substring(0, 60)}"`, { convId, phone: identifier, name: msg.pushName || '' })
    }

    // Derivación especial: Planilla de Medidas confirmada (genera PDF y rota asesor)
    if (isPlanillaHandoff && summary) {
      // 1. Asignar asesor rotado (Round-Robin estricto para no mandar a todos ni repetir)
      const chosenAdvisor = await db.getNextRotatedAdvisor(settings, 'medidas')
      const advisorPhone = chosenAdvisor.phone || REDIRECT

      // 2. Generar el PDF oficial con el diseño exacto de EDIFICA EQUIPAMIENTOS
      let pdfBuffer = null
      let parsedData = null
      try {
        parsedData = parsePlanillaText(summary, clientName)
        pdfBuffer = await generatePlanillaPDF(parsedData)
        console.log(`[PLANILLA] PDF generado exitosamente (${pdfBuffer.length} bytes) para ${parsedData.obra || clientName}`)
      } catch (pdfErr) {
        console.error('[PLANILLA] Error generando PDF:', pdfErr.message)
      }

      const pdfName = `Planilla_Medidas_${(parsedData?.obra || clientName).replace(/[^a-zA-Z0-9]/g, '_')}.pdf`
      const planillaAdvisorMsg =
        `📐 *NUEVA PLANILLA DE MEDIDAS DE OBRA*\n\n` +
        `👤 *Cliente:* ${clientName}\n` +
        `📱 *WhatsApp:* wa.me/+${waNumber}\n` +
        `📍 *Dirección:* ${parsedData?.direccion || 'A confirmar'}\n` +
        `👷 *Asesor asignado:* ${chosenAdvisor.name}\n\n` +
        `${summary}\n\n` +
        `📎 *Adjunto el documento PDF oficial con el relevamiento técnico.*\n\n` +
        `⏰ ${nowAR()}`

      // 3. Enviar PDF y datos exclusivamente AL ASESOR ASIGNADO (SOLO A UNO)
      try {
        if (advisorPhone) {
          const cleanAdvisorPhone = digits(advisorPhone)
          await sock.sendMessage(`${cleanAdvisorPhone}@s.whatsapp.net`, { text: planillaAdvisorMsg })
          if (pdfBuffer) {
            await sock.sendMessage(`${cleanAdvisorPhone}@s.whatsapp.net`, {
              document: pdfBuffer,
              mimetype: 'application/pdf',
              fileName: pdfName,
              caption: `📄 Planilla oficial de relevamiento - Obra ${parsedData?.obra || clientName}`
            })
          }
          console.log(`[PLANILLA] Planilla y PDF enviados exclusivamente al asesor rotado ${cleanAdvisorPhone} (${chosenAdvisor.name})`)
        }
      } catch (e) {
        console.error('[PLANILLA] Error enviando planilla al asesor:', e.message)
      }

      // 4. Enviar PDF también AL CLIENTE para su constancia
      try {
        if (pdfBuffer) {
          await sock.sendMessage(targetJid, {
            document: pdfBuffer,
            mimetype: 'application/pdf',
            fileName: pdfName,
            caption: `📄 ¡Acá tenés la Planilla de Medidas oficial en PDF de tu obra! Ya se la envié a nuestro asesor técnico para preparar la cotización y coordinar producción. 🙌`
          })
          console.log(`[PLANILLA] PDF enviado al cliente ${identifier}`)
        }
      } catch (e) {
        console.error('[PLANILLA] Error enviando PDF al cliente:', e.message)
      }

      // 5. Guardar en Base de Datos con su PDF en Base64
      await db.savePlanillaMedidas({
        conv_id: convId,
        contact_id: contact.id,
        obra: parsedData?.obra || clientName,
        direccion: parsedData?.direccion || null,
        relevo: parsedData?.relevo || clientName,
        vanos: parsedData?.vanos || [],
        observaciones: parsedData?.observaciones || null,
        formatted_text: summary,
        pdf_base64: pdfBuffer ? pdfBuffer.toString('base64') : null,
        status: 'confirmada'
      }).catch(err => console.error('[DB Planilla Error]:', err.message))

      await notify('planilla_medidas', 'Planilla de Medidas confirmada', `${clientName} completó la planilla de relevamiento (Asesor: ${chosenAdvisor.name})`, {
        convId,
        phone: identifier,
        name: clientName,
        summary,
        advisor: chosenAdvisor.name,
        waLink: `https://wa.me/${waNumber}`
      })
    } else if (isHandoff && summary) {
      // Derivación general a asesor (asignación equitativa Round-Robin a un solo asesor)
      const chosenAdvisor = await db.getNextRotatedAdvisor(settings)
      const advisorPhone = chosenAdvisor.phone || REDIRECT
      const imgLine = imageDescription ? `\n🖼️ *Imagen enviada por el cliente:* ${imageDescription}\n` : ''
      const adminMsg =
        `🔔 *Cliente derivado a asesor*\n\n` +
        `👤 *Cliente:* ${clientName}\n` +
        `📱 *Número:* wa.me/+${waNumber}\n` +
        `👷 *Asesor asignado:* ${chosenAdvisor.name}\n\n` +
        `📋 *Resumen de la consulta:*\n${summary}${imgLine}\n` +
        `⏰ ${nowAR()}`
      try {
        if (advisorPhone) {
          const validPhone = digits(advisorPhone)
          await sock.sendMessage(`${validPhone}@s.whatsapp.net`, { text: adminMsg })
          if (hasImage && mediaBuffer && imageDescription) {
            await sock.sendMessage(`${validPhone}@s.whatsapp.net`, { image: mediaBuffer, caption: `📎 Imagen enviada por ${clientName}` })
          }
          console.log(`[REDIR] Resumen enviado exclusivamente al asesor rotado ${validPhone} (${chosenAdvisor.name})`)
        }
      } catch (e) {
        console.error('[REDIR] Error enviando resumen al asesor:', e.message)
      }
      await notify('handoff', 'Derivación a asesor', `${clientName} fue derivado al asesor ${chosenAdvisor.name}`, { convId, phone: identifier, name: clientName, summary, advisor: chosenAdvisor.name, waLink: `https://wa.me/${waNumber}` })
    }

    onReplied()
    const preview = transcribedText || content.text || savedClient
    console.log(`[${identifier}][${agentType}] → "${preview.substring(0, 40)}" → "${String(reply).substring(0, 40)}"`)
  }

  return { handleUpsert }
}
