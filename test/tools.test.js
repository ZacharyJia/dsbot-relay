import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { RelayApiError } from '../src/client.js'
import { INBOUND_MARKER, TOOL_NAMES, callerOf, createTools, formatDirectory, isRelayRequestId, relayRequestId, renderInbound, resolveRecipient } from '../src/tools.js'

const DIRECTORY = {
  instances: [
    {
      id: 'home', name: 'Home Mac', online: true, version: 'dsbot-relay/0.1.0',
      bots: [
        { id: 'chief', name: 'Chief', description: 'Lead' },
        { id: 'scout', name: 'Scout', description: '' },
      ],
    },
    {
      id: 'office', name: 'Office Server', online: false, version: '1.3.0',
      bots: [
        { id: 'writer', name: 'Writer', description: 'Writes' },
        { id: 'scout-2', name: 'Scout', description: 'Also a scout' },
        { id: 'alice', name: 'Alice', description: '' },
        { id: 'albert', name: 'Albert', description: '' },
      ],
    },
  ],
}
const SELF = 'home'
const other = (id) => ({ bot: DIRECTORY.instances[1].bots.find(bot => bot.id === id), instance: DIRECTORY.instances[1] })

test('a recipient is found by its bot id first', () => {
  assert.deepEqual(resolveRecipient(DIRECTORY.instances, 'writer', { self: SELF }), other('writer'))
  // A name is looked for only among the other instances, so a name this instance shares is no obstacle.
  assert.deepEqual(resolveRecipient(DIRECTORY.instances, 'Scout', { self: SELF }), other('scout-2'))
  assert.deepEqual(resolveRecipient(DIRECTORY.instances, 'Writer', { self: SELF }), other('writer'))
  assert.deepEqual(resolveRecipient(DIRECTORY.instances, 'wRiTer', { self: SELF }), other('writer'))
  assert.deepEqual(resolveRecipient(DIRECTORY.instances, 'Wri', { self: SELF }), other('writer'))
})

test('a recipient that cannot be pinned down is refused with what would work', () => {
  const { error } = resolveRecipient(DIRECTORY.instances, 'Al', { self: SELF })
  assert.match(error, /matches several Bots on other instances: Alice \(bot alice\) on "Office Server", Albert \(bot albert\) on "Office Server"\. Use the bot id\./)
  assert.match(resolveRecipient(DIRECTORY.instances, 'Chief', { self: SELF }).error, /^Chief \(bot chief\) on "Home Mac": on this instance\. Use send_message/)
  // A local Bot's id is that Bot, even when a Bot elsewhere shares its name.
  assert.match(resolveRecipient(DIRECTORY.instances, 'chief', { self: SELF }).error, /^Chief is on this instance\. Use send_message/)
  assert.match(resolveRecipient(DIRECTORY.instances, 'scout', { self: SELF }).error, /^Scout is on this instance\. Use send_message/)
  assert.match(resolveRecipient(DIRECTORY.instances, 'nobody', { self: SELF }).error, /no Bot on another instance has the id or name "nobody"/)
  assert.match(resolveRecipient(DIRECTORY.instances, '   ', { self: SELF }).error, /the recipient is empty/)
})

test('the directory reads one line per instance, then one per Bot', () => {
  const text = formatDirectory(DIRECTORY, { self: SELF, statusOf: botId => (botId === 'chief' ? 'writing a report' : 'idle') })
  const lines = text.split('\n')
  assert.equal(lines[0], 'Bots on the relay: 2 instances, 1 online.')
  assert.equal(lines[1], '')
  assert.equal(lines[2], 'Instance "Home Mac": online, id home (DS Bot relay 0.1.0) (this instance)')
  // What a Bot is doing is known only where it lives.
  assert.equal(lines[3], '  - Chief, bot chief: Lead (now: writing a report)')
  assert.equal(lines[4], '  - Scout, bot scout (now: idle)')
  assert.equal(lines[5], '')
  assert.equal(lines[6], 'Instance "Office Server": offline, id office (version 1.3.0)')
  assert.equal(lines[7], '  - Writer, bot writer: Writes')
  assert.equal(lines[10], '  - Albert, bot albert')
})

test('a relay message arrives with its sender named above it, and a request id that says where it came from', () => {
  const text = renderInbound({ from: { instanceId: 'office', instanceName: 'Office Server', botId: 'writer', botName: 'Writer' }, text: 'Is the draft in yet?' })
  assert.ok(text.startsWith(`${INBOUND_MARKER}\n`))
  assert.match(text, /From: Writer \(bot writer\) on Office Server \(instance office\)\./)
  assert.ok(text.endsWith('\n\nIs the draft in yet?'))
  assert.equal(relayRequestId('m-1'), 'relay:m-1')
  assert.equal(isRelayRequestId('relay:m-1'), true)
  assert.equal(isRelayRequestId('im:12'), false)
  assert.equal(isRelayRequestId(undefined), false)
})

