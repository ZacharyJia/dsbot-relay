import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as entry from '../plugin.js'
import { PLUGIN_ID, PROFILE_VERSION, SYSTEM_PROMPT, mountRelay } from '../src/plugin.js'
import { APPROVAL_TOOL_NAME, INBOX_KIND, approvalCopy, fallbackInboxText } from '../src/streak-guard.js'
import { INBOUND_MARKER, TOOL_NAMES } from '../src/tools.js'
import { BOTS, ENV, LISTINGS, fakeHost, homeFor } from './fake-host.js'
import { startFakeRelay, TEST_ADMIN_TOKEN } from './fake-relay.js'
import { delay, waitFor } from './helpers.js'

// A home folder; a relay; the plugin mounted with a relay address in the environment.
async function mounted(t, { hostOptions, relayOptions, env = {}, settings } = {}) {
  const relay = await startFakeRelay(relayOptions)
  t.after(() => relay.close())
  const home = homeFor(t)
  const fake = fakeHost(home, hostOptions)
  mountRelay(fake.host, { env: { ...ENV, DSBOT_RELAY_URL: relay.url, ...env }, longPollSeconds: 1, ...settings })
  // The instance is on the relay once it has published the whole team.
  const instance = await waitFor(() => [...relay.instances.values()].find(one => one.bots.length === LISTINGS.length), { label: 'the instance did not publish its Bots' })
  return { ...fake, relay, home, instance }
}

const say = (tool, args) => tool.execute(args, { agent: { id: 's-chief' } })

test('without a relay address the tools are there and say so, and nothing is started', async (t) => {
  const home = homeFor(t)
  const fake = fakeHost(home)
  mountRelay(fake.host, { env: {} })
  assert.deepEqual([...fake.tools.keys()], [TOOL_NAMES.list, TOOL_NAMES.send])
  assert.equal(fake.host.prompt, undefined)
  assert.match(await say(fake.tools.get(TOOL_NAMES.list), {}), /not connected to a relay/)
  assert.match(await say(fake.tools.get(TOOL_NAMES.send), { to: 'writer', text: 'hi' }), /^Not sent: This instance is not connected/)
  assert.equal(fake.warnings.length, 0)
  await fake.dispose()
})

test('joins the relay, publishes every Bot and tells the Bots about the remote tools', async (t) => {
  const { relay, instance, tools, host, warnings } = await mounted(t)
  assert.deepEqual(instance.bots, LISTINGS)
  assert.equal(instance.name, hostname())
  assert.equal(instance.version, PROFILE_VERSION)
  assert.equal(instance.online, true)
  assert.equal(host.prompt, SYSTEM_PROMPT)
  assert.ok(tools.get(TOOL_NAMES.send).description.length > 20)
  assert.equal(warnings.length, 0)
  // The admin token was used for the registration and for nothing else.
  assert.deepEqual(relay.requests.filter(request => request.token === TEST_ADMIN_TOKEN).map(request => request.path), ['/v1/register'])
})

test('a remote message goes into the Bot\'s own chat, under the id the relay message carries', async (t) => {
  const { relay, instance, prompts } = await mounted(t)
  relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'Is the report ready?', from: { instanceId: 'office', instanceName: 'Office Server', botId: 'writer', botName: 'Writer' } })
  await waitFor(() => prompts.length === 1)
  const [prompt] = prompts
  assert.equal(prompt.sessionId, 'scout')
  assert.equal(prompt.mode, 'queue')
  assert.match(prompt.requestId, /^relay:[0-9a-f-]{36}$/)
  assert.deepEqual(prompt.content, [{
    type: 'text',
    text: `${INBOUND_MARKER}\nFrom: Writer (bot writer) on Office Server (instance office).\n\nIs the report ready?`,
  }])
  await waitFor(() => relay.pending(instance.id).length === 0)
})

test('a remote message for a Bot that is gone is taken from the relay and dropped', async (t) => {
  const { relay, instance, prompts, warnings } = await mounted(t)
  relay.offer({ toInstanceId: instance.id, toBotId: 'nobody', text: 'anyone there?' })
  await waitFor(() => relay.pending(instance.id).length === 0)
  await delay(50)
  assert.equal(prompts.length, 0)
  assert.ok(warnings.some(line => /dropping relay message .*: no Bot has the id nobody/.test(line)))
})

