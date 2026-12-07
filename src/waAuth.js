// Sesión de WhatsApp (Baileys) guardada en Postgres en lugar de archivos.
// En Render free el disco se borra en cada reinicio/deploy: con archivos la
// vinculación se perdía y había que escanear el QR otra vez.
import B from './baileys.js'

const { initAuthCreds, BufferJSON, proto } = B

const BATCH = 200

export async function usePostgresAuthState(pool, sessionId = 'default') {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wa_auth_state (
      session_id TEXT NOT NULL,
      key        TEXT NOT NULL,
      value      TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (session_id, key)
    )
  `)

  // Copia en memoria (JSON serializado) para no consultar la BD en cada lectura.
  const cache = new Map()
  const { rows } = await pool.query('SELECT key, value FROM wa_auth_state WHERE session_id = $1', [sessionId])
  for (const r of rows) cache.set(r.key, r.value)

  const parse = (raw) => {
    if (raw == null) return null
    try { return JSON.parse(raw, BufferJSON.reviver) } catch { return null }
  }

  const creds = parse(cache.get('creds')) || initAuthCreds()

  // Las escrituras se aplican en orden; cada valor se serializa al momento de pedirla.
  // Después de clear() se ignoran: un socket viejo no debe re-escribir credenciales vencidas.
  let chain = Promise.resolve()
  let closed = false
  const enqueue = (entries) => {
    if (closed) return chain
    chain = chain
      .then(() => writeMany(entries))
      .catch(err => console.error('[WA Auth] Error guardando sesión en BD:', err.message))
    return chain
  }

  async function writeMany(entries) {
    const upserts = [...entries].filter(([, v]) => v != null)
    const deletes = [...entries].filter(([, v]) => v == null).map(([k]) => k)
    if (!upserts.length && !deletes.length) return
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      for (let i = 0; i < upserts.length; i += BATCH) {
        const chunk = upserts.slice(i, i + BATCH)
        const params = [sessionId]
        const values = chunk.map(([k, v]) => {
          params.push(k, v)
          return `($1, $${params.length - 1}, $${params.length}, NOW())`
        })
        await client.query(
          `INSERT INTO wa_auth_state (session_id, key, value, updated_at) VALUES ${values.join(',')}
           ON CONFLICT (session_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          params
        )
      }
      if (deletes.length) {
        await client.query('DELETE FROM wa_auth_state WHERE session_id = $1 AND key = ANY($2)', [sessionId, deletes])
      }
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }

  const state = {
    creds,
    keys: {
      async get(type, ids) {
        const data = {}
        for (const id of ids) {
          let value = parse(cache.get(`${type}-${id}`))
          if (type === 'app-state-sync-key' && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value)
          }
          data[id] = value
        }
        return data
      },
      async set(data) {
        const entries = new Map()
        for (const category in data) {
          for (const id in data[category]) {
            const key = `${category}-${id}`
            const value = data[category][id]
            if (value) {
              const raw = JSON.stringify(value, BufferJSON.replacer)
              cache.set(key, raw)
              entries.set(key, raw)
            } else {
              cache.delete(key)
              entries.set(key, null)
            }
          }
        }
        await enqueue(entries)
      }
    }
  }

  return {
    state,
    /** true si este número ya fue vinculado (escaneó el QR alguna vez) */
    isRegistered: () => !!state.creds.me,
    saveCreds: () => {
      const raw = JSON.stringify(state.creds, BufferJSON.replacer)
      cache.set('creds', raw)
      return enqueue(new Map([['creds', raw]]))
    },
    /** Espera a que se terminen de guardar las escrituras pendientes */
    flush: () => chain,
    /** Borra la sesión (después de un logout); el próximo arranque genera un QR nuevo */
    clear: async () => {
      closed = true
      await chain
      cache.clear()
      await pool.query('DELETE FROM wa_auth_state WHERE session_id = $1', [sessionId])
    },
  }
}
