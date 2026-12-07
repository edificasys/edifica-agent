// Acceso a Baileys compatible con builds ESM (6.7.20+) y CJS (versiones anteriores).
// Con ESM, `import pkg from` devuelve solo makeWASocket y el resto de los exports
// queda undefined; por eso se combinan el namespace y el default.
import * as ns from '@whiskeysockets/baileys'

const cjs = ns.default && typeof ns.default === 'object' ? ns.default : {}
const B = { ...cjs, ...ns }

export const makeWASocket =
  typeof ns.makeWASocket === 'function' ? ns.makeWASocket
    : typeof ns.default === 'function' ? ns.default
      : cjs.makeWASocket || cjs.default

export default B