test('after a run of remote turns, the next remote message waits for the user', async (t) => {
  const { relay, instance, prompts, warnings, userMessage } = await mounted(t, { relayOptions: { leaseMs: 40 }, settings: { config: { maxRemoteStreak: 2 } } })
  // Two remote messages started turns in Scout's chat, one after the other.
  userMessage('s-scout', 'relay:first')
  userMessage('s-scout', 'relay:second')
  const held = relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'one too many' })
  await delay(200)
  assert.equal(prompts.length, 0)
  assert.equal(relay.pending(instance.id).length, 1)
  assert.ok(warnings.some(line => /"Scout" got 2 remote messages in a row/.test(line)))

  // The user writes in Scout's chat: the run is over, and the message that waited is taken.
  userMessage('s-scout', 'written by the user')
  await waitFor(() => relay.pending(instance.id).length === 0)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].requestId, `relay:${held.id}`)
})

test('a message that keeps failing to reach its Bot is dropped after five tries', async (t) => {
  const { relay, instance, prompts, warnings, closeChats } = await mounted(t, { relayOptions: { leaseMs: 20 } })
  closeChats()
  relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'undeliverable' })
  await waitFor(() => relay.pending(instance.id).length === 0)
  assert.equal(prompts.length, 0)
  assert.equal(relay.count('POST', '/v1/ack'), 1)
  assert.equal(warnings.filter(line => /was not accepted/.test(line)).length, 5)
  assert.ok(warnings.some(line => /could not be given to "Scout" in 5 tries/.test(line)))
})

test('a host that only shows the team stays away from the relay', async (t) => {
  const relay = await startFakeRelay()
  t.after(() => relay.close())
  const fake = fakeHost(homeFor(t), { readOnly: 'The Bot team is open in another dsh.' })
  mountRelay(fake.host, { env: { ...ENV, DSBOT_RELAY_URL: relay.url }, longPollSeconds: 1 })
  await delay(200)
  assert.equal(relay.requests.length, 0)
  assert.equal(fake.tools.size, 2)
  assert.equal(fake.host.prompt, SYSTEM_PROMPT)
  await fake.dispose()
})

test('a host that starts only showing the team lets go of the relay, and rejoins when it may act again', async (t) => {
  const { relay, instance, prompts, setReadOnly } = await mounted(t)
  setReadOnly('The Bot team is open in another dsh.')
  await waitFor(() => instance.online === false)
  // Nothing is taken meanwhile: the message waits on the relay.
  relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'for whichever window may act' })
  await delay(200)
  assert.equal(prompts.length, 0)
  assert.equal(relay.pending(instance.id).length, 1)
  setReadOnly(undefined)
  await waitFor(() => prompts.length === 1)
  await waitFor(() => relay.pending(instance.id).length === 0)
})

