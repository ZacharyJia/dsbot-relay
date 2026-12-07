import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { INSTANCE_NAME_MAX } from './protocol.js'

/**
 * What the relay settings page keeps between runs: the relay's address and the name this
 * instance goes by there. No token is ever written here. The admin token authorises the one
 * request that registers and is dropped after it; the instance's own token rests in identity.json.
 */
export function fileSettings(file) {
  return {
    load() {
      try {
        return cleanSettings(JSON.parse(readFileSync(file, 'utf8')))
      } catch {
        return {}
      }
    },
    save(settings) {
      const clean = cleanSettings(settings)
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600 })
      return clean
    },
    clear() {
      rmSync(file, { force: true })
    },
  }
}

export function memorySettings(initial = {}) {
  let stored = cleanSettings(initial)
  return {
    load: () => ({ ...stored }),
    save: (settings) => { stored = cleanSettings(settings); return { ...stored } },
    clear: () => { stored = {} },
  }
}

/** The address and the name, and nothing a corrupt or hand-edited file may hold besides. */
function cleanSettings(value) {
  const out = {}
  const url = text(value?.url)
  const instanceName = text(value?.instanceName)?.slice(0, INSTANCE_NAME_MAX)
  if (url !== undefined) out.url = url
  if (instanceName !== undefined) out.instanceName = instanceName
  return out
}

function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}
