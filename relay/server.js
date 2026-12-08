// The relay itself: a small HTTP server that holds the roster of instances and the messages
// waiting for them. Instances only ever call in — they register, keep a long poll open, and
// acknowledge what they took — so nothing behind a relay needs a public address.
import { createServer } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import {
  BadRequest,
  MAX_BODY_BYTES,
  MAX_MESSAGE_BODY_BYTES,
  MAX_POLL_WAIT_SECONDS,
  PATHS,
  isRecord,
  peerAttachments,
} from './protocol.js'
import { createStore } from './store.js'

/** What one source may do per minute, unless the deployment says otherwise. */
const DEFAULT_LIMITS = Object.freeze({
  registerPerMinute: 30,
  perInstancePerMinute: 600,
  perBotPerMinute: 120,
})

/**
 * Starts a relay. `adminToken` authorises registrations and the admin routes and nothing else;
 * `dataFile` is where the roster and the queues rest between runs. `port: 0` picks one.
 */
export async function startRelay({
  host = '127.0.0.1',
  port = 0,
  adminToken,
  dataFile = undefined,
  now = () => Date.now(),
  limits = {},
  log = () => {},
} = {}) {
  if (typeof adminToken !== 'string' || adminToken.length < 16) {
    throw new Error('The relay needs an admin token of at least 16 characters.')
  }
  const store = createStore({ file: dataFile, now, log })
  const limiter = rateLimiter({ ...DEFAULT_LIMITS, ...limits }, now)
  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (response.headersSent) return
      // A refusal is the caller's to fix and is answered as such; anything else is ours.
      if (error instanceof BadRequest) {
        send(response, error.status, { error: error.message })
        return
      }
      send(response, 500, { error: 'The relay could not answer.' })
      log(`request failed: ${error?.stack ?? error}`)
    })
  })
  // A poll is a request that is meant to be long; nothing should wait on one during shutdown.
  server.on('clientError', (error, socket) => {
    socket.destroy()
    log(`client error: ${error?.message ?? error}`)
  })

  async function handle(request, response) {
    const url = new URL(request.url, 'http://relay')
    const path = url.pathname
    const method = request.method
    const token = bearer(request)

    if (method === 'GET' && path === PATHS.health) {
      return send(response, 200, { ok: true, service: 'dsbot-relay', protocol: 1 })
    }

    if (method === 'POST' && path === PATHS.register) {
      if (!isAdmin(token)) return send(response, 403, { error: 'Registration needs the relay\'s admin token.' })
      const source = request.socket.remoteAddress ?? 'unknown'
      const allowed = limiter(`register:${source}`, 'registerPerMinute')
      if (!allowed.ok) return tooMany(response, allowed.retryAfter, 'Too many registration attempts from this address.')
      const body = await readBody(request, MAX_BODY_BYTES)
      const instance = store.register({
        instanceId: body?.instanceId,
        name: body?.name,
        token: body?.token,
        previousToken: body?.previousToken,
      })
      return send(response, 200, { instanceId: instance.id })
    }

    if (path === PATHS.adminInstances || path.startsWith(`${PATHS.adminInstances}/`)) {
      if (!isAdmin(token)) return send(response, 403, { error: 'That needs the relay\'s admin token.' })
      if (method === 'GET' && path === PATHS.adminInstances) {
        return send(response, 200, store.adminList())
      }
      if (method === 'DELETE' && path.startsWith(`${PATHS.adminInstances}/`)) {
        const id = decodeURIComponent(path.slice(PATHS.adminInstances.length + 1))
        if (id === '') return send(response, 404, { error: 'No such instance.' })
        store.adminRemove(id)
        return send(response, 204)
      }
      return send(response, 404, { error: 'No such route.' })
    }

    const instance = store.authenticate(token)
    if (instance === undefined) {
      return send(response, 401, { error: 'The relay does not recognise this token. Register the instance again.' })
    }
    store.touch(instance)

    if (method === 'GET' && path === PATHS.me) return send(response, 200, store.me(instance))

    if (method === 'PATCH' && path === PATHS.profile) {
      store.updateProfile(instance, await readBody(request, MAX_BODY_BYTES))
      return send(response, 204)
    }

    if (method === 'POST' && path === PATHS.pause) {
      store.pause(instance)
      return send(response, 204)
    }

    if (method === 'DELETE' && path === PATHS.me) {
      store.remove(instance)
      return send(response, 204)
    }

    if (method === 'PUT' && path === PATHS.bots) {
      const body = await readBody(request, MAX_BODY_BYTES)
      return send(response, 200, store.syncBots(instance, body?.bots))
    }

    if (method === 'GET' && path === PATHS.directory) {
      return send(response, 200, store.directory())
    }

    if (method === 'POST' && path === PATHS.messages) {
      const allowed = limiter(`instance:${instance.id}`, 'perInstancePerMinute')
      if (!allowed.ok) return tooMany(response, allowed.retryAfter, 'This instance is sending messages too quickly.')
      const body = await readBody(request, MAX_MESSAGE_BODY_BYTES)
      const message = isRecord(body?.message) ? body.message : undefined
      if (message === undefined) throw new BadRequest('message is required')
      const fromBotId = isRecord(message.from) && typeof message.from.botId === 'string' ? message.from.botId : ''
      const botAllowed = limiter(`bot:${instance.id}:${fromBotId}`, 'perBotPerMinute')
      if (!botAllowed.ok) return tooMany(response, botAllowed.retryAfter, 'This bot is sending messages too quickly.')
      const attachments = peerAttachments(message.attachments)
      const result = store.send(instance, { ...message, attachments })
      return send(response, 202, result)
    }

    if (method === 'GET' && path === PATHS.poll) {
      // Polling is what says this instance is here for its messages again.
      store.touch(instance, true)
      const asked = Number(url.searchParams.get('wait') ?? 0)
      const wait = Number.isFinite(asked) ? Math.min(Math.max(0, asked), MAX_POLL_WAIT_SECONDS) : 0
      let batch = store.take(instance.id)
      if (batch.length === 0 && wait > 0) {
        const abort = new AbortController()
        const stop = () => abort.abort()
        request.once('close', stop)
        await store.wait(instance.id, wait * 1000, abort.signal)
        request.off?.('close', stop)
        if (request.destroyed) return undefined
        batch = store.take(instance.id)
      }
      return send(response, 200, { messages: batch, directoryVersion: store.directoryVersion })
    }

    if (method === 'POST' && path === PATHS.ack) {
      const body = await readBody(request, MAX_BODY_BYTES)
      store.ack(body?.ids)
      return send(response, 204)
    }

    return send(response, 404, { error: 'No such route.' })
  }

  function isAdmin(token) {
    if (typeof token !== 'string') return false
    const given = Buffer.from(token)
    const wanted = Buffer.from(adminToken)
    return given.length === wanted.length && timingSafeEqual(given, wanted)
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  const address = server.address()
  const boundPort = typeof address === 'object' && address !== null ? address.port : port
  log(`dsbot-relay listening on http://${host}:${boundPort}`)

  return {
    host,
    port: boundPort,
    url: `http://${host}:${boundPort}`,
    server,
    store,
    async close() {
      const closed = new Promise(resolve => server.close(resolve))
      server.closeAllConnections?.()
      await closed
      store.close()
    },
  }
}

