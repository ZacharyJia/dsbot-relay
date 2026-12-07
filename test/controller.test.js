// The back end of the settings page: connecting with an admin token that is used once and
// kept nowhere, leaving, the relay's roster, and the route the page talks to.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createRelayController, Refused } from '../src/controller.js'
import { memoryIdentity } from '../src/identity.js'
import { RelayLink } from '../src/relay-link.js'
import { RELAY_ROUTE, answer, relayRoute } from '../src/route.js'
import { memorySettings } from '../src/settings.js'
import { startFakeRelay, TEST_ADMIN_TOKEN } from './fake-relay.js'
import { collectingLogger, delay, waitFor } from './helpers.js'

const BOTS = [{ id: 'chief', name: 'Chief', description: 'Lead' }]
const ENV = { DSBOT_RELAY_URL: undefined, DSBOT_RELAY_ADMIN_TOKEN: undefined }

/** A relay, the two stores and a controller whose links are real. */
async function setup(t, { relay: relayOptions = {}, pluginConfig = {}, env = {}, mayRun } = {}) {
  const relay = await startFakeRelay(relayOptions)
  t.after(() => relay.close())
  const settings = memorySettings()
  const identity = memoryIdentity()
  const logger = collectingLogger()
  const made = []
  const controller = createRelayController({
    pluginConfig,
    env: { ...ENV, ...env },
    settings,
    identity,
    mayRun: mayRun ?? (() => true),
    logger,
    // Short polls and short waits keep the tests quick.
    waitMs: 3_000,
    makeLink: (options, onChange) => {
      const link = new RelayLink({
        ...options,
        version: 'dsbot-relay/test',
        identity,
        localBots: async () => BOTS,
        onInbound: () => true,
        logger,
        longPollSeconds: 1,
        backoffBaseMs: 20,
        unauthorizedRetryMs: 60,
        pausedCheckMs: 20,
        onChange,
      })
      made.push(link)
      return link
    },
  })
  t.after(async () => {
    await controller.stop()
    for (const link of made) if (link.running) await link.stop()
  })
  return { controller, relay, settings, identity, logger, made }
}

/** A port with nothing listening on it. */
async function deadAddress() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return `http://127.0.0.1:${port}`
}

test('before anything is configured the page is told so, and nothing starts', async (t) => {
  const { controller, made } = await setup(t)
  controller.start()
  const status = controller.status()
  assert.equal(status.state, 'unconfigured')
  assert.equal(status.url, undefined)
  assert.equal(status.readOnly, false)
  assert.equal(status.adminTokenConfigured, false)
  assert.equal(status.registeredAt, undefined)
  assert.equal(made.length, 0)
})

test('the page connects with the relay address and an admin token, which is used once and kept nowhere', async (t) => {
  const { controller, relay, settings, identity } = await setup(t)
  const status = await controller.connect({ url: `${relay.url}/`, instanceName: 'Office Mac', adminToken: TEST_ADMIN_TOKEN })

  assert.equal(status.state, 'online')
  assert.equal(status.url, relay.url)
  assert.equal(status.instanceName, 'Office Mac')
  assert.equal(status.remoteInstances, 0)
  assert.equal(status.failure, undefined)
  // The page keeps the address and the name, and no token.
  assert.deepEqual(settings.load(), { url: relay.url, instanceName: 'Office Mac' })
  assert.equal(JSON.stringify(settings.load()).includes(TEST_ADMIN_TOKEN), false)
  // The instance keeps a token of its own, and the admin token is gone from memory.
  assert.equal(identity.load().url, relay.url)
  assert.equal(controller.link.adminToken, undefined)
  assert.equal(controller.link.pageToken, false)
  // The relay saw the admin token for the registration and for nothing else.
  assert.deepEqual(relay.requests.filter(request => request.token === TEST_ADMIN_TOKEN).map(request => request.path), ['/v1/register'])
  const instance = relay.instances.get(identity.load().instanceId)
  assert.equal(instance.name, 'Office Mac')
  assert.equal(instance.online, true)
  assert.deepEqual(instance.bots, BOTS)
})

