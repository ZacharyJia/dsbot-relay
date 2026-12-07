import assert from 'node:assert/strict'

export const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Polls `check` until it returns something, or fails the test saying `label`. */
export async function waitFor(check, { timeoutMs = 5_000, stepMs = 10, label = 'the condition was not reached in time' } = {}) {
  const deadline = Date.now() + timeoutMs
  let value = await check()
  while (!value && Date.now() < deadline) {
    await delay(stepMs)
    value = await check()
  }
  assert.ok(value, label)
  return value
}

/** A logger that keeps its lines, so a test can read what the plugin wanted to say. */
export function collectingLogger() {
  const lines = []
  const keep = level => (line) => { lines.push(`${level}: ${line}`) }
  return { lines, info: keep('info'), warn: keep('warn'), error: keep('error'), debug: keep('debug') }
}

export const online = link => waitFor(() => link.status.state === 'online', { label: `the link did not come online (it is "${link.status.state}": ${link.status.lastError ?? ''})` })
