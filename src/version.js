import { readFileSync } from 'node:fs'

// Read from the manifest, so there is one place that holds the version. A copy that
// cannot read its own manifest (packed without it) still has something to report.
function readVersion() {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof manifest.version === 'string' && manifest.version !== '' ? manifest.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

export const VERSION = readVersion()