test('the instance token rests in a file only this user can read, and the admin token rests nowhere', async (t) => {
  const { home, relay } = await mounted(t)
  const file = join(home, 'plugin-data', PLUGIN_ID, 'identity.json')
  const raw = readFileSync(file, 'utf8')
  const stored = JSON.parse(raw)
  assert.equal(stored.url, relay.url)
  assert.ok(stored.token.length >= 16)
  assert.equal(raw.includes(TEST_ADMIN_TOKEN), false)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('a Bot that is added is published the next time the team is saved', async (t) => {
  const { relay, instance, addBot, saved } = await mounted(t)
  addBot({ id: 'writer', name: 'Writer', role: 'Writes', sessionId: 's-writer' })
  for (const listener of saved) listener()
  await waitFor(() => instance.bots.length === 3)
  assert.equal(instance.bots.at(-1).name, 'Writer')
})

test('an address that is not a relay address is reported, and nothing starts', async (t) => {
  const fake = fakeHost(homeFor(t))
  mountRelay(fake.host, { env: { DSBOT_RELAY_URL: 'ftp://relay.example.com' } })
  assert.ok(fake.warnings.some(line => /must start with http:\/\/ or https:\/\//.test(line)))
  assert.equal(fake.host.prompt, undefined)
  assert.match(await say(fake.tools.get(TOOL_NAMES.list), {}), /must start with http:\/\/ or https:\/\//)
  await fake.dispose()
})

test('switched off by the environment, it does not touch the relay', async (t) => {
  const relay = await startFakeRelay()
  t.after(() => relay.close())
  const fake = fakeHost(homeFor(t))
  mountRelay(fake.host, { env: { ...ENV, DSBOT_RELAY_URL: relay.url, DSBOT_RELAY_DISABLED: '1' }, longPollSeconds: 1 })
  await delay(200)
  assert.equal(relay.requests.length, 0)
  assert.match(await say(fake.tools.get(TOOL_NAMES.send), { to: 'writer', text: 'hi' }), /^Not sent: This instance is not connected/)
  await fake.dispose()
})

test('dispose lets go of the relay and stops listening', async (t) => {
  const { relay, instance, saved, listeners, dispose } = await mounted(t)
  await dispose()
  assert.equal(instance.online, false)
  assert.equal(saved.size, 0)
  assert.equal((listeners.get('session/event') ?? []).length, 0)
})

test('the DSH entry registers the plugin with DS Bot, and takes it back when DSH lets go', async () => {
  const cleanup = []
  assert.equal(entry.name, 'dsbot-relay')
  assert.deepEqual(entry.inject, ['dsBotPlugins'])
  const registered = []
  let effect
  const ctx = {
    dsBotPlugins: {
      defineBotPlugin: spec => Object.freeze(spec),
      registerPlugin: (descriptor) => { registered.push(descriptor); return () => registered.splice(0) },
    },
    // As cordis does: the effect runs at once, and what it returns is what lets go.
    effect: (execute) => { effect = execute() },
  }
  entry.apply(ctx, { url: 'https://relay.example.com', instanceName: 'Configured' })
  assert.equal(registered.length, 1)
  const [descriptor] = registered
  assert.equal(descriptor.id, PLUGIN_ID)
  assert.equal(descriptor.packageName, 'dsbot-relay')
  assert.deepEqual(descriptor.toolPrefixes, [TOOL_NAMES.list, TOOL_NAMES.send])
  assert.equal(typeof descriptor.mount, 'function')
  // DSH handing the plugin over is what has it mounted, with the configuration DSH gave.
  const home = homeFor({ after: fn => cleanup.push(fn) })
  const fake = fakeHost(home)
  descriptor.mount(fake.host)
  assert.deepEqual([...fake.tools.keys()], [TOOL_NAMES.list, TOOL_NAMES.send])
  effect()
  assert.equal(registered.length, 0)
  for (const clean of cleanup) await clean()
})

// ---- the settings page, through the route it talks to ----------------------------------------

test('the settings page\'s route is there from the start, and connecting there is what configures the relay', async (t) => {
  const relay = await startFakeRelay()
  t.after(() => relay.close())
  const fake = fakeHost(homeFor(t), { api: true })
  mountRelay(fake.host, { env: {}, longPollSeconds: 1 })

  // Nothing is configured yet: the page hears so, and what a first registration needs.
  const before = await fake.ask('status')
  assert.equal(before.ok, true)
  assert.equal(before.value.state, 'unconfigured')
  assert.equal(fake.host.prompt, undefined)
  const refused = await fake.ask('connect', { url: relay.url })
  assert.deepEqual(refused.error.code, 'admin-token-required')
  assert.equal(fake.warnings.length, 0)

  const connected = await fake.ask('connect', { url: relay.url, instanceName: 'Office Mac', adminToken: TEST_ADMIN_TOKEN })
  assert.equal(connected.ok, true)
  assert.equal(connected.value.state, 'online')
  assert.equal(connected.value.instanceName, 'Office Mac')
  // From then on the Bots are published and told about the remote tools.
  assert.equal(fake.host.prompt, SYSTEM_PROMPT)
  assert.deepEqual(relay.instances.get(connected.value.instanceId).bots, LISTINGS)
  assert.equal(relay.instances.get(connected.value.instanceId).version, PROFILE_VERSION)

  const after = await fake.ask('status')
  assert.equal(after.value.state, 'online')
  assert.equal(after.value.settings.url, relay.url)
  assert.equal(after.value.registeredAt, relay.url)
  assert.equal(after.value.adminTokenConfigured, false)

  // The route goes with the plugin.
  await fake.dispose()
  assert.equal(fake.routes.size, 0)
})

test('the admin token the page sent rests nowhere but the relay\'s own record of that one request', async (t) => {
  const relay = await startFakeRelay()
  t.after(() => relay.close())
  const home = homeFor(t)
  const fake = fakeHost(home, { api: true })
  mountRelay(fake.host, { env: {}, longPollSeconds: 1 })
  const { value } = await fake.ask('connect', { url: relay.url, adminToken: TEST_ADMIN_TOKEN })
  assert.equal(value.state, 'online')

  const dir = join(home, 'plugin-data', PLUGIN_ID)
  const settings = readFileSync(join(dir, 'settings.json'), 'utf8')
  assert.deepEqual(JSON.parse(settings), { url: relay.url })
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'settings.json')).mode & 0o777, 0o600)
  const identity = JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'))
  assert.equal(identity.instanceId, value.instanceId)
  assert.notEqual(identity.token, TEST_ADMIN_TOKEN)
  for (const file of ['settings.json', 'identity.json']) {
    assert.equal(readFileSync(join(dir, file), 'utf8').includes(TEST_ADMIN_TOKEN), false, `${file} holds the admin token`)
  }
  assert.equal(JSON.stringify(value).includes(TEST_ADMIN_TOKEN), false)
  assert.equal(fake.warnings.join('\n').includes(TEST_ADMIN_TOKEN), false)
  // The relay saw it once, for the registration.
  assert.deepEqual(relay.requests.filter(request => request.token === TEST_ADMIN_TOKEN).map(request => request.path), ['/v1/register'])
  await fake.dispose()
})

test('what the page configured is what the next start connects to, without the admin token', async (t) => {
  const relay = await startFakeRelay()
  t.after(() => relay.close())
  const home = homeFor(t)
  const first = fakeHost(home, { api: true })
  mountRelay(first.host, { env: {}, longPollSeconds: 1 })
  const { value } = await first.ask('connect', { url: relay.url, instanceName: 'Office Mac', adminToken: TEST_ADMIN_TOKEN })
  await first.dispose()

  // A later run, with nothing in the environment: the page's settings and the stored token are enough.
  const second = fakeHost(home, { api: true })
  mountRelay(second.host, { env: {}, longPollSeconds: 1 })
  const instance = await waitFor(() => relay.instances.get(value.instanceId)?.online === true ? relay.instances.get(value.instanceId) : undefined, { label: 'the instance did not rejoin the relay' })
  assert.equal(instance.name, 'Office Mac')
  assert.equal(relay.count('POST', '/v1/register'), 1)
  assert.equal(second.host.prompt, SYSTEM_PROMPT)
  const status = await second.ask('status')
  assert.equal(status.value.state, 'online')
  assert.equal(status.value.adminTokenConfigured, false)
  await second.dispose()
})

test('the page can let go of a relay that came from the environment, and the tools say so', async (t) => {
  const relay = await startFakeRelay()
  t.after(() => relay.close())
  const fake = fakeHost(homeFor(t), { api: true })
  mountRelay(fake.host, { env: { ...ENV, DSBOT_RELAY_URL: relay.url }, longPollSeconds: 1 })
  await waitFor(async () => (await fake.ask('status')).value.state === 'online' ? true : undefined, { label: 'the instance did not come online' })
  assert.equal((await fake.ask('status')).value.adminTokenConfigured, true)

  const left = await fake.ask('disconnect')
  // The environment still names a relay, so one is configured but none is connected; the next start goes there again.
  assert.equal(left.value.state, 'idle')
  assert.equal(left.value.url, relay.url)
  assert.equal(relay.instances.size, 0)
  assert.match(await say(fake.tools.get(TOOL_NAMES.send), { to: 'writer', text: 'hi' }), /^Not sent: This instance is not connected/)
  assert.equal(fake.routes.has('/api/dsbot-relay'), true)
  await fake.dispose()
})

test('the page hears why a relay from the environment is not reached', async (t) => {
  const relay = await startFakeRelay()
  await relay.close()
  const fake = fakeHost(homeFor(t), { api: true })
  mountRelay(fake.host, { env: { ...ENV, DSBOT_RELAY_URL: relay.url }, longPollSeconds: 1 })
  const status = await waitFor(async () => {
    const { value } = await fake.ask('status')
    return value.state === 'offline' ? value : undefined
  }, { label: 'the link did not report the relay as unreachable' })
  assert.equal(status.failure.code, 'unreachable')
  assert.equal(status.url, relay.url)
  assert.equal(status.adminTokenConfigured, true)
  await fake.dispose()
})

test('a window that only shows the team is told so and changes nothing', async (t) => {
  const relay = await startFakeRelay()
  t.after(() => relay.close())
  const fake = fakeHost(homeFor(t), { api: true, readOnly: 'The Bot team is open in another dsh.' })
  mountRelay(fake.host, { env: { ...ENV, DSBOT_RELAY_URL: relay.url }, longPollSeconds: 1 })
  const { value } = await fake.ask('status')
  assert.equal(value.readOnly, true)
  assert.equal(value.state, 'idle')
  const refused = await fake.ask('connect', { url: relay.url, adminToken: TEST_ADMIN_TOKEN })
  assert.equal(refused.error.code, 'read-only')
  assert.equal(relay.requests.length, 0)
  await fake.dispose()
})

test('a channel that will not take the route is no reason for the plugin to fail', async (t) => {
  const fake = fakeHost(homeFor(t), { api: true, register: () => { throw new Error('connection: exact Fetch route is already registered') } })
  mountRelay(fake.host, { env: {} })
  assert.deepEqual([...fake.tools.keys()], [TOOL_NAMES.list, TOOL_NAMES.send])
  assert.ok(fake.warnings.some(line => /settings page is not available here/.test(line)))
  await fake.dispose()
})

// ---- files that ride with a message ---------------------------------------------------------

const attachment = (name, mimeType, bytes) => ({ name, mimeType, size: bytes.length, data: Buffer.from(bytes).toString('base64') })

test('a relay message with files arrives with them attached to its Bot\'s chat', async (t) => {
  const { relay, instance, prompts } = await mounted(t)
  relay.offer({
    toInstanceId: instance.id,
    toBotId: 'scout',
    text: 'Both are ready.',
    from: { instanceId: 'office', instanceName: 'Office Server', botId: 'writer', botName: 'Writer' },
    attachments: [
      attachment('note.txt', 'text/plain', 'hello'),
      attachment('photo.png', 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    ],
  })
  await waitFor(() => prompts.length === 1)
  const [prompt] = prompts
  assert.equal(prompt.sessionId, 'scout')
  assert.equal(prompt.requestId.startsWith('relay:'), true)
  // The words name the files, so a Bot that reads the text first knows what came with it.
  assert.equal(prompt.content[0].type, 'text')
  assert.ok(prompt.content[0].text.includes('Attachments: note.txt (text/plain, 5 B), photo.png (image/png, 4 B).'))
  assert.ok(prompt.content[0].text.endsWith('\n\nBoth are ready.'))
  // The photo stays a photo; the other file is stored the way the chat stores an attachment.
  assert.deepEqual(prompt.content[1], { type: 'image', mediaType: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'), name: 'photo.png' })
  assert.deepEqual(prompt.files.map(file => ({ name: file.name, bytes: file.bytes.toString() })), [{ name: 'note.txt', bytes: 'hello' }])
  await waitFor(() => relay.pending(instance.id).length === 0)
})

test('a file-only message has no empty text under its header', async (t) => {
  const { relay, instance, prompts } = await mounted(t)
  relay.offer({
    toInstanceId: instance.id,
    toBotId: 'scout',
    text: '',
    attachments: [attachment('note.txt', 'text/plain', 'hello')],
  })
  await waitFor(() => prompts.length === 1)
  const text = prompts[0].content[0].text
  assert.match(text, /From: X \(bot x1\) on Other \(instance other\)\.\nAttachments: note\.txt \(text\/plain, 5 B\)\.$/)
  assert.equal(prompts[0].files.length, 1)
  await waitFor(() => relay.pending(instance.id).length === 0)
})

test('a host that will not take a photo inline still receives it, as a file', async (t) => {
  const fake = await mounted(t)
  const { relay, instance, prompts } = fake
  const original = fake.rt.sendUser
  fake.rt.sendUser = async (request) => {
    if (request.content.some(part => part.type === 'image')) throw new Error('this host takes no inline images')
    return original(request)
  }
  relay.offer({
    toInstanceId: instance.id,
    toBotId: 'scout',
    text: 'Look.',
    attachments: [attachment('photo.png', 'image/png', Buffer.from([1, 2, 3]))],
  })
  await waitFor(() => prompts.length === 1)
  assert.deepEqual(prompts[0].content, [prompts[0].content[0]])
  assert.equal(prompts[0].content[0].type, 'text')
  assert.deepEqual(prompts[0].files.map(file => ({ name: file.name, bytes: [...file.bytes] })), [{ name: 'photo.png', bytes: [1, 2, 3] }])
  await waitFor(() => relay.pending(instance.id).length === 0)
})

test('a host that cannot store files still delivers the words, and says what stayed behind', async (t) => {
  const fake = await mounted(t)
  const { relay, instance, prompts, warnings } = fake
  const original = fake.rt.sendUser
  fake.rt.sendUser = async (request) => {
    if (Array.isArray(request.files) && request.files.length > 0) throw new Error('this host has no file store')
    return original(request)
  }
  relay.offer({
    toInstanceId: instance.id,
    toBotId: 'scout',
    text: 'The report is attached.',
    attachments: [attachment('report.txt', 'text/plain', 'body')],
  })
  await waitFor(() => prompts.length === 1)
  assert.equal(prompts[0].files, undefined)
  assert.match(prompts[0].content[0].text, /^\[Remote message from another instance\]\nFrom: .*\nAttachments: report\.txt .*\n\nThe report is attached\.\n\(The files could not be stored on this instance: report\.txt\.\)$/)
  assert.ok(warnings.some(line => /could not store the attachments/.test(line)))
  await waitFor(() => relay.pending(instance.id).length === 0)
})

test('maxRemoteStreak 0 switches the anti-loop guard off', async (t) => {
  const { relay, instance, prompts, userMessage } = await mounted(t, { settings: { config: { maxRemoteStreak: 0 } } })
  // Far past the default of 12 remote turns, with no word from the user.
  for (let turn = 0; turn < 20; turn += 1) userMessage('s-scout', `relay:${turn}`)
  relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'still working?' })
  await waitFor(() => prompts.length === 1, { label: 'the message was held although the guard is off' })
  assert.match(prompts[0].content[0].text, /still working\?$/)
})

// ---- maxRemoteStreak approval prompt and Inbox fallback -------------------------------------

test('hitting maxRemoteStreak dispatches one approval without blocking other Bots', async (t) => {
  const { relay, instance, prompts, approvals, userMessage, dispose } = await mounted(t, {
    hostOptions: { approval: 'manual' },
    relayOptions: { leaseMs: 60_000 },
    settings: { config: { maxRemoteStreak: 2 } },
  })
  t.after(dispose)
  userMessage('s-scout', 'relay:1')
  userMessage('s-scout', 'relay:2')

  const from = { instanceId: 'office', instanceName: 'Office Mac', botId: 'writer', botName: 'Writer' }
  relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'third turn', from })
  await waitFor(() => approvals.length === 1, { label: 'approval was not dispatched' })
  relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'fourth turn', from })
  // Another Bot on the same instance must still receive messages while Scout waits for approval.
  relay.offer({ toInstanceId: instance.id, toBotId: 'chief', text: 'for chief', from })
  await waitFor(() => prompts.length === 1, { label: 'chief was blocked by scout approval' })
  assert.equal(prompts[0].sessionId, 'chief')

  assert.equal(approvals.length, 1)
  const { request } = approvals[0]
  assert.equal(request.toolName, APPROVAL_TOOL_NAME)
  assert.deepEqual(request.agent, { id: 's-scout', session: { id: 's-scout' } })
  assert.match(request.reason, /^"Scout" paused after 2 remote messages in a row \(latest from Writer on "Office Mac"\)\./)
  assert.equal(request.displayReason.en, request.reason)
  assert.match(request.displayReason.zh, /^“Scout”已连续收到 2 条远程消息（最新来自“Office Mac”的 Writer）。/)
  assert.ok(request.reason.length <= 500)
  assert.ok(request.displayReason.zh.length <= 500)
  // Both messages for Scout stay unacknowledged on the relay.
  assert.equal(relay.pending(instance.id).length, 2)
})

