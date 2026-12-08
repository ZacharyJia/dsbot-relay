// The relay server on its own: what it answers, what it keeps, and how an instance's own
// client (src/relay-link.js) gets on with it.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { memoryIdentity } from '../src/identity.js'
import { RelayLink } from '../src/relay-link.js'
import { startRelay } from '../relay/server.js'
import { delay, waitFor } from './helpers.js'

const ADMIN = 'admin-token-for-the-tests-01'
const tokenOf = name => `${name}-instance-token-0123456789`

/** A relay on a free port, with a data file of its own. */
async function start(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsbot-relay-server-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const relay = await startRelay({
    host: '127.0.0.1',
    port: 0,
    adminToken: ADMIN,
    dataFile: join(dir, 'relay.json'),
    log: () => {},
    ...options,
  })
  t.after(() => relay.close())
  return { relay, dir, url: relay.url }
}

async function call(url, method, path, { token, body } = {}) {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: {
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text === '' ? undefined : JSON.parse(text), headers: response.headers }
}

async function joinInstance(url, { id, name = id, token = tokenOf(id), previousToken } = {}) {
  const answer = await call(url, 'POST', '/v1/register', {
    token: ADMIN,
    body: { instanceId: id, name, token, ...(previousToken === undefined ? {} : { previousToken }) },
  })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  return { id, token, name }
}

const publish = (url, instance, bots) => call(url, 'PUT', '/v1/me/bots', { token: instance.token, body: { bots } })

test('the health route says what this is, without a token', async (t) => {
  const { url } = await start(t)
  const answer = await call(url, 'GET', '/v1/health')
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body, { ok: true, service: 'dsbot-relay', protocol: 1 })
  assert.equal(answer.headers.get('cache-control'), 'no-store')
})

test('an instance registers with the admin token and is known by its own token from then on', async (t) => {
  const { url } = await start(t)
  assert.equal((await call(url, 'POST', '/v1/register', { token: 'not-the-admin-token-01', body: { instanceId: 'a', name: 'A', token: tokenOf('a') } })).status, 403)
  const instance = await joinInstance(url, { id: 'a', name: 'Office Mac' })

  assert.equal((await call(url, 'GET', '/v1/me')).status, 401)
  assert.equal((await call(url, 'GET', '/v1/me', { token: 'some-other-token-0123456789' })).status, 401)
  const me = await call(url, 'GET', '/v1/me', { token: instance.token })
  assert.equal(me.status, 200)
  assert.deepEqual(me.body, { id: 'a', name: 'Office Mac', remoteControl: false, version: '' })

  // The name and version an instance reports are what the directory shows.
  assert.equal((await call(url, 'PATCH', '/v1/me/profile', { token: instance.token, body: { name: 'Laptop', version: 'dsbot-relay/0.2.0' } })).status, 204)
  const directory = await call(url, 'GET', '/v1/directory', { token: instance.token })
  assert.equal(directory.body.instances[0].name, 'Laptop')
  assert.equal(directory.body.instances[0].version, 'dsbot-relay/0.2.0')
})

test('an id already taken needs the token it was registered with', async (t) => {
  const { url } = await start(t)
  const first = await joinInstance(url, { id: 'a', token: tokenOf('a') })
  const taken = await call(url, 'POST', '/v1/register', { token: ADMIN, body: { instanceId: 'a', name: 'Impostor', token: tokenOf('b') } })
  assert.equal(taken.status, 409)
  assert.match(taken.body.error, /already registered/)

  // Showing the current token lets the same instance take its seat back, under a new secret.
  const again = await joinInstance(url, { id: 'a', name: 'Back', token: tokenOf('c'), previousToken: first.token })
  assert.equal((await call(url, 'GET', '/v1/me', { token: first.token })).status, 401)
  const me = await call(url, 'GET', '/v1/me', { token: again.token })
  assert.equal(me.body.name, 'Back')
})