test('what the page is told never holds a token', async (t) => {
  const { controller, relay, identity } = await setup(t)
  await controller.connect({ url: relay.url, adminToken: TEST_ADMIN_TOKEN })
  const shown = JSON.stringify(controller.status())
  assert.equal(shown.includes(TEST_ADMIN_TOKEN), false)
  assert.equal(shown.includes(identity.load().token), false)
})

test('without an admin token a first registration is refused before anything is asked of the relay', async (t) => {
  const { controller, relay, settings, made } = await setup(t)
  await assert.rejects(
    controller.connect({ url: relay.url }),
    error => error instanceof Refused && error.code === 'admin-token-required',
  )
  assert.equal(relay.requests.length, 0)
  assert.equal(made.length, 0)
  assert.deepEqual(settings.load(), {})
})

test('an address that is not a relay address is refused, and nothing is saved', async (t) => {
  const { controller, settings, made } = await setup(t)
  for (const url of ['ftp://relay.example.com', 'https://user:pass@relay.example.com', 'not a url', '']) {
    await assert.rejects(controller.connect({ url, adminToken: TEST_ADMIN_TOKEN }), error => error instanceof Refused && error.code === 'invalid-url')
  }
  assert.deepEqual(settings.load(), {})
  assert.equal(made.length, 0)
})

test('a wrong admin token is reported as that, and neither it nor the attempt is kept', async (t) => {
  const { controller, relay, settings, identity, made } = await setup(t)
  const status = await controller.connect({ url: relay.url, adminToken: 'not-the-admin-token' })

  assert.equal(status.state, 'unauthorized')
  assert.equal(status.failure.code, 'admin-token-rejected')
  assert.equal(status.url, relay.url)
  // One registration was tried, with what the page sent, and the relay was not asked again.
  assert.equal(relay.count('POST', '/v1/register'), 1)
  assert.equal(relay.requests.find(request => request.path === '/v1/register').token, 'not-the-admin-token')
  await delay(150)
  assert.equal(relay.count('POST', '/v1/register'), 1)
  const [link] = made
  assert.equal(link.running, false)
  assert.equal(link.adminToken, undefined)
  assert.equal(identity.load(), null)
  assert.equal(JSON.stringify([settings.load(), controller.status()]).includes('not-the-admin-token'), false)
})

test('an address where no relay answers is reported as unreachable', async (t) => {
  const { controller } = await setup(t)
  const url = await deadAddress()
  const status = await controller.connect({ url, adminToken: TEST_ADMIN_TOKEN })
  assert.equal(status.state, 'offline')
  assert.equal(status.failure.code, 'unreachable')
})

test('an address that answers but is not a relay is told apart from one that cannot be reached', async (t) => {
  const { controller, relay } = await setup(t)
  relay.outage = ({ method, path }) => (method === 'POST' && path === '/v1/register' ? { status: 404, body: { error: 'no such route' } } : null)
  const status = await controller.connect({ url: relay.url, adminToken: TEST_ADMIN_TOKEN })
  assert.equal(status.state, 'unauthorized')
  assert.equal(status.failure.code, 'no-relay')
})

test('leaving ends the registration: the next visit to that relay registers again, under a new id', async (t) => {
  const { controller, relay, settings, identity } = await setup(t)
  await controller.connect({ url: relay.url, instanceName: 'Laptop', adminToken: TEST_ADMIN_TOKEN })
  const first = identity.load().instanceId
  await controller.disconnect()

  // The relay let the instance go and forgot its token, so that token is worth nothing now.
  assert.equal(identity.load(), null)
  await assert.rejects(controller.connect({ url: relay.url }), error => error.code === 'admin-token-required')

  const status = await controller.connect({ url: relay.url, instanceName: 'Laptop', adminToken: TEST_ADMIN_TOKEN })
  assert.equal(status.state, 'online')
  assert.equal(status.instanceId !== first, true)
  assert.equal(relay.instances.has(first), false)
  assert.equal(relay.count('POST', '/v1/register'), 2)
  assert.equal(settings.load().url, relay.url)
})

