import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RelayApiError, RelayClient } from '../src/client.js'
import { memoryIdentity } from '../src/identity.js'
import { RelayLink, RelayRejected } from '../src/relay-link.js'
import { startFakeRelay, TEST_ADMIN_TOKEN } from './fake-relay.js'
import { collectingLogger, delay, online, waitFor } from './helpers.js'

const BASE = [
  { id: 'b1', name: 'Chief', description: 'Lead' },
  { id: 'b2', name: 'Scout', description: '' },
]

// A relay, an identity store and a link factory. Each test makes the links it needs.
async function setup(t, { relay: relayOptions = {}, link: linkOptions = {} } = {}) {
  const relay = await startFakeRelay(relayOptions)
  t.after(() => relay.close())
  const identity = memoryIdentity()
  const logger = collectingLogger()
  const inbound = []
  const bots = { list: structuredClone(BASE) }
  const make = (overrides = {}) => new RelayLink({
    url: relay.url,
    adminToken: TEST_ADMIN_TOKEN,
    instanceName: 'test-instance',
    version: 'dsbot-relay/test',
    identity,
    localBots: async () => bots.list,
    onInbound: async (message) => { inbound.push(message); return true },
    logger,
    // Short polls keep the tests quick; stop() ends a poll at once whatever their length.
    longPollSeconds: 1,
    backoffBaseMs: 20,
    unauthorizedRetryMs: 60,
    pausedCheckMs: 20,
    ...linkOptions,
    ...overrides,
  })
  return { relay, identity, logger, inbound, bots, make }
}

/** A relay with a link that is online on it. */
async function running(t, options, overrides) {
  const parts = await setup(t, options)
  const link = parts.make(overrides)
  link.start()
  await online(link)
  return { ...parts, link }
}

async function stop(...links) {
  for (const link of links) await link.stop()
}

test('joins with the admin token once, publishes the Bots and reads the directory', async (t) => {
  const { relay, identity, link } = await running(t)
  await stop(link)

  const saved = identity.load()
  assert.equal(saved.url, relay.url)
  assert.equal(saved.instanceId, link.instanceId)
  assert.ok(saved.token.length >= 16)
  assert.notEqual(saved.token, TEST_ADMIN_TOKEN)
  assert.equal(relay.count('POST', '/v1/register'), 1)
  // The admin token authorises that one request and is not used again.
  assert.deepEqual(relay.requests.filter(request => request.token === TEST_ADMIN_TOKEN).map(request => request.path), ['/v1/register'])
  const instance = relay.instances.get(saved.instanceId)
  assert.equal(instance.name, 'test-instance')
  assert.equal(instance.version, 'dsbot-relay/test')
  assert.deepEqual(instance.bots, BASE)
})

test('a stored token is used again: nothing is registered a second time', async (t) => {
  const { relay, make } = await setup(t)
  const first = make({ instanceId: 'laptop' })
  first.start()
  await online(first)
  const token = relay.requests.find(request => request.path === '/v1/poll').token
  await first.stop()

  // Without an admin token this time: the stored token is all it needs.
  const again = make({ instanceId: 'laptop', adminToken: undefined })
  again.start()
  await online(again)
  assert.equal(again.instanceId, 'laptop')
  assert.equal(relay.count('POST', '/v1/register'), 1)
  assert.ok(relay.requests.filter(request => request.path === '/v1/poll').some(request => request.token === token))
  await again.stop()
})

test('a token from the configuration is presented as it is, without a registration', async (t) => {
  const { relay, make } = await setup(t)
  const fixed = 'fixed-instance-token-0123456789'
  relay.addInstance({ id: 'laptop', token: fixed, bots: [] })
  const link = make({ token: fixed, adminToken: undefined, identity: memoryIdentity() })
  link.start()
  await online(link)
  assert.equal(link.instanceId, 'laptop')
  assert.equal(relay.count('POST', '/v1/register'), 0)
  await link.stop()
})

