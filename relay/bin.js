#!/usr/bin/env node
// Runs the relay. Everything it needs is in the environment, so it starts the same way under a
// process manager, a container or a shell:
//
//   RELAY_ADMIN_TOKEN=... node relay/bin.js
//
// RELAY_HOST (default 127.0.0.1), RELAY_PORT (default 8787) and RELAY_DATA (default
// data/relay.json beside the repository) say where it listens and what it keeps.
import { resolve } from 'node:path'
import { startRelay } from './server.js'

const adminToken = process.env.RELAY_ADMIN_TOKEN ?? ''
if (adminToken.length < 16) {
  console.error('Set RELAY_ADMIN_TOKEN to at least 16 characters. It authorises registrations and the admin routes.')
  process.exit(1)
}

const host = process.env.RELAY_HOST ?? '127.0.0.1'
const port = Number(process.env.RELAY_PORT ?? 8787)
const dataFile = process.env.RELAY_DATA ?? resolve(process.cwd(), 'data', 'relay.json')

const relay = await startRelay({
  host,
  port,
  adminToken,
  dataFile,
  log: line => console.log(`[relay] ${line}`),
})

let stopping = false
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (stopping) return
    stopping = true
    console.log(`[relay] ${signal}: closing`)
    relay.close().then(() => process.exit(0), (error) => {
      console.error(`[relay] could not close cleanly: ${error?.message ?? error}`)
      process.exit(1)
    })
  })
}