test('a relay that already knows this instance is rejoined without a token', async (t) => {
  const { controller, relay, identity } = await setup(t)
  await controller.connect({ url: relay.url, adminToken: TEST_ADMIN_TOKEN })
  // As after a restart: the settings and the identity are there, and the page asks to connect again.
  const { instanceId, token } = identity.load()
  await controller.stop()
  relay.instances.get(instanceId).online = false

  const status = await controller.connect({ url: relay.url })
  assert.equal(status.state, 'online')
  assert.equal(relay.count('POST', '/v1/register'), 1)
  assert.equal(identity.load().token, token)
})

test('when the relay has forgotten the instance, the page is asked for the admin token again', async (t) => {
  const { controller, relay, identity } = await setup(t)
  await controller.connect({ url: relay.url, adminToken: TEST_ADMIN_TOKEN })
  relay.forget(identity.load().instanceId)

  // First the relay stops recognising the instance, then the registration that would fix it is found to need the token the page did not keep.
  const codes = []
  controller.onChange(current => codes.push(current.status.state === 'unauthorized' ? current.status.failure?.code : undefined))
  await waitFor(() => controller.status().failure?.code === 'admin-token-required', { label: 'the link did not report what is missing' })
  assert.equal(codes[0], 'token-unknown')
  assert.equal(relay.count('POST', '/v1/register'), 1)
})

test('disconnect leaves the relay and clears the settings', async (t) => {
  const { controller, relay, settings, identity } = await setup(t)
  await controller.connect({ url: relay.url, instanceName: 'Laptop', adminToken: TEST_ADMIN_TOKEN })
  const { instanceId, token } = identity.load()

  await controller.disconnect()
  const status = controller.status()
  assert.equal(status.state, 'unconfigured')
  assert.equal(status.url, undefined)
  assert.deepEqual(settings.load(), {})
  assert.equal(identity.load(), null)
  assert.equal(relay.instances.has(instanceId), false)
  // It left with its own token, not with the admin's.
  const leave = relay.requests.find(request => request.method === 'DELETE' && request.path === '/v1/me')
  assert.equal(leave.token, token)
  assert.equal(controller.link, undefined)
})

test('disconnect keeps the identity when the relay could not be asked', async (t) => {
  const { controller, relay, identity } = await setup(t)
  await controller.connect({ url: relay.url, adminToken: TEST_ADMIN_TOKEN })
  const { instanceId } = identity.load()
  // Nothing answers any more, as when the relay is down or the network is gone.
  relay.outage = () => ({ status: 503, body: { error: 'down' } })

  await controller.disconnect()
  // The instance is still on the relay, so its token is still worth something.
  assert.equal(identity.load().instanceId, instanceId)
  assert.equal(controller.status().state, 'unconfigured')
})

test('disconnect clears the settings even when the relay cannot be reached at all', async (t) => {
  const { controller, relay, settings, identity } = await setup(t)
  await controller.connect({ url: relay.url, adminToken: TEST_ADMIN_TOKEN })
  await relay.close()
  t.after(() => {})

  await controller.disconnect()
  assert.deepEqual(settings.load(), {})
  // The relay never confirmed, so the identity is kept.
  assert.notEqual(identity.load(), null)
})