test('a token from the configuration that the relay no longer knows is reported, not replaced', async (t) => {
  const { relay, make } = await setup(t)
  const link = make({ token: 'a-token-the-relay-forgot-01' })
  link.start()
  await waitFor(() => link.status.state === 'unauthorized')
  assert.match(link.status.lastError, /does not know the instance token from the configuration/)
  assert.equal(relay.count('POST', '/v1/register'), 0)
  await link.stop()
})

test('without a token and without the admin token it says what is missing and stays off the relay', async (t) => {
  const { relay, make, logger } = await setup(t)
  const link = make({ adminToken: undefined })
  link.start()
  await waitFor(() => link.status.state === 'unauthorized')
  assert.match(link.status.lastError, /DSBOT_RELAY_ADMIN_TOKEN/)
  assert.equal(relay.requests.length, 0)
  await stop(link)
})

test('registers again, under the same id, when the relay no longer knows the stored token', async (t) => {
  const { relay, identity, make } = await setup(t)
  const first = make({ instanceId: 'laptop' })
  first.start()
  await online(first)
  await first.stop()
  const old = identity.load().token
  relay.forget('laptop')

  const again = make({ instanceId: 'laptop' })
  again.start()
  await online(again)
  assert.equal(again.instanceId, 'laptop')
  assert.equal(relay.count('POST', '/v1/register'), 2)
  // It showed the token the relay used to know, which is what lets an instance take its own seat back.
  assert.equal(relay.requests.filter(request => request.path === '/v1/register').at(-1).body.previousToken, old)
  assert.notEqual(identity.load().token, old)
  await again.stop()
})

test('a relay that forgets the instance while it is connected is rejoined without help', async (t) => {
  const { relay, link, logger } = await running(t)
  relay.forget(link.instanceId)
  await waitFor(() => relay.count('POST', '/v1/register') === 2)
  await waitFor(() => link.status.state === 'online')
  assert.equal(relay.count('POST', '/v1/register'), 2)
  assert.ok(logger.lines.some(line => /no longer recognises/.test(line)))
  assert.deepEqual(relay.instances.get(link.instanceId).bots, BASE)
  await stop(link)
})

test('a relay that fails is retried with a growing wait, and left alone once it answers', async (t) => {
  const { relay, link, logger } = await running(t)
  relay.outage = () => ({ status: 500, body: { error: 'boom' } })
  await waitFor(() => link.status.state === 'offline')
  assert.match(link.status.lastError, /500/)
  relay.outage = null
  await waitFor(() => link.status.state === 'online')
  assert.equal(link.status.lastError, undefined)
  assert.ok(logger.lines.some(line => /relay trouble \(the relay answered 500: boom\); retrying/.test(line)))
  // The token it had still works: nothing was registered again.
  assert.equal(relay.count('POST', '/v1/register'), 1)
  await stop(link)
})

test('a refusal to register is reported as the relay put it', async (t) => {
  const { relay, make } = await setup(t)
  relay.addInstance({ id: 'taken', bots: [{ id: 'x1', name: 'X' }] })
  const link = make({ instanceId: 'taken' })
  link.start()
  await waitFor(() => link.status.state === 'unauthorized')
  assert.match(link.status.lastError, /refused to register this instance: .*already registered/)
  await stop(link)
})

test('delivers what the poll brings and acknowledges it', async (t) => {
  const { relay, inbound, link } = await running(t)
  relay.offer({ toInstanceId: link.instanceId, toBotId: 'b1', text: 'is the report ready?' })
  await waitFor(() => inbound.length === 1)
  assert.equal(inbound[0].text, 'is the report ready?')
  await waitFor(() => relay.pending(link.instanceId).length === 0)
  assert.equal(relay.count('POST', '/v1/ack'), 1)
  await stop(link)
})