test('allowing once delivers held messages immediately without waiting for the relay lease', async (t) => {
  const { relay, instance, prompts, approvals, userMessage, dispose } = await mounted(t, {
    hostOptions: { approval: 'manual' },
    relayOptions: { leaseMs: 60_000 },
    settings: { config: { maxRemoteStreak: 2 } },
  })
  t.after(dispose)
  userMessage('s-scout', 'relay:1')
  userMessage('s-scout', 'relay:2')

  const m3 = relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'third' })
  await waitFor(() => approvals.length === 1)
  assert.equal(prompts.length, 0)
  assert.equal(relay.count('POST', '/v1/ack'), 0)

  const startedAt = Date.now()
  approvals[0].resolve('allowed-once')
  await waitFor(() => prompts.length === 1 && relay.pending(instance.id).length === 0, { timeoutMs: 1_000 })
  assert.ok(Date.now() - startedAt < 500, 'delivery waited for the relay lease instead of flushing immediately')
  assert.equal(prompts[0].requestId, `relay:${m3.id}`)
  assert.equal(relay.count('POST', '/v1/ack'), 1)

  // The streak was reset, so the next remote message goes straight through.
  const m4 = relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'fourth' })
  await waitFor(() => prompts.length === 2)
  assert.equal(prompts[1].requestId, `relay:${m4.id}`)
  assert.equal(approvals.length, 1)
})

