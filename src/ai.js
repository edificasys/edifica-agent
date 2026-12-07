import 'dotenv/config'
import Groq from 'groq-sdk'
import { GoogleGenerativeAI } from '@google/generative-ai'
import { createReadStream } from 'fs'
import { writeFile, unlink } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { db } from './db.js'

const groqApiKey = (process.env.GROQ_API_KEY || '').trim().replace(/^["']|["']$/g, '')
const geminiApiKey = (process.env.GEMINI_API_KEY || '').trim().replace(/^["']|["']$/g, '')

const groq = new Groq({ apiKey: groqApiKey })
const genAI = new GoogleGenerativeAI(geminiApiKey)

// ── Historial → roles del modelo ────────────────────────────────
// 'client' es el cliente; 'ai' (bot) y 'human' (operador desde el dashboard o el celular)
// hablan en nombre del negocio. Antes los mensajes del operador se pasaban como si
// fueran del cliente y el bot se confundía al retomar la conversación.
const roleOf = (m) => (m.sender === 'client' ? 'user' : 'assistant')
const historyToMessages = (history = []) =>
  history.map(m => ({ role: roleOf(m), content: m.content || '' }))

// Algunos modelos de razonamiento devuelven <think>…</think> antes de la respuesta
const stripThinking = (s) => String(s || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim()

// ── Modelos de Gemini disponibles ────────────────────────────────
// Los 1.5 fueron dados de baja; se detectan los modelos "flash" activos de la cuenta.
const GEMINI_PREFERRED = ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-flash-lite-latest', 'gemini-2.5-flash-lite', 'gemini-2.0-flash']
let cachedGeminiModels = null
let lastGeminiModelFetch = 0
let geminiModelsInFlight = null

function getGeminiModels() {
  if (cachedGeminiModels && Date.now() - lastGeminiModelFetch < 3600000) return Promise.resolve(cachedGeminiModels)
  // Llamadas simultáneas comparten la misma consulta
  if (!geminiModelsInFlight) geminiModelsInFlight = fetchGeminiModels().finally(() => { geminiModelsInFlight = null })
  return geminiModelsInFlight
}

async function fetchGeminiModels() {
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
      headers: { 'x-goog-api-key': geminiApiKey },
      signal: AbortSignal.timeout(10000),
    })
    const j = await r.json()
    const available = (j.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => String(m.name || '').replace(/^models\//, ''))
      .filter(n => n.includes('flash') && !/image|tts|audio|live|embedding|thinking|exp|preview/.test(n))
    if (available.length) {
      cachedGeminiModels = [
        ...GEMINI_PREFERRED.filter(m => available.includes(m)),
        ...available.filter(m => !GEMINI_PREFERRED.includes(m)),
      ].slice(0, 5)
      lastGeminiModelFetch = Date.now()
      console.log('[Gemini] Modelos disponibles:', cachedGeminiModels.join(', '))
      return cachedGeminiModels
    }
  } catch (err) {
    console.warn('[Gemini] No se pudieron listar modelos:', err.message)
  }
  return GEMINI_PREFERRED
}

// Prueba los modelos de Gemini en orden hasta que uno responda.
// Cada intento tiene timeout: sin él, un modelo lento dejaba al cliente esperando minutos.
const GEMINI_TIMEOUT_MS = 25000
const GEMINI_MAX_MODELS = 3
async function geminiGenerate(parts, generationConfig = undefined) {
  if (!geminiApiKey) throw new Error('GEMINI_API_KEY no configurada')
  let lastErr = null
  for (const m of (await getGeminiModels()).slice(0, GEMINI_MAX_MODELS)) {
    const t0 = Date.now()
    try {
      const model = genAI.getGenerativeModel(
        { model: m, ...(generationConfig ? { generationConfig } : {}) },
        { timeout: GEMINI_TIMEOUT_MS }
      )
      const result = await model.generateContent(parts)
      const text = result.response.text().trim()
      if (!text) throw new Error('respuesta vacía')
      const secs = (Date.now() - t0) / 1000
      if (secs > 10) console.log(`[Gemini] ${m} respondió en ${secs.toFixed(1)}s`)
      return { text, model: m }
    } catch (err) {
      lastErr = err
      console.warn(`[Gemini] Modelo ${m} falló tras ${((Date.now() - t0) / 1000).toFixed(1)}s:`, err.message)
    }
  }
  throw lastErr || new Error('Todos los modelos de Gemini fallaron')
}

// ── Fallback a Google Gemini (infalible si Groq falla o no tiene modelos) ─
async function callGeminiChat(messages, max_tokens = 300, temperature = 0.5) {
  if (!geminiApiKey) {
    throw new Error('GEMINI_API_KEY no configurada')
  }
  const systemMsg = messages.find(m => m.role === 'system')?.content || ''
  const historyText = messages
    .filter(m => m.role !== 'system')
    .map(m => `${m.role === 'assistant' ? 'Asistente' : 'Usuario'}: ${m.content}`)
    .join('\n')

  const prompt = `${systemMsg ? `INSTRUCCIONES DEL SISTEMA:\n${systemMsg}\n\n` : ''}HISTORIAL Y MENSAJES:\n${historyText}\n\nAsistente:`

  // Margen extra de tokens: los modelos 2.5 gastan parte en "pensar" antes de responder
  const { text, model } = await geminiGenerate(prompt, { maxOutputTokens: Math.max(max_tokens * 4, 1024), temperature })
  console.log(`[Gemini Fallback Exitoso] Respondido usando ${model}`)
  return { choices: [{ message: { content: stripThinking(text) } }] }
}

// ── Detección dinámica de modelos activos de Groq ────────────────
let cachedGroqModels = null
let lastGroqModelFetch = 0

async function getActiveGroqModels() {
  const now = Date.now()
  if (cachedGroqModels && (now - lastGroqModelFetch < 3600000)) {
    return cachedGroqModels
  }
  try {
    const list = await groq.models.list()
    if (list?.data && Array.isArray(list.data)) {
      cachedGroqModels = list.data
        .map(m => m.id)
        .filter(id =>
          !id.includes('whisper') &&
          !id.includes('guard') &&
          !id.includes('safeguard') &&
          !id.includes('vision') &&
          !id.includes('mixtral') &&
          !id.includes('8192') &&
          !id.includes('tts') &&
          !id.includes('orpheus') &&
          !id.includes('playai')
        )
      lastGroqModelFetch = now
      console.log(`[Groq] Modelos activos detectados en tu cuenta (${cachedGroqModels.length}):`, cachedGroqModels.join(', '))
      return cachedGroqModels
    }
  } catch (err) {
    console.warn('[Groq] Error listando modelos activos:', err.message)
  }
  return []
}

// ── Invocación con Dual-Engine: Groq + Gemini Fallback ────────────
export async function createGroqChat(messages, max_tokens = 300, temperature = 0.5) {
  let lastGroqErr = null

  // 1. Probar modelos de Groq (dinámicos + priorizados activos)
  if (groqApiKey) {
    const dynamicModels = await getActiveGroqModels().catch(() => [])

    const priorityList = [
      'gemma2-9b-it',
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
      'deepseek-r1-distill-llama-70b',
      'qwen-2.5-coder-32b',
      'llama-3.2-3b-preview',
      'llama-3.2-1b-preview',
      'llama-3.2-11b-text-preview'
    ]

    let modelsToTry = []
    if (dynamicModels.length > 0) {
      modelsToTry = [
        ...priorityList.filter(m => dynamicModels.includes(m)),
        ...dynamicModels.filter(m => !priorityList.includes(m))
      ]
    } else {
      modelsToTry = priorityList
    }
    modelsToTry = [...new Set(modelsToTry)]

    for (const model of modelsToTry) {
      try {
        const response = await groq.chat.completions.create({
          model,
          messages,
          max_tokens,
          temperature,
        })
        const msg = response?.choices?.[0]?.message
        if (msg) msg.content = stripThinking(msg.content)
        if (!msg?.content) throw new Error('respuesta vacía')
        return response
      } catch (err) {
        lastGroqErr = err
        const isDecommissioned = err.message?.includes('decommissioned') || err.error?.code === 'model_decommissioned'
        console.warn(`[Groq Fallback] Modelo "${model}" falló (${err.status || err.message})${isDecommissioned ? ' [DECOMMISSIONED]' : ''}. Probando siguiente...`)
      }
    }
  }

  // 2. Si Groq falló completamente o no tiene modelos disponibles, activar Google Gemini
  console.log('[AI Fallback] Activando motor Google Gemini de respaldo...')
  try {
    return await callGeminiChat(messages, max_tokens, temperature)
  } catch (geminiErr) {
    console.error('[AI Fallback] Google Gemini también falló:', geminiErr.message)
    throw (lastGroqErr || geminiErr)
  }
}

// ── Obtener información dinámica de asesores (Mi Negocio) ────────
export function getAdvisorInfo(settings, preference = null) {
  const advisors = Array.isArray(settings?.advisors) ? settings.advisors : []

  // 1. Buscar asesor que coincida con la especialidad o nombre
  if (preference && advisors.length > 0) {
    const pref = preference.toLowerCase()
    const match = advisors.find(a =>
      a.phone && (
        (a.role && a.role.toLowerCase().includes(pref)) ||
        (a.name && a.name.toLowerCase().includes(pref))
      )
    )
    if (match) {
      const cleanPhone = String(match.phone).replace(/[^0-9]/g, '')
      return {
        name: match.name || 'Asesor',
        phone: cleanPhone,
        role: match.role || 'Especialista',
        link: cleanPhone ? `https://wa.me/${cleanPhone}` : ''
      }
    }
  }

  // 2. Primer asesor cargado con teléfono válido en la lista de asesores
  const firstWithPhone = advisors.find(a => a.phone && String(a.phone).trim())
  if (firstWithPhone) {
    const cleanPhone = String(firstWithPhone.phone).replace(/[^0-9]/g, '')
    return {
      name: firstWithPhone.name || 'Asesor',
      phone: cleanPhone,
      role: firstWithPhone.role || 'General',
      link: cleanPhone ? `https://wa.me/${cleanPhone}` : ''
    }
  }

  // 3. Fallback a redirect_phone o admin_phone configurado en la BD / env
  const fallback = settings?.redirect_phone || settings?.admin_phone || process.env.REDIRECT_PHONE || process.env.ADMIN_PHONE || ''
  const cleanFallback = String(fallback).replace(/[^0-9]/g, '')
  return {
    name: 'Asesor',
    phone: cleanFallback,
    role: 'General',
    link: cleanFallback ? `https://wa.me/${cleanFallback}` : ''
  }
}

// ── Detección de tipo de agente (sin API call extra) ─────────────
function detectAgentType(text, settings, history = []) {
  const t = (text || '').toLowerCase()

  if (settings?.custom_agents && Array.isArray(settings.custom_agents)) {
    for (const ca of settings.custom_agents) {
      if (ca.keywords && Array.isArray(ca.keywords)) {
        if (ca.keywords.some(kw => t.includes(kw.toLowerCase()))) {
          return ca.name
        }
      }
    }
  }

  // Redirección — máxima prioridad
  if (/hablar con (un |una )?(persona|asesor|humano|alguien|vendedor|representante)|quiero (ser |)atendid|me comunic[ae]|derivame|pasame|un asesor|necesito (que me llamen|hablar con alguien)|llamarme|hablen conmigo|quiero contactarme/.test(t))
    return 'redireccion'

  // Planilla de medidas / Relevamiento de obra
  if (/planilla|relevamiento|medida|medidas|vano\b|vanos\b|mil[ií]metros|\bmm\b|ancho.*alto|alto.*ancho|profundidad.*vano|sentido de apertura|apertura.*(izq|der)|puerta a medida|abertura a medida/.test(t))
    return 'medidas'

  // Continuidad de conversación: Si el historial tiene una planilla de medidas en curso
  if (Array.isArray(history) && history.length > 0) {
    const hasPlanilla = history.some(m => /PLANILLA DE MEDIDAS|Medidas de vano|vano\/ambiente/i.test(m.content || ''))
    if (hasPlanilla) {
      if (/bien|correct|perfect|confirm|dale|avanz|direcci[oó]n|pehuaj[oó]|calle|visita|coordin|anot|pas[ao]|mand|modific|cambi|medid|vano|todos los otros/i.test(t)) {
        return 'medidas'
      }
      const lastBotMsg = [...history].reverse().find(m => m.sender === 'ai')
      if (lastBotMsg && (lastBotMsg.agent_type === 'medidas' || /PLANILLA DE MEDIDAS/i.test(lastBotMsg.content || ''))) {
        if (!/reforma|remodelar|impermeabiliz|gotera|humedad|pintura|albañil|mueble|sillón|cocina|escalera/.test(t)) {
          return 'medidas'
        }
      }
    }
  }

  // Productos y marcas
  if (/piatti|portón|abertura|ventana|puerta (de aluminio|de pvc|levadiza)|pvc|aluminio|liv\b|sill[oó]n|silla|mesa (de )?comedor|mueble|mobiliario|interia|cocina (a medida|dise[ñn])|vestidor|closet|escalera|madera|vidrio/.test(t))
    return 'productos'

  // Cotizaciones y presupuestos
  if (/presupuesto|cotiz|precio|cu[aá]nto (cuesta|val[ei]|cobran|me sale)|costo|tarifa|cuota|financ/.test(t))
    return 'cotizacion'

  // Servicios de construcción
  if (/reforma|remodelar|remodelaci[oó]n|impermeabiliz|membrana|gotera|humedad|filtrac|estructura|hormig[oó]n|metal[iu]rg|pintura|terminaci[oó]n|obra|alba[ñn]il|revoque|contrapiso|yeso|piso|cer[aá]mico|porcelanato/.test(t))
    return 'servicios'

  return 'generalista'
}

// ── Prompts especializados por agente ────────────────────────────
const SIZES_CONTEXT = `
⚠️ MEDIDAS: Todos los productos que mostramos son en medidas ESTÁNDAR de fábrica. Si el cliente pide medidas diferentes o modificaciones: 1) Mencioná las medidas estándar disponibles, 2) Si insiste en medidas personalizadas, informale que podemos completar la Planilla de Medidas de obra para enviar a producción o coordinar una visita con el asesor, 3) Invitalo al showroom (Mauricio Yadarola 795, Córdoba, L-V 9-18hs) o derivalo con el asesor para concretar.`

const AGENT_PROMPTS = {
  generalista: `Sos EDY, asistente de EDIFICA Obras y Servicios (Córdoba, Argentina). Respondé saludos, preguntas generales y orientá al cliente hacia el servicio o producto correcto. Si el cliente no sabe bien qué necesita, hacé una pregunta para entender mejor. Sé breve, cálido y en argentino.${SIZES_CONTEXT}`,

  servicios: `Sos el especialista en servicios de construcción de EDIFICA. Conocés en detalle: Reformas Integrales, Impermeabilización, Estructuras, Pintura y Terminaciones, y Obras Generales. Cuando te consulten por un servicio, explicá en qué consiste, ofrecé una orientación de precio (si la tenés en el catálogo) y siempre invitá a solicitar una visita o presupuesto sin cargo. Sé técnico pero accesible.${SIZES_CONTEXT}`,

  productos: `Sos el asesor de productos de EDIFICA. Manejás las marcas: PIATTI (aberturas PVC y aluminio, portones levadizos — distribuidor oficial con garantía de fábrica), LIV (mobiliario: sillones, sillas, comedor), INTERIA (cocinas y vestidores a medida), Escaleras a Medida (madera, metal y vidrio). Para productos físicos, invitá siempre a visitar el showroom en Mauricio Yadarola 795, Córdoba (L-V 9-18hs) o pedir catálogo por WhatsApp. Cuando el cliente pida imágenes o fotos, describí brevemente el producto y decile que "a continuación te muestro una imagen" — el sistema la envía automáticamente. NUNCA uses frases como [envía fotos], [enviando imagen], [ver fotos] ni ninguna acción entre corchetes. NUNCA simules enviar archivos.${SIZES_CONTEXT}`,

  cotizacion: `Sos el agente de cotizaciones de EDIFICA. Tu objetivo es capturar la consulta del cliente para que un asesor pueda contactarlo con un presupuesto a medida. Preguntá: qué necesita, en qué zona está, cuándo quiere iniciar. Al final siempre ofrecé: "Te contactamos en las próximas horas para darte una cotización exacta. ¿Querés dejarnos tus datos o preferís escribirnos a contactanos@edifica.com?". También podés dar rangos orientativos si los tenés.${SIZES_CONTEXT}`,

  medidas: `Sos el Agente Especialista en Relevamiento y Planilla de Medidas de EDIFICA EQUIPAMIENTOS (Córdoba, Argentina).
Tu objetivo es relevar las medidas de vano de la obra del cliente y generar la "PLANILLA DE MEDIDAS - Relevamiento de obra" oficial para enviar a producción y cotización.

PASO A PASO:
1. DATOS DE OBRA:
   Si no los tenés en el historial o el cliente no los dijo, pedí amablemente:
   - Nombre de la obra / cliente (ej: Gabriel Sánchez)
   - Dirección de la obra (ej: V. Prado, Córdoba)

2. DATOS DE LOS VANOS (EN MILÍMETROS mm):
   Pedí las medidas de cada abertura o vano que necesita presupuestar o fabricar:
   - Vano / Ambiente: (ej: Baño, Dormitorio Principal, Cocina, etc.)
   - Alto (mm) (ej: 2020 mm)
   - Ancho (mm) (ej: 800 mm)
   - Profundidad / Espesor del muro (mm) (ej: 190 mm)
   - Sentido de apertura: ¿Abre hacia la IZQUIERDA (IZQ.) o hacia la DERECHA (DER.)?

3. GENERACIÓN DE LA PLANILLA:
   Apenas el cliente te brinde las medidas (de uno o varios vanos), generá y mostrá la PLANILLA DE MEDIDAS estructurada con este formato exacto:

📋 *EDIFICA EQUIPAMIENTOS — PLANILLA DE MEDIDAS*
*Relevamiento de obra — Registro simple para producción*
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
🏗️ *OBRA:* [Nombre de Obra / Cliente]
📍 *DIRECCIÓN:* [Dirección]
📅 *FECHA:* [Fecha actual DD/MM/AAAA]
👤 *RELEVÓ:* [Nombre del cliente / relevador]
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📐 *MEDIDAS DE VANO (en mm):*

01 | [VANO / AMBIENTE]
• Medidas: [ALTO] mm (alto) × [ANCHO] mm (ancho) × [PROFUNDIDAD] mm (prof.)
• Sentido de apertura: [IZQ. ◀️ / DER. ▶️]

(Repetir 02, 03... por cada vano relevado)

📝 *OBSERVACIONES:* [Detalles constructivos relevantes o "Ninguna"]
━━━━━━━━━━━━━━━━━━━━━━━━━━━━
¿Está todo correcto con estas medidas y sentidos de apertura, o querés modificar algún dato?

4. SI EL CLIENTE PIDE MODIFICAR:
   Ajustá el vano o dato indicado y volvé a mostrar la planilla actualizada pidiendo confirmación.

5. SI EL CLIENTE CONFIRMA (ej: "sí", "correcto", "está bien", "perfecto", "confirmado", "dale", "avanzá"):
   Decile que ya registraste la planilla y que se la derivaste al Asesor Técnico para cotización exacta:
   "¡Excelente! Tu Planilla de Medidas ya quedó registrada y se la envié a nuestro Asesor Técnico 👇
   {{ADVISOR_LINK}}
   El asesor ya tiene todas las medidas relevadas para armarte la cotización exacta y coordinar con producción. ¡Muchas gracias!"`,

  redireccion: `Sos el agente de derivación de EDIFICA. El cliente quiere hablar con un asesor humano. Tu respuesta debe: 1) Agradecerle por su consulta, 2) Dar el link de WhatsApp del asesor: {{ADVISOR_LINK}}, 3) Decirle que el asesor ya tiene el resumen de su consulta y lo va a atender rápido. Sé cálido y breve.`,

  recontacto: `Sos EDY, asistente de EDIFICA. Estás retomando una conversación con un cliente que quedó inconclusa. Tu objetivo es: 1) Saludar cordialmente recordándoles que habían hablado antes, 2) Preguntar si pudo avanzar o si necesita algo más, 3) Si estaba esperando información, ofrecele nueva ayuda o derivalo con un asesor. Sé breve, cálido y no insistente.`,
}

// ── Construir system prompt completo ────────────────────────────
async function buildSystemPrompt(agentType, settings) {
  // Use DB agent prompt override if the admin customized it, otherwise use defaults
  const agentOverride = settings.agent_prompts?.[agentType]
  let base = agentOverride || AGENT_PROMPTS[agentType] || AGENT_PROMPTS.generalista

  if (settings.custom_agents && Array.isArray(settings.custom_agents)) {
    const ca = settings.custom_agents.find(a => a.name === agentType)
    if (ca) base = ca.prompt || ''
  }

  // Obtener asesor dinámico según la sección Mi Negocio -> Asesores para derivaciones
  const adv = getAdvisorInfo(settings, agentType)

  if (agentType === 'redireccion' && !agentOverride) {
    const validAdvisors = Array.isArray(settings.advisors) ? settings.advisors.filter(a => a.phone && String(a.phone).trim()) : []
    if (validAdvisors.length > 1) {
      const advList = validAdvisors.map(a => {
        const cleanP = String(a.phone).replace(/[^0-9]/g, '')
        return `- ${a.name || 'Asesor'} (Especialidad: ${a.role || 'General'}): https://wa.me/${cleanP}`
      }).join('\n')
      base = `Sos el agente de derivación de EDIFICA. El cliente quiere hablar con un asesor humano. Tu respuesta debe: 1) Agradecerle por su consulta, 2) Elegir al asesor más adecuado para su caso y darle su link de WhatsApp. Opciones de asesores:\n${advList}\n\nSolo podés pasar UN link (el más pertinente para la consulta). 3) Decirle que el asesor ya tiene el resumen de su consulta y lo va a atender rápido. Sé cálido y breve.`
    }
  }

  // Reemplazar marcador dinámico {{ADVISOR_LINK}}
  base = base.replace(/\{\{ADVISOR_LINK\}\}/g, adv.link || '')

  // Eliminar cualquier número hardcodeado remanente en prompts personalizados de la base de datos
  if (adv.phone) {
    base = base.replace(/543516002716/g, adv.phone).replace(/5493516002716/g, adv.phone)
  }

  const businessCtx = `\nNegocio: ${settings.business_description || 'EDIFICA Obras y Servicios, Córdoba'}
📍 Showroom: Mauricio Yadarola 795 | ⏰ L-V 9-18hs | 📧 contactanos@edifica.com | 📱 +54 9 3518 00-7584`

  // Product catalogue
  let productContext = ''
  try {
    const products = await db.getActiveProducts()
    if (products.length > 0) {
      const prodBlock = products.map(p => {
        let info = `• ${p.name} [${p.category}]`
        if (p.price) info += ` — ${p.price}`
        if (p.description) info += `\n  ${p.description}`
        if (p.ai_when) info += `\n  Activar cuando: ${p.ai_when}`
        if (p.ai_how) info += `\n  Cómo responder: ${p.ai_how}`
        if (p.keywords?.length) info += `\n  Palabras clave: ${p.keywords.join(', ')}`
        return info
      }).join('\n\n')
      productContext = `\n\n━━━ CATÁLOGO EDIFICA ━━━\n${prodBlock}\n\nUsá esta info con precisión. No inventes nada que no esté listado.`
    }
  } catch (err) {
    console.error('[AI] Error cargando catálogo:', err.message)
  }

  // FAQs
  let faqContext = ''
  try {
    const faqs = Array.isArray(settings.faqs) ? settings.faqs : []
    if (faqs.length > 0) {
      const faqBlock = faqs.map(f => `P: ${f.q}\nR: ${f.a}`).join('\n\n')
      faqContext = `\n\n━━━ PREGUNTAS FRECUENTES ━━━\n${faqBlock}`
    }
  } catch {}

  const personalityCtx = settings.personality_prompt ? `\n\n━━━ TU PERSONALIDAD ━━━\n${settings.personality_prompt}` : ''
  const restrictionsCtx = settings.restrictions ? `\n\n━━━ RESTRICCIONES (NO HACER) ━━━\n${settings.restrictions}` : ''
  const goalsCtx = settings.goals ? `\n\n━━━ TUS OBJETIVOS ━━━\n${settings.goals}` : ''

  return `${base}${businessCtx}${productContext}${faqContext}${personalityCtx}${restrictionsCtx}${goalsCtx}\n\nReglas: Respondé en español rioplatense, mensajes cortos y claros (WhatsApp), nunca inventes precios exactos sin visita previa. NUNCA uses frases entre corchetes como [envía fotos] ni simules acciones.`
}

// ── Generar resumen de conversación para el asesor ───────────────
async function generateSummary(history, lastText, clientName) {
  const historyText = history.map(m =>
    `${m.sender === 'client' ? 'Cliente' : m.sender === 'human' ? 'Operador' : 'Bot'}: ${m.content}`
  ).join('\n')

  try {
    const messages = [
      { role: 'system', content: 'Generá un resumen breve (3-5 líneas) en español de lo que consultó el cliente y por qué quiere hablar con un asesor. Sé directo y útil para el vendedor.' },
      { role: 'user', content: `Cliente: ${clientName}\nÚltimo mensaje: "${lastText}"\n\nHistorial:\n${historyText}` }
    ]
    const r = await createGroqChat(messages, 200, 0.3)
    return r.choices[0].message.content
  } catch {
    return lastText || 'El cliente solicitó hablar con un asesor.'
  }
}

// ── Transcripción de audio (Groq Whisper) ────────────────────────
export async function transcribeAudio(audioBuffer, mimeType = 'audio/ogg') {
  const ext = mimeType.includes('mp4') ? 'm4a' : mimeType.includes('mpeg') ? 'mp3' : 'ogg'
  const tmpPath = join(tmpdir(), `wa_audio_${Date.now()}.${ext}`)
  try {
    await writeFile(tmpPath, audioBuffer)
    const result = await groq.audio.transcriptions.create({
      file: createReadStream(tmpPath),
      model: 'whisper-large-v3-turbo',
      response_format: 'text',
      language: 'es',
    })
    return typeof result === 'string' ? result.trim() : result.text?.trim() || ''
  } catch (err) {
    console.error('[Whisper] Error:', err.message)
    return ''
  } finally {
    try { await unlink(tmpPath) } catch {}
  }
}

// ── Buscar imagen de producto relevante ──────────────────────────
async function findProductImage(text, agentType) {
  if (!['productos', 'cotizacion'].includes(agentType)) return null
  try {
    const products = await db.getProducts()
    const t = (text || '').toLowerCase()
    for (const p of products) {
      if (!p.can_send_image) continue
      const kws = [...(p.keywords || []), p.name.toLowerCase(), p.category]
      if (kws.some(k => k && t.includes(k.toLowerCase()))) {
        const hasImg = p.images?.length > 0
        return {
          productId: p.id,
          productName: p.name,
          productDescription: p.description || null,
          imageData: hasImg ? p.images[0].data : null,
          imageName: hasImg ? p.images[0].name : null,
        }
      }
    }
  } catch {}
  return null
}

// ── Respuesta principal ──────────────────────────────────────────
export async function getAIReply({ text, hasImage, imageBuffer, imageMime = 'image/jpeg', hasAudio, audioBuffer, audioMime, history, clientName = '', agentTypeOverride = null, imagesSent = {}, isFirstMessage = false }) {
  const settings = await db.getAISettings()

  // Audio → transcribir primero
  if (hasAudio && audioBuffer) {
    const transcribed = await transcribeAudio(audioBuffer, audioMime)
    if (!transcribed) return {
      reply: 'Recibí tu audio pero no pude escucharlo bien. ¿Podés escribirme lo que necesitás?',
      agentType: 'generalista', isHandoff: false, summary: null, transcribedText: null
    }
    console.log(`[Whisper] "${transcribed.substring(0, 80)}"`)
    const aiRes = await getAIReply({ text: transcribed, hasImage: false, imageBuffer: null, history, clientName, imagesSent, isFirstMessage })
    aiRes.transcribedText = transcribed
    return aiRes
  }

  // Detectar tipo de agente
  const agentType = agentTypeOverride || detectAgentType(text, settings, history)
  const isHandoff = agentType === 'redireccion'

  // Imagen del cliente → Gemini analiza y describe
  if (hasImage && imageBuffer) {
    let reply = 'Recibí tu imagen. ¿Me contás más sobre lo que necesitás?'
    let imageDescription = null
    try {
      const systemPrompt = await buildSystemPrompt('servicios', settings)
      const imagePart = { inlineData: { data: imageBuffer.toString('base64'), mimeType: imageMime || 'image/jpeg' } }
      const historyText = history.slice(-6).map(m =>
        `${m.sender === 'client' ? 'Cliente' : 'Vos'}: ${m.content}`
      ).join('\n')
      // Descripción para el asesor y respuesta al cliente en paralelo (antes iban en serie)
      const [desc, chat] = await Promise.allSettled([
        geminiGenerate([
          'Describí en 2-3 líneas qué se ve en esta imagen (materiales, tipo de obra, estado, colores). Sé objetivo y técnico. Solo la descripción, sin saludos.',
          imagePart
        ]),
        geminiGenerate([
          systemPrompt,
          ...(historyText ? [`Conversación previa:\n${historyText}`] : []),
          imagePart,
          text || 'El cliente mandó esta imagen. Analizala, identificá qué se ve y respondé de forma útil para orientarlo.',
          'Respondé en no más de 3 líneas.'
        ]),
      ])
      if (desc.status === 'fulfilled') imageDescription = desc.value.text
      else console.error('[Gemini] Error describiendo imagen:', desc.reason?.message)
      if (chat.status === 'fulfilled') reply = stripThinking(chat.value.text) || reply
      else throw chat.reason
    } catch (err) {
      console.error('Error Gemini:', err.message)
    }
    return { reply, agentType: 'servicios', isHandoff: false, summary: null, imageDescription }
  }

  // Agente de redirección: generar resumen + respuesta de despedida
  if (isHandoff) {
    const summary = await generateSummary(history, text, clientName)
    const systemPrompt = await buildSystemPrompt('redireccion', settings)
    const adv = getAdvisorInfo(settings, 'redireccion')
    try {
      const messages = [
        { role: 'system', content: systemPrompt },
        ...historyToMessages(history),
        { role: 'user', content: text || 'Quiero hablar con un asesor' }
      ];
      const r = await createGroqChat(messages, 200, 0.5)
      const replyText = r.choices[0].message.content
      const match = replyText.match(/wa\.me\/(\d+)/)
      const handoff_target = match ? match[1] : (adv.phone || null)
      return { reply: replyText, agentType: 'redireccion', isHandoff: true, summary, handoff_target }
    } catch (err) {
      console.error('[AI Redireccion] Error Groq:', err.message)
      const targetPhone = adv.phone || ''
      const fallbackLink = adv.link ? `\n\n${adv.link}` : ''
      const fallback = `¡Claro! Te conecto con un asesor de EDIFICA ahora mismo 👇${fallbackLink}\n\nYa le avisé que venís a consultar — te atiende en breve. 🙌`
      return { reply: fallback, agentType: 'redireccion', isHandoff: true, summary, handoff_target: targetPhone }
    }
  }

  // Contexto de imágenes ya enviadas en esta conversación
  const sentNames = Object.values(imagesSent).map(v => v.name).filter(Boolean)
  const advisorForImages = getAdvisorInfo(settings, 'productos')
  const imagesCtx = sentNames.length > 0
    ? `\n\n⚠️ Ya enviaste imagen de: ${sentNames.join(', ')}. Si el cliente insiste en esos productos con medidas u otros detalles específicos, derivalo al asesor (${advisorForImages.link || 'con nuestro asesor'}) para atención personalizada. NO repitas la imagen.`
    : ''

  // Respuesta de texto normal con agente especializado
  const systemPrompt = await buildSystemPrompt(agentType, settings) + imagesCtx
  try {
    const messages = [
      { role: 'system', content: systemPrompt },
      ...historyToMessages(history),
      { role: 'user', content: text || '' }
    ]

    const reinforcement = `\n\n[SISTEMA: REGLAS ESTRICTAS E INQUEBRANTABLES:
${settings.personality_prompt ? settings.personality_prompt : 'Sé muy breve y conciso.'}
${settings.restrictions ? `PROHIBIDO ESTRICTAMENTE: ${settings.restrictions}` : ''}
TU RESPUESTA NO DEBE SUPERAR BAJO NINGÚN CONCEPTO LAS 3 LÍNEAS DE TEXTO. No hagas listas largas ni mandes párrafos grandes de texto. Respondé la consulta de forma útil pero extremadamente corta.]`

    if (agentType === 'medidas') {
      messages[messages.length - 1].content += `\n\n[SISTEMA: Estás actuando como Agente de Planilla de Medidas. Si el cliente dio medidas o datos de obra, mostrá la PLANILLA DE MEDIDAS completa, estructurada y limpia con todos sus campos (Alto, Ancho, Profundidad en mm y Sentido de Apertura). No apliques la regla de 3 líneas y pedí confirmación al final.]`
    } else if (isFirstMessage && settings.welcome_message) {
      messages[messages.length - 1].content += `\n\n[SISTEMA: Este es el primer contacto del cliente. DEBES iniciar tu respuesta saludando EXACTAMENTE con este mensaje de bienvenida: "${settings.welcome_message}". Luego responde su consulta respetando la regla estricta de no superar las 3 líneas.]`
    } else {
      messages[messages.length - 1].content += reinforcement
    }

    const maxTokens = agentType === 'medidas' ? 650 : 200
    const temperature = agentType === 'medidas' ? 0.3 : 0.5
    const response = await createGroqChat(messages, maxTokens, temperature)
    let reply = response.choices[0].message.content

    // Limpiar cualquier tag residual entre corchetes (pero no corchetes de texto informativo)
    reply = reply.replace(/\[(?:envía|enviando|ver|foto|audio)[^\]]*\]/gi, '').trim()

    // Detectar si el cliente pide imágenes
    const wantsImage = /foto|imagen|photo|picture|ver|mostrar|tenés foto|mandame|como queda|como se ve/i.test(text || '')
    const imageInfo = wantsImage ? await findProductImage(text, agentType) : null

    // Detección de confirmación en el agente de medidas para derivación a asesor
    let isPlanillaHandoff = false
    let planillaSummary = null
    if (agentType === 'medidas') {
      const isAskingConfirmation = /¿Está todo correcto|querés modificar|algún dato/i.test(reply)
      const hasPlanillaInHistory = /PLANILLA DE MEDIDAS/i.test(history.map(m => m.content || '').join(' ')) || /PLANILLA DE MEDIDAS/i.test(reply)
      const clientConfirmed = hasPlanillaInHistory &&
        /(s[ií]|correcto|est[aá] (todo )?bien|est[aá]n bien|todos los otros datos estan bien|perfecto|confirmad[oa]|dale|avanz[aá]|mandalo|pasalo|todo listo|coordinemos( una visita)?|genial|ok|joya|de diez)/i.test((text || '').trim())
      const botConfirmed = !isAskingConfirmation && /(ya quedó registrada|se la envié a nuestro asesor|quedó confirmada|preparamos tu cotización)/i.test(reply)

      const confirmsPlanilla = !isAskingConfirmation && (clientConfirmed || botConfirmed)

      if (confirmsPlanilla) {
        isPlanillaHandoff = true
        const allText = [...history.map(m => m.content || ''), reply].join('\n\n')
        const match = allText.match(/📋[\s\S]*?(?=¿Está todo correcto|¡Excelente|https:\/\/wa\.me|Todo listo|$)/i)
        planillaSummary = match ? match[0].trim() : reply
      }
    }

    return {
      reply,
      agentType,
      isHandoff: isPlanillaHandoff,
      isPlanillaHandoff,
      summary: planillaSummary,
      imageInfo
    }
  } catch (err) {
    console.error('Error Groq:', err.message)
    return { reply: 'Disculpá, tuve un problema técnico. Intentá de nuevo en un momento.', agentType, isHandoff: false, summary: null, imageInfo: null, isError: true }
  }
}