test('a message the handler could not take is left for the next offer', async (t) => {
  let attempts = 0
  const inbound = []
  const { relay, link, logger } = await running(t, { relay: { leaseMs: 40 } }, {
    onInbound: async (message) => {
      attempts++
      inbound.push(message)
      if (attempts === 1) throw new Error('the Bot\'s chat would not take it')
      return true
    },
  })
  relay.offer({ toInstanceId: link.instanceId, toBotId: 'b1' })
  await waitFor(() => inbound.length >= 2)
  await waitFor(() => relay.pending(link.instanceId).length === 0)
  assert.equal(inbound[0].id, inbound[1].id)
  assert.ok(logger.lines.some(line => /was not accepted/.test(line)))
  await stop(link)
})

test('a message the handler keeps is not acknowledged, so the relay offers it again', async (t) => {
  const kept = []
  const { relay, link } = await running(t, { relay: { leaseMs: 40 } }, {
    onInbound: async (message) => { kept.push(message); return false },
  })
  relay.offer({ toInstanceId: link.instanceId, toBotId: 'b1' })
  await waitFor(() => kept.length >= 2)
  assert.equal(relay.count('POST', '/v1/ack'), 0)
  assert.equal(relay.pending(link.instanceId).length, 1)
  // The message is still there, and still offered.
  await stop(link)
})

test('a malformed message that has an id is taken and dropped; one without an id is ignored', async (t) => {
  const { relay, inbound, link } = await running(t)
  relay.queues.get(link.instanceId).set('bad', { id: 'bad', text: 5 })
  relay.queues.get(link.instanceId).set('nameless', { text: 5 })
  await waitFor(() => relay.count('POST', '/v1/ack') === 1)
  assert.deepEqual(relay.requests.filter(request => request.path === '/v1/ack').at(-1).body, { ids: ['bad'] })
  assert.equal(inbound.length, 0)
  await stop(link)
})

test('sends a message as the calling Bot, and the relay queues it for the instance that holds the recipient', async (t) => {
  const { relay, link } = await running(t)
  relay.addInstance({ id: 'other', name: 'Other', bots: [{ id: 'x1', name: 'X', description: '' }] })
  const result = await link.send({ toBotId: 'x1', text: 'hello there', from: { botId: 'b1', botName: 'Chief' } })
  assert.deepEqual(result, { status: 'queued', targetInstanceId: 'other', targetOnline: false })
  const [message] = relay.pending('other')
  assert.equal(message.text, 'hello there')
  assert.deepEqual(message.from, { instanceId: link.instanceId, instanceName: 'test-instance', botId: 'b1', botName: 'Chief' })
  await stop(link)
})

test('sending is refused while the relay is not reached', async (t) => {
  const { relay, make } = await setup(t)
  const link = make()
  await assert.rejects(link.send({ toBotId: 'x1', text: 'hi', from: { botId: 'b1', botName: 'Chief' } }), /not connected/)
  assert.equal(relay.requests.length, 0)
})

test('a rate limit is passed on with the seconds the relay named', async (t) => {
  const { relay, link } = await running(t)
  relay.addInstance({ id: 'other', bots: [{ id: 'x1', name: 'X' }] })
  relay.outage = ({ path }) => path === '/v1/messages' ? { status: 429, body: { error: 'This bot is sending messages too quickly.' }, headers: { 'Retry-After': '7' } } : undefined
  await assert.rejects(
    link.send({ toBotId: 'x1', text: 'hi', from: { botId: 'b1', botName: 'Chief' } }),
    error => error instanceof RelayApiError && error.status === 429 && error.retryAfter === 7,
  )
  await stop(link)
})

test('publishes a change of the Bots shortly after it is asked to', async (t) => {
  const { relay, bots, link } = await running(t)
  bots.list = [...BASE, { id: 'b3', name: 'New', description: '' }]
  link.requestSync()
  await waitFor(() => relay.instances.get(link.instanceId).bots.length === 3)
  const published = relay.count('PUT', '/v1/me/bots')
  // Nothing changed, so nothing is sent.
  link.requestSync()
  await delay(400)
  assert.equal(relay.count('PUT', '/v1/me/bots'), published)
  await stop(link)
})