test('the calling Bot is found from its session, and nothing is invented without one', () => {
  const rt = { selfOf: id => (id === 's-1' ? 'chief' : undefined), botOf: id => ({ id, name: 'Chief' }) }
  assert.deepEqual(callerOf(rt, { agent: { id: 's-1' } }), { id: 'chief', name: 'Chief' })
  assert.equal(callerOf(rt, { agent: { id: 's-9' } }), undefined)
  assert.equal(callerOf(rt, {}), undefined)
  assert.equal(callerOf(undefined, {}), undefined)
})

const SENDER = { id: 'chief', name: 'Chief' }
const CONFIG = { url: 'https://relay.example', problem: undefined }

// A link as the tools see it. Each field is filled in by a test.
function stubRelay(fields = {}) {
  return {
    instanceId: 'home',
    cachedDirectory: () => undefined,
    readDirectory: async () => structuredClone(DIRECTORY),
    send: async () => ({ status: 'queued', targetInstanceId: 'office', targetOnline: false }),
    ...fields,
  }
}

function toolsWith(relay, { config = CONFIG, folder } = {}) {
  // The tools read both through getters, as they change while the tools stay.
  return createTools({
    defineTool: spec => spec,
    link: () => relay,
    config: () => config,
    caller: () => SENDER,
    statusOf: () => 'idle',
    folderOf: () => folder,
  })
}

test('the tools carry the names the plugin promises', () => {
  const { listRemoteBots, sendRemoteMessage } = toolsWith(stubRelay())
  assert.equal(listRemoteBots.name, 'list_remote_bots')
  assert.equal(sendRemoteMessage.name, 'send_remote_message')
  assert.deepEqual(Object.keys(sendRemoteMessage.parameters), ['to', 'text', 'attachments'])
})

test('without a relay the tools say so, in a line a Bot can pass on to the user', async () => {
  const { listRemoteBots, sendRemoteMessage } = toolsWith(undefined)
  // The settings page is where most users connect; the variables are the other way.
  assert.match(await listRemoteBots.execute({}, {}), /not connected to a relay\. .*Settings → Relay.*DSBOT_RELAY_URL.*DSBOT_RELAY_ADMIN_TOKEN/)
  assert.match(await sendRemoteMessage.execute({ to: 'writer', text: 'hi' }, {}), /^Not sent: .*not connected to a relay/)
  // Why it cannot connect, when the configuration says.
  const broken = toolsWith(undefined, { config: { url: undefined, problem: 'The relay address must start with http:// or https://' } })
  assert.equal(await broken.listRemoteBots.execute({}, {}), 'The relay address must start with http:// or https://')
})

test('list_remote_bots reads the directory, again when asked', async () => {
  const asked = []
  const { listRemoteBots } = toolsWith(stubRelay({ readDirectory: async (force) => { asked.push(force); return structuredClone(DIRECTORY) } }))
  const text = await listRemoteBots.execute({}, {})
  assert.match(text, /Bots on the relay: 2 instances, 1 online\./)
  assert.match(text, /Writer, bot writer: Writes/)
  await listRemoteBots.execute({ refresh: true }, {})
  assert.deepEqual(asked, [false, true])
})

test('list_remote_bots falls back to the last directory, saying that it did', async () => {
  let down = false
  const relay = stubRelay({
    cachedDirectory: () => (down ? structuredClone(DIRECTORY) : undefined),
    readDirectory: async () => { throw new Error('connect ECONNREFUSED') },
  })
  const { listRemoteBots } = toolsWith(relay)
  assert.match(await listRemoteBots.execute({}, {}), /The relay could not be reached \(connect ECONNREFUSED\)\. Try again in a moment\./)
  down = true
  const text = await listRemoteBots.execute({}, {})
  assert.match(text, /Writer, bot writer: Writes/)
  assert.match(text, /\(The relay could not be reached now: connect ECONNREFUSED\. This is what was last read\.\)$/)
})

test('send_remote_message queues the message for the recipient the directory names', async () => {
  const sent = []
  const relay = stubRelay({
    readDirectory: async () => structuredClone(DIRECTORY),
    send: async (message) => { sent.push(message); return { status: 'queued', targetInstanceId: 'office', targetOnline: true } },
  })
  const { sendRemoteMessage } = toolsWith(relay)
  const text = await sendRemoteMessage.execute({ to: 'Writer', text: '  Is the draft in yet?  ' }, {})
  assert.deepEqual(sent, [{ toBotId: 'writer', text: 'Is the draft in yet?', from: { botId: 'chief', botName: 'Chief' } }])
  assert.equal(text, 'Sent to Writer on "Office Server". That instance is online, so the Bot should pick it up shortly.')
  relay.send = async () => ({ status: 'queued', targetInstanceId: 'office', targetOnline: false })
  assert.match(await sendRemoteMessage.execute({ to: 'writer', text: 'again' }, {}), /That instance is offline: the relay keeps the message until it reconnects\./)
})

