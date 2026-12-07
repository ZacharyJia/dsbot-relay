// A small relay that speaks the protocol, for the tests. It holds what the real one holds
// (instances, their Bots, the queues) in memory and answers the same routes.
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

export const TEST_ADMIN_TOKEN = 'admin-token-0123456789'

export async function startFakeRelay({ adminToken = TEST_ADMIN_TOKEN, leaseMs = 30_000 } = {}) {
  const instances = new Map()
  const queues = new Map()
  const leasedUntil = new Map()
  const waiters = new Set()
  const requests = []
  let directoryVersion = 1
  // A test makes the relay misbehave by setting this. It answers for a request with `{ status, body, headers }`, or returns nothing to let it through.
  let outage = null

  const hash = token => createHash('sha256').update(token).digest('hex')
  const instanceByToken = token => [...instances.values()].find(instance => instance.tokenHash === hash(token))
  const wake = (instanceId) => {
    for (const waiter of [...waiters]) if (waiter.instanceId === instanceId) waiter.finish()
  }
  const changed = () => {
    directoryVersion++
    for (const waiter of [...waiters]) waiter.finish()
  }
  const refused = (status, message) => ({ status, body: { error: message } })
  const collect = (instanceId) => {
    const messages = [...(queues.get(instanceId)?.values() ?? [])].filter(message => (leasedUntil.get(message.id) ?? 0) <= Date.now())
    for (const message of messages) {
      leasedUntil.set(message.id, Date.now() + leaseMs)
      // The real relay lets the next poll find it; waking that poll keeps a test from waiting for it.
      setTimeout(() => wake(instanceId), leaseMs).unref()
    }
    return messages
  }
  const enqueue = (instanceId, message) => {
    queues.get(instanceId).set(message.id, message)
    leasedUntil.delete(message.id)
    wake(instanceId)
  }

  async function route(req) {
    const token = bearer(req)
    const { pathname } = new URL(req.url, 'http://relay')
    const method = req.method
    const body = method === 'GET' ? undefined : await readBody(req)
    requests.push({ method, path: pathname, token, body })
    if (outage) {
      const answer = outage({ method, path: pathname, token, body })
      if (answer) return answer
    }
    if (method === 'GET' && pathname === '/v1/health') return { status: 200, body: { ok: true, protocol: 1 } }
    if (method === 'POST' && pathname === '/v1/register') {
      if (token !== adminToken) return refused(403, 'Registration needs the relay\'s admin token.')
      const id = String(body?.instanceId ?? '')
      if (!/^[A-Za-z0-9_.:-]+$/.test(id)) return refused(400, 'instanceId may only use letters, digits and _ . : -')
      const next = String(body?.token ?? '')
      if (next.length < 16) return refused(400, 'token must be at least 16 characters')
      const name = String(body?.name ?? '').replace(/[\t\r\n]+/g, ' ').trim().slice(0, 60)
      if (name === '') return refused(400, 'name is required.')
      if (!instances.has(id)) {
        instances.set(id, { id, name, tokenHash: hash(next), bots: [], online: false, remoteControl: false, version: '' })
        queues.set(id, new Map())
      } else {
        // The admin token gets an instance in the door, never into a seat that is taken.
        const current = instances.get(id)
        const shown = typeof body?.previousToken === 'string' && body.previousToken !== '' ? hash(body.previousToken) : hash(next)
        if (current.tokenHash !== shown) {
          return refused(409, `Instance ${id} is already registered. Send its current token as previousToken to re-register it.`)
        }
        Object.assign(current, { name, tokenHash: hash(next) })
      }
      changed()
      return { status: 200, body: { instanceId: id } }
    }
    if (method === 'DELETE' && pathname.startsWith('/v1/admin/instances/')) {
      // Cleanup is the admin's: an instance's own token gets nothing here, and what is gone is said to be.
      if (token !== adminToken) return refused(403, 'That needs the relay\'s admin token.')
      const id = decodeURIComponent(pathname.slice('/v1/admin/instances/'.length))
      if (!instances.has(id)) return refused(404, `No instance ${id} on this relay.`)
      instances.delete(id)
      queues.delete(id)
      changed()
      return { status: 204 }
    }
    const instance = instanceByToken(token)
    if (instance === undefined) return refused(401, 'The relay does not recognise this token. Register the instance again.')
    instance.online = true
    if (method === 'GET' && pathname === '/v1/me') {
      return { status: 200, body: { id: instance.id, name: instance.name, remoteControl: instance.remoteControl, version: instance.version } }
    }
    if (method === 'PATCH' && pathname === '/v1/me/profile') {
      if (typeof body?.name === 'string') instance.name = body.name
      if (typeof body?.version === 'string') instance.version = body.version
      changed()
      return { status: 204 }
    }
    if (method === 'POST' && pathname === '/v1/me/pause') {
      instance.online = false
      changed()
      return { status: 204 }
    }
    if (method === 'DELETE' && pathname === '/v1/me') {
      instances.delete(instance.id)
      queues.delete(instance.id)
      changed()
      return { status: 204 }
    }
    if (method === 'PUT' && pathname === '/v1/me/bots') {
      if (!Array.isArray(body?.bots) || body.bots.length > 100) return refused(400, 'bots must be an array of at most 100 bots')
      const accepted = []
      const conflicted = []
      for (const bot of body.bots) {
        // A bot id belongs to the instance that first registered it.
        const owner = [...instances.values()].find(other => other !== instance && other.bots.some(known => known.id === bot.id))
        if (owner === undefined) accepted.push({ id: bot.id, name: bot.name, description: bot.description ?? '' })
        else conflicted.push(bot.id)
      }
      instance.bots = accepted
      changed()
      return { status: 200, body: { accepted: accepted.length, conflicted } }
    }
    if (method === 'GET' && pathname === '/v1/directory') {
      return {
        status: 200,
        body: {
          instances: [...instances.values()].map(other => ({
            id: other.id, name: other.name, online: other.online, lastSeenAt: Date.now(),
            bots: other.bots, remoteControl: other.remoteControl, version: other.version,
          })),
        },
      }
    }
    if (method === 'POST' && pathname === '/v1/messages') {
      const message = body?.message
      const sendingBot = instance.bots.find(bot => bot.id === message?.from?.botId)
      if (sendingBot === undefined) return refused(400, `Bot ${message?.from?.botId} is not registered by your instance. Publish your bots before messaging.`)
      const holder = [...instances.values()].find(other => other.bots.some(bot => bot.id === message?.toBotId))
      if (holder === undefined) return refused(404, `No instance has published a bot with id ${message?.toBotId}.`)
      if (typeof message?.text !== 'string' || message.text === '') return refused(400, 'message.text is required.')
      // Files ride with the message, as the real relay stores them (D36); an old relay would drop the field.
      enqueue(holder.id, {
        id: message.id,
        from: { instanceId: instance.id, instanceName: instance.name, botId: sendingBot.id, botName: sendingBot.name },
        toBotId: message.toBotId,
        text: message.text,
        ...(Array.isArray(message.attachments) ? { attachments: message.attachments } : {}),
        sentAt: message.sentAt,
      })
      return { status: 202, body: { status: 'queued', targetInstanceId: holder.id, targetOnline: holder.online } }
    }
    if (method === 'POST' && pathname === '/v1/ack') {
      for (const id of body?.ids ?? []) {
        for (const queue of queues.values()) queue.delete(id)
        leasedUntil.delete(id)
      }
      return { status: 204 }
    }
    return refused(404, 'No such route.')
  }

  // Held open until something arrives for the instance, as the real one is.
  async function poll(req, res) {
    const token = bearer(req)
    requests.push({ method: 'GET', path: '/v1/poll', token })
    const instance = instanceByToken(token)
    if (instance === undefined) return send(res, 401, { error: 'The relay does not recognise this token.' })
    instance.online = true
    if (outage) {
      const answer = outage({ method: 'GET', path: '/v1/poll', token })
      if (answer) return send(res, answer.status, answer.body, answer.headers)
    }
    const wait = Number(new URL(req.url, 'http://relay').searchParams.get('wait') ?? 0)
    let batch = collect(instance.id)
    if (batch.length === 0 && wait > 0) {
      await new Promise((resolve) => {
        const waiter = { instanceId: instance.id, finish: undefined }
        waiters.add(waiter)
        waiter.finish = () => {
          clearTimeout(timer)
          waiters.delete(waiter)
          resolve()
        }
        const timer = setTimeout(waiter.finish, wait * 1000)
        res.once('close', waiter.finish)
      })
      if (res.destroyed) return undefined
      batch = collect(instance.id)
    }
    return send(res, 200, { messages: batch, directoryVersion })
  }

  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://relay').pathname
    const handled = req.method === 'GET' && path === '/v1/poll' ? poll(req, res) : route(req).then(answer => send(res, answer.status, answer.body, answer.headers))
    handled.catch(error => send(res, 500, { error: String(error?.message ?? error) }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    instances,
    queues,
    requests,
    set outage(value) { outage = value },
    /** Another instance, as if it had joined with a token of its own. */
    addInstance({ id, name = id, bots = [], token = `token-of-${id}-0123456789` }) {
      instances.set(id, { id, name, tokenHash: hash(token), bots: structuredClone(bots), online: false, remoteControl: false, version: '' })
      queues.set(id, new Map())
      changed()
    },
    /** A message for one of the tested instance's Bots, as another instance would send it. */
    offer({ toInstanceId, toBotId, text = 'hello', from = { instanceId: 'other', instanceName: 'Other', botId: 'x1', botName: 'X' }, id = randomUUID(), attachments }) {
      const message = { id, from, toBotId, text, ...(attachments === undefined ? {} : { attachments }), sentAt: Date.now() }
      enqueue(toInstanceId, message)
      return message
    },
    /** As if the relay's database had been wiped: the instance and its queue are gone. */
    forget(id) {
      instances.delete(id)
      queues.delete(id)
      changed()
    },
    pending(instanceId) {
      return [...(queues.get(instanceId)?.values() ?? [])]
    },
    count(method, path) {
      return requests.filter(request => request.method === method && request.path === path).length
    },
    async close() {
      for (const waiter of [...waiters]) waiter.finish()
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
    },
  }
}

function bearer(req) {
  return /^Bearer\s+(.+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? ''
}

async function readBody(req) {
  let text = ''
  for await (const chunk of req) text += chunk
  return text === '' ? undefined : JSON.parse(text)
}

function send(res, status, body, headers = {}) {
  if (body === undefined) {
    res.writeHead(status, headers)
    res.end()
    return
  }
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers })
  res.end(payload)
}