test('an instance publishes its Bots; an id another instance published first stays with it', async (t) => {
  const { url } = await start(t)
  const a = await joinInstance(url, { id: 'a' })
  const b = await joinInstance(url, { id: 'b' })
  const listed = await publish(url, a, [
    { id: 'writer', name: 'Writer', description: 'Writes' },
    { id: 'scout', name: 'Scout' },
  ])
  assert.deepEqual(listed.body, { accepted: 2, conflicted: [] })
  const clash = await publish(url, b, [{ id: 'writer', name: 'Other Writer' }, { id: 'alice', name: 'Alice' }])
  assert.deepEqual(clash.body, { accepted: 1, conflicted: ['writer'] })
  const directory = await call(url, 'GET', '/v1/directory', { token: a.token })
  const byId = Object.fromEntries(directory.body.instances.map(instance => [instance.id, instance]))
  assert.deepEqual(byId.a.bots.map(bot => bot.id), ['writer', 'scout'])
  assert.deepEqual(byId.b.bots.map(bot => bot.id), ['alice'])
})

test('a message waits for its instance, is leased once, and is dropped when acknowledged', async (t) => {
  const { url } = await start(t)
  const a = await joinInstance(url, { id: 'a', name: 'Home' })
  const b = await joinInstance(url, { id: 'b', name: 'Office' })
  await publish(url, a, [{ id: 'chief', name: 'Chief' }])
  await publish(url, b, [{ id: 'writer', name: 'Writer' }])

  const sent = await call(url, 'POST', '/v1/messages', {
    token: a.token,
    body: { message: { id: 'm1', from: { botId: 'chief' }, toBotId: 'writer', text: 'Is it ready?' } },
  })
  assert.equal(sent.status, 202)
  assert.deepEqual(sent.body, { status: 'queued', targetInstanceId: 'b', targetOnline: true })

  const first = await call(url, 'GET', '/v1/poll?wait=0', { token: b.token })
  assert.equal(first.status, 200)
  assert.equal(first.body.messages.length, 1)
  assert.deepEqual(first.body.messages[0], {
    id: 'm1',
    from: { instanceId: 'a', instanceName: 'Home', botId: 'chief', botName: 'Chief' },
    toBotId: 'writer',
    text: 'Is it ready?',
    sentAt: first.body.messages[0].sentAt,
  })
  assert.ok(Number.isInteger(first.body.directoryVersion))
  // The same message is leased to this instance and is not handed out again meanwhile.
  assert.deepEqual((await call(url, 'GET', '/v1/poll?wait=0', { token: b.token })).body.messages, [])

  assert.equal((await call(url, 'POST', '/v1/ack', { token: b.token, body: { ids: ['m1'] } })).status, 204)
  assert.deepEqual((await call(url, 'GET', '/v1/poll?wait=0', { token: b.token })).body.messages, [])
})

test('a message may carry files, and they come back exactly as they went in', async (t) => {
  const { url } = await start(t)
  const a = await joinInstance(url, { id: 'a' })
  const b = await joinInstance(url, { id: 'b' })
  await publish(url, a, [{ id: 'chief', name: 'Chief' }])
  await publish(url, b, [{ id: 'writer', name: 'Writer' }])
  const attachment = { name: 'note.txt', mimeType: 'text/plain', size: 5, data: Buffer.from('hello').toString('base64') }
  const sent = await call(url, 'POST', '/v1/messages', {
    token: a.token,
    body: { message: { id: 'm2', from: { botId: 'chief' }, toBotId: 'writer', text: 'Here.', attachments: [attachment] } },
  })
  assert.equal(sent.status, 202)
  const [message] = (await call(url, 'GET', '/v1/poll?wait=0', { token: b.token })).body.messages
  assert.deepEqual(message.attachments, [attachment])
})