test('send_remote_message carries files from the Bot\'s working folder', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'dsbot-relay-tool-files-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  writeFileSync(join(folder, 'note.txt'), 'hello')
  writeFileSync(join(folder, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  const sent = []
  const relay = stubRelay({ send: async (message) => { sent.push(message); return { status: 'queued', targetInstanceId: 'office', targetOnline: true } } })
  const { sendRemoteMessage } = toolsWith(relay, { folder })

  const answer = await sendRemoteMessage.execute({ to: 'writer', text: 'Two files for you.', attachments: ['note.txt', join(folder, 'photo.png')] }, {})
  assert.equal(answer, 'Sent to Writer on "Office Server", with 2 files (9 B). That instance is online, so the Bot should pick it up shortly.')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].text, 'Two files for you.')
  assert.deepEqual(sent[0].attachments.map(file => ({ name: file.name, mimeType: file.mimeType, size: file.size })), [
    { name: 'note.txt', mimeType: 'text/plain', size: 5 },
    { name: 'photo.png', mimeType: 'image/png', size: 4 },
  ])
  assert.equal(Buffer.from(sent[0].attachments[0].data, 'base64').toString(), 'hello')

  // A file with no line of text: the relay takes no such message, and the tool says so first.
  assert.equal(await sendRemoteMessage.execute({ to: 'writer', attachments: ['note.txt'] }, {}), 'Not sent: the message is empty. Write a line to go with it.')
  assert.equal(sent.length, 1)
})

test('a file outside the working folder is refused before anything is sent', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'dsbot-relay-tool-files-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  writeFileSync(join(folder, 'note.txt'), 'hello')
  const outer = mkdtempSync(join(tmpdir(), 'dsbot-relay-tool-outer-'))
  t.after(() => rmSync(outer, { recursive: true, force: true }))
  writeFileSync(join(outer, 'secret.txt'), 'secret')
  let sent = 0
  const { sendRemoteMessage } = toolsWith(stubRelay({ send: async () => { sent++ } }), { folder })

  assert.match(await sendRemoteMessage.execute({ to: 'writer', text: 'hi', attachments: ['../secret.txt'] }, {}), /^Not sent: "..\/secret.txt" does not exist\.$/)
  assert.match(
    await sendRemoteMessage.execute({ to: 'writer', text: 'hi', attachments: [join(outer, 'secret.txt')] }, {}),
    /^Not sent: ".*secret\.txt" is outside this Bot's working folder \(.*\); copy it into the folder first\.$/,
  )
  assert.equal(sent, 0)
})

test('send_remote_message refuses before anything leaves when the message or the recipient is not right', async () => {
  let sent = 0
  const { sendRemoteMessage } = toolsWith(stubRelay({ send: async () => { sent++ } }))
  const say = args => sendRemoteMessage.execute(args, {})
  assert.equal(await say({ to: 'writer', text: '   ' }), 'Not sent: the message is empty. Write a line to go with it.')
  assert.equal(await say({ to: 'writer', attachments: [] }), 'Not sent: the message is empty. Write a line to go with it.')
  const long = 'x'.repeat(32_001)
  assert.match(await say({ to: 'writer', text: long }), /Not sent: the message has 32001 characters, and the relay takes at most 32000\./)
  assert.match(await say({ to: 'Chief', text: 'hi' }), /Not sent: .*on this instance\. Use send_message/)
  assert.match(await say({ to: 'Al', text: 'hi' }), /Not sent: "Al" matches several Bots/)
  assert.match(await say({ to: 'nobody', text: 'hi' }), /Not sent: no Bot on another instance/)
  assert.equal(sent, 0)
})

test('send_remote_message needs a calling Bot and a relay that answers', async () => {
  const refused = createTools({
    defineTool: spec => spec,
    link: () => stubRelay(),
    config: CONFIG,
    caller: () => undefined,
  })
  assert.equal(await refused.sendRemoteMessage.execute({ to: 'writer', text: 'hi' }, {}), 'Not sent: only a team Bot can send remote messages.')

  const offline = toolsWith(stubRelay({ readDirectory: async () => { throw new RelayApiError(503, 'down') } }))
  assert.equal(await offline.sendRemoteMessage.execute({ to: 'writer', text: 'hi' }, {}), 'Not sent: the relay could not be reached (the relay answered 503: down).')

  const limited = toolsWith(stubRelay({ send: async () => { throw new RelayApiError(429, 'too fast', 7) } }))
  assert.equal(await limited.sendRemoteMessage.execute({ to: 'writer', text: 'hi' }, {}), 'Not sent: the relay limits how fast this instance sends. Try again in about 7 seconds.')

  const gone = toolsWith(stubRelay({ send: async () => { throw new RelayApiError(404, 'No instance has published a bot with id writer.') } }))
  assert.equal(await gone.sendRemoteMessage.execute({ to: 'writer', text: 'hi' }, {}), 'Not sent: the relay answered 404: No instance has published a bot with id writer.')
})

test('the tool names are what the plugin registers', () => {
  assert.deepEqual(TOOL_NAMES, { list: 'list_remote_bots', send: 'send_remote_message' })
})