test('publishes no more Bots than the relay takes, and says which it left out', async (t) => {
  const many = Array.from({ length: 101 }, (_, at) => ({ id: `bot-${at}`, name: `Bot ${at}`, description: '' }))
  const { relay, bots, link, logger } = await running(t)
  bots.list = many
  link.requestSync()
  await waitFor(() => relay.instances.get(link.instanceId).bots.length === 100)
  assert.ok(logger.lines.some(line => /101 Bots exceed the 100/.test(line)))
  await stop(link)
})

test('a bot id another instance owns is refused by the relay and named in the log', async (t) => {
  const { relay, make, logger } = await setup(t)
  relay.addInstance({ id: 'other', bots: [{ id: 'b1', name: 'Their Chief' }] })
  const link = make()
  link.start()
  await online(link)
  await waitFor(() => logger.lines.some(line => /refused 1 bot id\(s\) published elsewhere: b1/.test(line)))
  assert.deepEqual(relay.instances.get(link.instanceId).bots, BASE.slice(1))
  await stop(link)
})

test('says goodbye when stopped, so the relay shows the instance offline at once', async (t) => {
  const { relay, link } = await running(t)
  assert.equal(relay.instances.get(link.instanceId).online, true)
  await link.stop()
  assert.equal(link.status.state, 'stopped')
  assert.equal(relay.instances.get(link.instanceId).online, false)
})

test('lets go of the relay while it may not run, and rejoins when it may', async (t) => {
  let may = true
  const { relay, link } = await running(t, {}, { canRun: () => may })
  const id = link.instanceId
  may = false
  await waitFor(() => link.status.state === 'paused')
  assert.equal(relay.instances.get(id).online, false)
  // Nothing is taken meanwhile: the message waits on the relay.
  relay.offer({ toInstanceId: id, toBotId: 'b1', text: 'held' })
  await delay(150)
  assert.equal(relay.pending(id).length, 1)
  assert.equal(relay.count('POST', '/v1/ack'), 0)
  may = true
  await waitFor(() => relay.pending(id).length === 0)
  assert.equal(link.status.state, 'online')
  await stop(link)
})

test('a relay that is swapped for another is left before the new one is joined', async (t) => {
  const old = await startFakeRelay()
  t.after(() => old.close())
  const { relay, identity, make } = await setup(t)
  // The identity was made for the old relay.
  const first = make({ url: old.url, instanceId: 'laptop' })
  first.start()
  await online(first)
  await stop(first)
  assert.equal(identity.load().url, old.url)

  const moved = make({ instanceId: 'laptop' })
  moved.start()
  await online(moved)
  assert.ok(old.requests.some(request => request.method === 'DELETE' && request.path === '/v1/me'))
  assert.equal(old.instances.has('laptop'), false)
  assert.equal(relay.instances.get('laptop').name, 'test-instance')
  assert.equal(identity.load().url, relay.url)
  assert.equal(moved.instanceId, 'laptop')
  await stop(moved)
})

test('readDirectory reads again when forced, and hands out what was read', async (t) => {
  const { relay, link } = await running(t)
  const before = relay.count('GET', '/v1/directory')
  // A copy younger than a couple of seconds is returned as it is.
  await link.readDirectory()
  assert.equal(relay.count('GET', '/v1/directory'), before)
  const fresh = await link.readDirectory(true)
  assert.equal(relay.count('GET', '/v1/directory'), before + 1)
  assert.deepEqual(fresh.instances.map(instance => instance.id), [link.instanceId])
  assert.equal(link.cachedDirectory(), fresh)
  await stop(link)
})