test('a message the relay cannot pass on is refused before it is queued', async (t) => {
  const { url } = await start(t)
  const a = await joinInstance(url, { id: 'a' })
  const b = await joinInstance(url, { id: 'b' })
  await publish(url, a, [{ id: 'chief', name: 'Chief' }])
  await publish(url, b, [{ id: 'writer', name: 'Writer' }])
  const send = (message) => call(url, 'POST', '/v1/messages', { token: a.token, body: { message: { from: { botId: 'chief' }, ...message } } })

  assert.match((await send({ id: 'x1', toBotId: 'writer', text: '' })).body.error, /message\.text is required/)
  assert.match((await send({ id: 'x2', toBotId: 'writer', text: 'x'.repeat(32_001) })).body.error, /longer than 32000/)
  assert.equal((await send({ id: 'x3', toBotId: 'nobody', text: 'hi' })).status, 404)
  assert.match((await send({ id: 'x4', toBotId: 'writer', text: 'hi', from: { botId: 'ghost' } })).body.error, /not registered by your instance/)
  const wrongSize = { name: 'a.txt', mimeType: 'text/plain', size: 4, data: Buffer.from('hello').toString('base64') }
  assert.match((await send({ id: 'x5', toBotId: 'writer', text: 'hi', attachments: [wrongSize] })).body.error, /attachment is malformed/)
  const many = Array.from({ length: 5 }, (_, i) => ({ name: `${i}.txt`, mimeType: 'text/plain', size: 1, data: 'eA==' }))
  assert.match((await send({ id: 'x6', toBotId: 'writer', text: 'hi', attachments: many })).body.error, /at most 4 files/)
  // None of them was queued.
  assert.deepEqual((await call(url, 'GET', '/v1/poll?wait=0', { token: b.token })).body.messages, [])
})

test('a poll waits for a message and comes back as soon as one arrives', async (t) => {
  const { url } = await start(t)
  const a = await joinInstance(url, { id: 'a' })
  const b = await joinInstance(url, { id: 'b' })
  await publish(url, a, [{ id: 'chief', name: 'Chief' }])
  await publish(url, b, [{ id: 'writer', name: 'Writer' }])

  const startedAt = Date.now()
  const polling = call(url, 'GET', '/v1/poll?wait=5', { token: b.token })
  await delay(120)
  await call(url, 'POST', '/v1/messages', { token: a.token, body: { message: { id: 'm3', from: { botId: 'chief' }, toBotId: 'writer', text: 'Now.' } } })
  const answer = await polling
  assert.equal(answer.body.messages[0].id, 'm3')
  assert.ok(Date.now() - startedAt < 4_000, 'the poll did not come back when the message arrived')
})

test('pausing shows the instance offline at once; deleting it takes its Bots and queue along', async (t) => {
  const { url } = await start(t)
  const a = await joinInstance(url, { id: 'a', name: 'Home' })
  const b = await joinInstance(url, { id: 'b', name: 'Office' })
  await publish(url, a, [{ id: 'chief', name: 'Chief' }])
  const online = (await call(url, 'GET', '/v1/directory', { token: b.token })).body.instances.find(instance => instance.id === 'a')
  assert.equal(online.online, true)

  // Saying goodbye takes it offline at once; asking the relay anything else does not undo that.
  assert.equal((await call(url, 'POST', '/v1/me/pause', { token: a.token })).status, 204)
  assert.equal((await call(url, 'GET', '/v1/directory', { token: b.token })).body.instances.find(instance => instance.id === 'a').online, false)
  // Polling again is what brings it back.
  await call(url, 'GET', '/v1/poll?wait=0', { token: a.token })
  assert.equal((await call(url, 'GET', '/v1/directory', { token: b.token })).body.instances.find(instance => instance.id === 'a').online, true)

  assert.equal((await call(url, 'DELETE', '/v1/me', { token: a.token })).status, 204)
  assert.equal((await call(url, 'GET', '/v1/me', { token: a.token })).status, 401)
  const left = (await call(url, 'GET', '/v1/directory', { token: b.token })).body.instances
  assert.deepEqual(left.map(instance => instance.id), ['b'])
})

test('the admin token lists every instance and removes a stale one', async (t) => {
  const { url } = await start(t)
  const a = await joinInstance(url, { id: 'a', name: 'Home' })
  const ghost = await joinInstance(url, { id: 'ghost', name: 'Old Laptop' })
  void ghost

  assert.equal((await call(url, 'GET', '/v1/admin/instances', { token: a.token })).status, 403)
  assert.equal((await call(url, 'GET', '/v1/admin/instances', { token: 'not-the-admin-token-01' })).status, 403)
  const roster = await call(url, 'GET', '/v1/admin/instances', { token: ADMIN })
  assert.deepEqual(roster.body.instances.map(instance => instance.id).sort(), ['a', 'ghost'])

  assert.equal((await call(url, 'DELETE', '/v1/admin/instances/ghost', { token: ADMIN })).status, 204)
  assert.equal((await call(url, 'DELETE', '/v1/admin/instances/ghost', { token: ADMIN })).status, 404)
  assert.deepEqual((await call(url, 'GET', '/v1/admin/instances', { token: ADMIN })).body.instances.map(instance => instance.id), ['a'])
})

