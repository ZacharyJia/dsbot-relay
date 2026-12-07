import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * The instance's id and token, kept in a file only this user can read. The relay stores a
 * hash of the token; this file is the only place the token itself exists.
 */
export function fileIdentity(file) {
  return {
    load() {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        return typeof parsed?.instanceId === 'string' && typeof parsed?.token === 'string' ? parsed : null
      } catch {
        return null
      }
    },
    save(identity) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600 })
    },
    clear() {
      rmSync(file, { force: true })
    },
  }
}

export function memoryIdentity() {
  let stored = null
  return {
    load: () => stored,
    save: (identity) => { stored = { ...identity } },
    clear: () => { stored = null },
  }
}