test('the client puts the token in the header and reads the relay\'s refusal as it wrote it', async (t) => {
  const relay = await startFakeRelay()
  t.after(() => relay.close())
  const stranger = new RelayClient({ baseUrl: relay.url, token: 'not-a-known-token-0123456789' })
  await assert.rejects(stranger.me(), error => error instanceof RelayApiError && error.status === 401 && /does not recognise/.test(error.message))
  await assert.rejects(new RelayClient({ baseUrl: relay.url, token: 'wrong-admin-token' }).register('a', 'A', 'a-token-long-enough-00'), error => error.status === 403)
  const health = await new RelayClient({ baseUrl: relay.url, token: '' }).health()
  assert.equal(health.ok, true)
})

test('a relay that forgets the instance right after registering it is not asked again at once', async (t) => {
  const { relay, make } = await setup(t)
  const link = make({ instanceId: 'laptop', unauthorizedRetryMs: 10_000 })
  link.start()
  await online(link)
  // Lost once: that is a wiped database, and it simply registers again.
  relay.forget('laptop')
  await waitFor(() => relay.count('POST', '/v1/register') === 2)
  await online(link)
  // Lost again within a minute: waiting beats hammering the relay's registration route.
  relay.forget('laptop')
  await waitFor(() => /Waiting before trying again/.test(link.status.lastError ?? ''))
  assert.equal(link.status.state, 'unauthorized')
  await delay(100)
  assert.equal(relay.count('POST', '/v1/register'), 2)
  await link.stop()
})

test('a relay that keeps refusing a new connection is waited for, not hammered', async (t) => {
  const { relay, make } = await setup(t)
  // It knows the token, then refuses the first thing asked of the instance after that.
  relay.outage = ({ path }) => path === '/v1/me/bots' ? { status: 401, body: { error: 'The relay does not recognise this token.' } } : undefined
  const link = make()
  link.start()
  await waitFor(() => link.status.state === 'unauthorized')
  const asked = relay.count('GET', '/v1/me')
  await delay(300)
  // Rejoined at once, it would have asked a hundred times by now; waiting, it asked a handful.
  assert.ok(relay.count('GET', '/v1/me') - asked < 12, `the relay was asked ${relay.count('GET', '/v1/me') - asked} times in 300ms`)
  assert.equal(link.status.state, 'unauthorized')
  await stop(link)
})


test('a message carries files through the relay in the wire shape', async (t) => {
  const { relay, link } = await running(t)
  relay.addInstance({ id: 'office', name: 'Office Server', bots: [{ id: 'writer', name: 'Writer', description: 'Writes' }] })
  await link.readDirectory(true)
  const attachment = { name: 'note.txt', mimeType: 'text/plain', size: 5, data: Buffer.from('hello').toString('base64') }
  await link.send({ toBotId: 'writer', text: 'Here.', from: { botId: 'b1', botName: 'Chief' }, attachments: [attachment] })
  const [message] = relay.pending('office')
  assert.equal(message.text, 'Here.')
  assert.deepEqual(message.attachments, [attachment])
  // Without files, the field is absent, as it is for an instance from before files.
  await link.send({ toBotId: 'writer', text: 'No files.', from: { botId: 'b1', botName: 'Chief' } })
  assert.equal('attachments' in relay.pending('office')[1], false)
  await stop(link)
})

test('ack confirms messages delivered outside the active poll loop', async (t) => {
  const seen = []
  const { relay, link } = await running(t, {}, { onInbound: (message) => { seen.push(message); return false } })
  const offered = relay.offer({ toInstanceId: link.instanceId, toBotId: 'b1', text: 'held for approval' })
  await waitFor(() => seen.length === 1)
  assert.equal(relay.pending(link.instanceId).length, 1)
  await link.ack([])
  assert.equal(relay.count('POST', '/v1/ack'), 0)
  await link.ack([offered.id])
  assert.equal(relay.count('POST', '/v1/ack'), 1)
  assert.equal(relay.pending(link.instanceId).length, 0)
  await stop(link)
  // After stopping, ack is a safe no-op.
  await link.ack(['ignored'])
  assert.equal(relay.count('POST', '/v1/ack'), 1)
})