test('allowing once caps immediate delivery at one fresh maxRemoteStreak budget', async (t) => {
  const { relay, instance, prompts, approvals, userMessage, dispose } = await mounted(t, {
    hostOptions: { approval: 'manual' },
    relayOptions: { leaseMs: 60_000 },
    settings: { config: { maxRemoteStreak: 2 } },
  })
  t.after(dispose)
  userMessage('s-scout', 'relay:1')
  userMessage('s-scout', 'relay:2')

  const m3 = relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'third' })
  const m4 = relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'fourth' })
  const m5 = relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'fifth' })
  await waitFor(() => approvals.length === 1)
  // Give the poll loop a moment to hold all three messages in memory.
  await delay(80)

  approvals[0].resolve('allowed-once')
  await waitFor(() => prompts.length === 2 && relay.pending(instance.id).length === 1)
  await delay(80)
  assert.equal(prompts.length, 2)
  assert.deepEqual(prompts.map(item => item.requestId), [`relay:${m3.id}`, `relay:${m4.id}`])
  assert.deepEqual(relay.pending(instance.id).map(item => item.id), [m5.id])
})

test('rejecting keeps the Bot paused without reopening cards until the user writes in its chat', async (t) => {
  const { relay, instance, prompts, approvals, inboxItems, userMessage, dispose } = await mounted(t, {
    hostOptions: { approval: 'manual' },
    relayOptions: { leaseMs: 40 },
    settings: { config: { maxRemoteStreak: 2 } },
  })
  t.after(dispose)
  userMessage('s-scout', 'relay:1')
  userMessage('s-scout', 'relay:2')

  const m3 = relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'third' })
  await waitFor(() => approvals.length === 1)
  approvals[0].resolve('rejected')

  // Subsequent lease re-offers and new messages stay parked without re-popping approvals or Inbox items.
  const m4 = relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'fourth' })
  await delay(180)
  assert.equal(approvals.length, 1)
  assert.equal(inboxItems().length, 0)
  assert.equal(prompts.length, 0)
  assert.equal(relay.pending(instance.id).length, 2)

  // Once the user speaks, both messages are delivered and acknowledged.
  userMessage('s-scout', 'user takes over')
  await waitFor(() => prompts.length === 2 && relay.pending(instance.id).length === 0)
  assert.deepEqual(prompts.map(item => item.requestId), [`relay:${m3.id}`, `relay:${m4.id}`])
})