function bearer(request) {
  const header = String(request.headers.authorization ?? '')
  const match = /^Bearer\s+(.+)$/.exec(header)
  return match === null ? '' : match[1]
}

async function readBody(request, max) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > max) throw new BadRequest('The request body is too large.', 413)
    chunks.push(chunk)
  }
  if (size === 0) return undefined
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    throw new BadRequest('The request body must be JSON.')
  }
}

function send(response, status, body) {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  response.writeHead(status, {
    ...(payload === undefined ? {} : { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) }),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(payload)
}

function tooMany(response, retryAfter, message) {
  response.setHeader('retry-after', String(retryAfter))
  send(response, 429, { error: message })
}

/** A fixed one-minute window per key: enough to keep one instance from drowning the rest. */
function rateLimiter(limits, now) {
  const buckets = new Map()
  return (key, limitName) => {
    const limit = limits[limitName]
    if (!Number.isFinite(limit) || limit <= 0) return { ok: true }
    const at = now()
    let bucket = buckets.get(key)
    if (bucket === undefined || bucket.resetAt <= at) {
      bucket = { count: 0, resetAt: at + 60_000 }
      buckets.set(key, bucket)
    }
    bucket.count += 1
    if (bucket.count <= limit) return { ok: true }
    return { ok: false, retryAfter: Math.max(1, Math.ceil((bucket.resetAt - at) / 1000)) }
  }
}