test('what the settings page holds comes before the environment, until the page lets go', async (t) => {
  const relay = await startFakeRelay()
  t.after(() => relay.close())
  const other = await startFakeRelay()
  t.after(() => other.close())
  const { controller, settings } = await setup(t, { relay: {}, env: { DSBOT_RELAY_URL: relay.url, DSBOT_RELAY_ADMIN_TOKEN: TEST_ADMIN_TOKEN } })
  // The environment connects one relay by itself.
  controller.start()
  await waitFor(() => controller.status().state === 'online')
  assert.equal(controller.status().url, relay.url)
  assert.equal(controller.status().adminTokenConfigured, true)
  await controller.stop()

  // The page chooses another: that is the relay from then on, with the environment's token.
  const status = await controller.connect({ url: other.url, instanceName: 'Chosen' })
  assert.equal(status.state, 'online')
  assert.equal(status.url, other.url)
  assert.equal(settings.load().url, other.url)
  assert.equal(other.count('POST', '/v1/register'), 1)
  await controller.stop()
  controller.start()
  await waitFor(() => controller.status().state === 'online')
  assert.equal(controller.status().url, other.url)

  // Clearing the page's settings hands the relay back to the environment.
  await controller.disconnect()
  controller.start()
  await waitFor(() => controller.status().state === 'online')
  assert.equal(controller.status().url, relay.url)
})

test('the name the page typed is what the directory shows; an empty one is the default', async (t) => {
  const { controller, relay, identity, settings } = await setup(t)
  await controller.connect({ url: relay.url, instanceName: '  Two\nlines  ', adminToken: TEST_ADMIN_TOKEN })
  assert.equal(relay.instances.get(identity.load().instanceId).name, 'Two lines')
  // A new name reaches the relay with the next connection.
  const renamed = await controller.connect({ url: relay.url, instanceName: 'Renamed' })
  assert.equal(renamed.state, 'online')
  assert.equal(relay.instances.get(identity.load().instanceId).name, 'Renamed')
  assert.equal(relay.count('POST', '/v1/register'), 1)
  assert.deepEqual(settings.load(), { url: relay.url, instanceName: 'Renamed' })
})

test('the roster is the relay\'s whole directory, this instance included', async (t) => {
  const { controller, relay } = await setup(t)
  await assert.rejects(controller.directory(), error => error.code === 'not-connected')
  relay.addInstance({ id: 'office', name: 'Office Server', bots: [{ id: 'writer', name: 'Writer', description: 'Writes' }] })
  const status = await controller.connect({ url: relay.url, adminToken: TEST_ADMIN_TOKEN })

  const roster = await controller.directory()
  assert.equal(roster.selfId, status.instanceId)
  assert.deepEqual(roster.instances.map(instance => instance.id), ['office', status.instanceId])
  // The page's status lists the other instances' Bots.
  assert.deepEqual(status.remoteBots, [{
    instanceId: 'office', instanceName: 'Office Server', online: false, botId: 'writer', name: 'Writer', description: 'Writes',
  }])
  const before = relay.count('GET', '/v1/directory')
  await controller.directory({ refresh: true })
  assert.equal(relay.count('GET', '/v1/directory'), before + 1)
})

test('removing an instance takes the admin token each time, and the relay is asked with it', async (t) => {
  const { controller, relay, settings, identity } = await setup(t)
  relay.addInstance({ id: 'ghost', name: 'Ghost', bots: [{ id: 'spook', name: 'Spook', description: '' }] })
  await controller.connect({ url: relay.url, adminToken: TEST_ADMIN_TOKEN })

  await assert.rejects(controller.removeInstance({ id: 'ghost' }), error => error.code === 'admin-token-required')
  await assert.rejects(controller.removeInstance({ id: 'ghost', adminToken: 'wrong' }), error => error.code === 'admin-token-rejected')
  await assert.rejects(controller.removeInstance({ id: 'not an id!', adminToken: TEST_ADMIN_TOKEN }), error => error.code === 'bad-request')
  await assert.rejects(controller.removeInstance({ id: 'nobody', adminToken: TEST_ADMIN_TOKEN }), error => error.code === 'not-found')
  assert.equal(relay.instances.has('ghost'), true)

  await controller.removeInstance({ id: 'ghost', adminToken: TEST_ADMIN_TOKEN })
  assert.equal(relay.instances.has('ghost'), false)
  // The admin token went to the relay for those requests only, and rests nowhere else.
  assert.deepEqual(relay.requests.filter(request => request.token === TEST_ADMIN_TOKEN).map(request => request.path), ['/v1/register', '/v1/admin/instances/nobody', '/v1/admin/instances/ghost'])
  assert.equal(JSON.stringify([settings.load(), identity.load(), controller.status()]).includes(TEST_ADMIN_TOKEN), false)
})