test('external cancellation keeps the Bot paused without re-popping in a loop', async (t) => {
  const { relay, instance, prompts, approvals, userMessage, dispose } = await mounted(t, {
    hostOptions: { approval: 'manual' },
    relayOptions: { leaseMs: 40 },
    settings: { config: { maxRemoteStreak: 2 } },
  })
  t.after(dispose)
  userMessage('s-scout', 'relay:1')
  userMessage('s-scout', 'relay:2')

  const m3 = relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'third' })
  await waitFor(() => approvals.length === 1)
  approvals[0].resolve('cancelled')
  await delay(180)
  assert.equal(approvals.length, 1)
  assert.equal(prompts.length, 0)

  userMessage('s-scout', 'continue now')
  await waitFor(() => prompts.length === 1 && relay.pending(instance.id).length === 0)
  assert.equal(prompts[0].requestId, `relay:${m3.id}`)
})

test('writing in the Bot chat while the approval card is open aborts it and delivers held messages immediately', async (t) => {
  const { relay, instance, prompts, approvals, userMessage, dispose } = await mounted(t, {
    hostOptions: { approval: 'manual' },
    relayOptions: { leaseMs: 60_000 },
    settings: { config: { maxRemoteStreak: 2 } },
  })
  t.after(dispose)
  userMessage('s-scout', 'relay:1')
  userMessage('s-scout', 'relay:2')

  const m3 = relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'third' })
  await waitFor(() => approvals.length === 1)
  assert.equal(approvals[0].request.signal.aborted, false)

  const startedAt = Date.now()
  userMessage('s-scout', 'user message')
  assert.equal(approvals[0].request.signal.aborted, true)
  await waitFor(() => prompts.length === 1 && relay.pending(instance.id).length === 0, { timeoutMs: 1_000 })
  assert.ok(Date.now() - startedAt < 500)
  assert.equal(prompts[0].requestId, `relay:${m3.id}`)
})