test('one instance cannot drown the relay: its messages are rate limited', async (t) => {
  const { url } = await start(t, { limits: { perInstancePerMinute: 2 } })
  const a = await joinInstance(url, { id: 'a' })
  const b = await joinInstance(url, { id: 'b' })
  await publish(url, a, [{ id: 'chief', name: 'Chief' }])
  await publish(url, b, [{ id: 'writer', name: 'Writer' }])
  const send = id => call(url, 'POST', '/v1/messages', { token: a.token, body: { message: { id, from: { botId: 'chief' }, toBotId: 'writer', text: 'hi' } } })
  assert.equal((await send('r1')).status, 202)
  assert.equal((await send('r2')).status, 202)
  const limited = await send('r3')
  assert.equal(limited.status, 429)
  assert.match(limited.body.error, /too quickly/)
  assert.ok(Number(limited.headers.get('retry-after')) > 0)
})

test('a restart keeps the roster and the queue', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsbot-relay-restart-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const file = join(dir, 'relay.json')
  const options = { host: '127.0.0.1', port: 0, adminToken: ADMIN, dataFile: file, log: () => {} }
  const first = await startRelay(options)
  const a = await joinInstance(first.url, { id: 'a' })
  const b = await joinInstance(first.url, { id: 'b' })
  await publish(first.url, a, [{ id: 'chief', name: 'Chief' }])
  await publish(first.url, b, [{ id: 'writer', name: 'Writer' }])
  await call(first.url, 'POST', '/v1/messages', { token: a.token, body: { message: { id: 'kept', from: { botId: 'chief' }, toBotId: 'writer', text: 'After the restart.' } } })
  await first.close()

  const second = await startRelay(options)
  t.after(() => second.close())
  // The instance's own token still works, and the message that waited is still there.
  assert.equal((await call(second.url, 'GET', '/v1/me', { token: b.token })).status, 200)
  const directory = await call(second.url, 'GET', '/v1/directory', { token: b.token })
  assert.deepEqual(directory.body.instances.map(instance => instance.id).sort(), ['a', 'b'])
  const polled = await call(second.url, 'GET', '/v1/poll?wait=0', { token: b.token })
  assert.deepEqual(polled.body.messages.map(message => message.id), ['kept'])
})

test('the plugin\'s own client joins this relay and the two ends exchange a message', async (t) => {
  const { url } = await start(t)
  const logger = { info() {}, warn() {}, error() {}, debug() {} }
  const inbound = []
  const linkOf = (name, bots) => {
    const link = new RelayLink({
      url,
      adminToken: ADMIN,
      instanceName: name,
      version: 'dsbot-relay/test',
      identity: memoryIdentity(),
      localBots: async () => bots,
      onInbound: async (message) => { inbound.push(message); return true },
      logger,
      longPollSeconds: 1,
      backoffBaseMs: 20,
      unauthorizedRetryMs: 60,
      pausedCheckMs: 20,
    })
    link.start()
    return link
  }
  const home = linkOf('Home', [{ id: 'chief', name: 'Chief', description: '' }])
  const office = linkOf('Office', [{ id: 'writer', name: 'Writer', description: '' }])
  t.after(async () => {
    await home.stop()
    await office.stop()
  })
  await waitFor(() => home.status.state === 'online' && office.status.state === 'online', { label: 'the two instances did not join' })
  await waitFor(async () => (await office.readDirectory(true)).instances.some(instance => instance.bots.some(bot => bot.id === 'chief')), { label: 'the directory did not show the other instance' })

  await home.send({ toBotId: 'writer', text: 'Across the relay.', from: { botId: 'chief', botName: 'Chief' } })
  await waitFor(() => inbound.length === 1, { label: 'the message was not delivered' })
  assert.equal(inbound[0].text, 'Across the relay.')
  assert.equal(inbound[0].from.botName, 'Chief')
  await waitFor(() => office.cachedDirectory() !== null)
  assert.equal(home.status.state, 'online')
})