test('a host that may not act for the team is shown the page but changes nothing', async (t) => {
  let readOnly = false
  const { controller, relay, made, settings } = await setup(t, { mayRun: () => !readOnly })
  readOnly = true
  assert.equal(controller.status().readOnly, true)
  await assert.rejects(controller.connect({ url: relay.url, adminToken: TEST_ADMIN_TOKEN }), error => error.code === 'read-only')
  controller.start()
  assert.equal(made.length, 0)
  assert.deepEqual(settings.load(), {})
  // Letting go is always allowed.
  await controller.disconnect()
})

test('switched off by the environment, the page\'s connect changes nothing and says why', async (t) => {
  const { controller, relay, made, settings } = await setup(t, { env: { DSBOT_RELAY_DISABLED: '1' } })
  const status = await controller.connect({ url: relay.url, adminToken: TEST_ADMIN_TOKEN })
  assert.equal(status.state, 'disabled')
  assert.equal(made.length, 0)
  assert.equal(settings.load().url, relay.url)
})

test('the route answers each request, and a refusal as a code the page can word', async () => {
  const controller = {
    status: async () => ({ state: 'online' }),
    connect: async (payload) => {
      if (payload.url === 'boom') throw new Error('a secret detail')
      throw new Refused('invalid-url', 'The relay address is not a valid URL.')
    },
  }
  assert.deepEqual(await answer(controller, { endpoint: 'status' }), { ok: true, value: { state: 'online' } })
  const refused = await answer(controller, { endpoint: 'connect', payload: { url: 'x' } })
  assert.deepEqual(refused, { ok: false, error: { code: 'invalid-url', message: 'The relay address is not a valid URL.' } })
  // What broke is for the log alone, and the page is told where the details are.
  const faults = []
  const failed = await answer(controller, { endpoint: 'connect', payload: { url: 'boom' } }, line => faults.push(line))
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'failed')
  assert.equal(JSON.stringify(failed).includes('secret detail'), false)
  assert.match(faults[0], /secret detail/)
  // A request that is not one of the page's, or that is not a request at all.
  assert.equal((await answer(controller, { endpoint: 'connect' })).ok, false)
  assert.equal((await answer(controller, undefined)).ok, false)
  // Nothing the page sends is read past the length each field may have, and no other field is read at all.
  const bounded = await answer({ connect: async payload => payload }, {
    endpoint: 'connect',
    payload: { url: 'x'.repeat(5000), adminToken: 't'.repeat(5000), instanceName: 'n'.repeat(500), id: 'i'.repeat(500), other: 'ignored', refresh: true },
  })
  assert.equal(bounded.value.url.length, 2000)
  assert.equal(bounded.value.adminToken.length, 1000)
  assert.equal(bounded.value.instanceName.length, 200)
  assert.equal(bounded.value.id.length, 128)
  assert.equal('other' in bounded.value, false)
  assert.equal(bounded.value.refresh, true)
  assert.deepEqual(await answer({ connect: async () => ({}) }, { endpoint: 'connect', payload: 'a string' }), { ok: true, value: {} })
})

test('the route is a Fetch route: JSON in, JSON out, and unreadable input is an empty request', async () => {
  const controller = { status: async () => ({ state: 'unconfigured' }) }
  const handle = relayRoute(controller)
  const response = await handle(new Request('http://app/api/dsbot-relay', { method: 'POST', body: JSON.stringify({ endpoint: 'status' }) }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { ok: true, value: { state: 'unconfigured' } })
  const broken = await handle(new Request('http://app/api/dsbot-relay', { method: 'POST', body: 'not json' }))
  assert.equal((await broken.json()).ok, false)
  assert.equal(RELAY_ROUTE, '/api/dsbot-relay')
})