test('hosts without approval handling fall back to an Inbox item that clears when the user writes', async (t) => {
  for (const mode of ['no-waterfall', 'unavailable', 'throws']) {
    const approval = mode === 'no-waterfall' ? undefined : mode === 'unavailable' ? 'unavailable' : () => { throw new Error('broken') }
    const fake = await mounted(t, {
      hostOptions: { approval },
      relayOptions: { leaseMs: 60_000 },
      settings: { config: { maxRemoteStreak: 2 } },
    })
    const { relay, instance, prompts, userMessage, inboxItems, inboxChanges, dispose } = fake
    userMessage('s-scout', 'relay:1')
    userMessage('s-scout', 'relay:2')

    const before = inboxChanges()
    const m3 = relay.offer({
      toInstanceId: instance.id,
      toBotId: 'scout',
      text: 'third',
      from: { instanceId: 'office', instanceName: 'Office', botId: 'writer', botName: 'Writer' },
    })
    await waitFor(() => inboxItems().length === 1, { label: `fallback inbox item missing (${mode})` })
    assert.ok(inboxChanges() > before)
    const [item] = inboxItems()
    assert.equal(item.kind, INBOX_KIND)
    assert.equal(item.group, 'decide')
    assert.equal(item.ref, 'scout')
    assert.equal(item.botId, 'scout')
    assert.equal(item.sessionId, 's-scout')
    assert.match(item.text, /^"Scout" paused after 2 remote messages \(latest from Writer on "Office"\)\. Write a message in its chat to continue\.$/)

    const beforeClear = inboxChanges()
    userMessage('s-scout', 'user reply')
    assert.equal(inboxItems().length, 0)
    assert.ok(inboxChanges() > beforeClear)
    await waitFor(() => prompts.length === 1 && relay.pending(instance.id).length === 0)
    assert.equal(prompts[0].requestId, `relay:${m3.id}`)
    await dispose()
  }
})

test('deleting a Bot, rolling over its chat part, going readOnly, or disposing cleans up parked approvals and Inbox items', async (t) => {
  // 1. Part rollover aborts the old session's card and opens one on the new session; deleting the Bot aborts it.
  {
    const { relay, instance, approvals, saved, userMessage, rolloverBot, deleteBot, dispose } = await mounted(t, {
      hostOptions: { approval: 'manual' },
      relayOptions: { leaseMs: 60_000 },
      settings: { config: { maxRemoteStreak: 2 } },
    })
    userMessage('s-scout', 'relay:1')
    userMessage('s-scout', 'relay:2')
    relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'third' })
    await waitFor(() => approvals.length === 1)
    assert.equal(approvals[0].request.agent.id, 's-scout')

    rolloverBot('scout', 's-scout-part-2')
    for (const listener of saved) listener()
    await waitFor(() => approvals.length === 2)
    assert.equal(approvals[0].request.signal.aborted, true)
    assert.equal(approvals[1].request.agent.id, 's-scout-part-2')
    assert.equal(approvals[1].request.signal.aborted, false)

    deleteBot('scout')
    for (const listener of saved) listener()
    assert.equal(approvals[1].request.signal.aborted, true)
    await dispose()
  }

  // 2. Switching to readOnly withdraws pending approvals and fallback Inbox items.
  {
    const { relay, instance, approvals, setReadOnly, userMessage, dispose } = await mounted(t, {
      hostOptions: { approval: 'manual' },
      relayOptions: { leaseMs: 60_000 },
      settings: { config: { maxRemoteStreak: 2 } },
    })
    userMessage('s-scout', 'relay:1')
    userMessage('s-scout', 'relay:2')
    relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'third' })
    await waitFor(() => approvals.length === 1)
    setReadOnly('The Bot team is open in another dsh.')
    await waitFor(() => approvals[0].request.signal.aborted === true, { label: 'readOnly did not abort pending approval' })
    await dispose()
  }
  {
    const { relay, instance, inboxItems, setReadOnly, userMessage, dispose } = await mounted(t, {
      hostOptions: { approval: 'unavailable' },
      relayOptions: { leaseMs: 60_000 },
      settings: { config: { maxRemoteStreak: 2 } },
    })
    userMessage('s-scout', 'relay:1')
    userMessage('s-scout', 'relay:2')
    relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'third' })
    await waitFor(() => inboxItems().length === 1)
    setReadOnly('The Bot team is open in another dsh.')
    await waitFor(() => inboxItems().length === 0, { label: 'readOnly did not clear fallback inbox item' })
    await dispose()
  }

  // 3. Disposing aborts open approvals and unregisters the Inbox source.
  {
    const { relay, instance, approvals, inboxSources, userMessage, dispose } = await mounted(t, {
      hostOptions: { approval: 'manual' },
      relayOptions: { leaseMs: 60_000 },
      settings: { config: { maxRemoteStreak: 2 } },
    })
    assert.equal(inboxSources.size, 1)
    userMessage('s-scout', 'relay:1')
    userMessage('s-scout', 'relay:2')
    relay.offer({ toInstanceId: instance.id, toBotId: 'scout', text: 'third' })
    await waitFor(() => approvals.length === 1)
    await dispose()
    assert.equal(approvals[0].request.signal.aborted, true)
    assert.equal(inboxSources.size, 0)
  }
})

test('approval and fallback copy strips newlines and stays within host length caps', () => {
  const long = `${'A'.repeat(200)}\n${'B'.repeat(200)}\r\t${'C'.repeat(200)}`
  const { reason, reasonZh } = approvalCopy({
    botName: long,
    limit: 12,
    latestFrom: { botName: long, instanceName: long },
  })
  assert.doesNotMatch(reason, /[\r\n\t]/)
  assert.doesNotMatch(reasonZh, /[\r\n\t]/)
  assert.ok(reason.length <= 500)
  assert.ok(reasonZh.length <= 500)
  assert.match(reason, /Allow once to continue for up to 12 more, or Reject to keep paused\.$/)
  assert.match(reasonZh, /点击“允许一次”继续接收最多 12 条，或点击“拒绝”保持暂停。$/)

  const inbox = fallbackInboxText({
    botName: long,
    limit: 12,
    latestFrom: { botName: long, instanceName: long },
  })
  assert.doesNotMatch(inbox, /[\r\n\t]/)
  assert.ok(inbox.length <= 300)
  assert.match(inbox, /Write a message in its chat to continue\.$/)
})
