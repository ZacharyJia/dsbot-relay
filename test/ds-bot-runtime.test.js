// The plugin inside the real DS Bot runtime: its descriptor passes DS Bot's own checks, the
// tools reach Bot sessions through DS Bot's tool scoping, and a relay message is delivered
// through DS Bot's own prompt path.
//
// Needs a DS Bot checkout with its test harness installed (in DS Bot: `npm ci` and
// `npm run harness`). It is looked for in ./DS-Bot/ds-bot, or where DSBOT_DIR points; without
// it these tests are skipped.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startFakeRelay, TEST_ADMIN_TOKEN } from './fake-relay.js'
import { delay, waitFor } from './helpers.js'
import { PROFILE_VERSION } from '../src/plugin.js'
import { APPROVAL_TOOL_NAME } from '../src/streak-guard.js'
import { INBOUND_MARKER, TOOL_NAMES } from '../src/tools.js'

const DSBOT_DIR = process.env.DSBOT_DIR ?? fileURLToPath(new URL('../DS-Bot/ds-bot', import.meta.url))
const installed = existsSync(join(DSBOT_DIR, 'index.js')) && existsSync(join(DSBOT_DIR, 'dev/harness/node_modules'))
const skip = installed ? false : `no DS Bot checkout with its test harness at ${DSBOT_DIR}`

const TEAM = {
  version: 1,
  mainBotIds: ['bot-1'],
  bots: {
    'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] },
    'bot-2': { id: 'bot-2', name: 'Scout', role: 'Helper', capabilities: [], packs: [] },
  },
  rooms: {},
}

let loading
function loadDsBot() {
  loading ??= (async () => {
    // DS Bot's own modules find @deepseek-ai/* through this hook, as they do in DS Bot's tests.
    await import(pathToFileURL(join(DSBOT_DIR, 'test/harness-resolve.mjs')).href)
    const harness = createRequire(join(DSBOT_DIR, 'dev/harness/package.json'))
    const from = async (name) => {
      const loaded = await import(pathToFileURL(harness.resolve(name)).href)
      return loaded.default ?? loaded
    }
    return {
      ...(await import(pathToFileURL(join(DSBOT_DIR, 'index.js')).href)),
      Context: (await from('@deepseek-ai/cordis')).Context,
      appBoot: await from('@deepseek-ai/dsh-app-boot'),
      createScope: (await from('@deepseek-ai/dsh-scope')).createScope,
      mountAgentLoopTestDependencies: (await from('@deepseek-ai/dsh-agent-loop-testkit')).mountAgentLoopTestDependencies,
      fakeContext: (await import(pathToFileURL(join(DSBOT_DIR, 'test/fake-ctx.js')).href)).fakeContext,
      plugin: await import('../plugin.js'),
    }
  })()
  return loading
}

// A real DS Bot runtime on a real Cordis context, with the plugin loaded the way DSH loads
// it. `configFor` is given the relay and says what DSH hands the plugin as its configuration.
async function startRuntime(t, configFor = () => ({}), { relayOptions, team = TEAM } = {}) {
  const dsBot = await loadDsBot()
  const relay = await startFakeRelay(relayOptions)
  const home = mkdtempSync(join(tmpdir(), 'dsbot-relay-runtime-'))
  const root = new dsBot.Context()
  t.after(async () => {
    await root.fiber.dispose()
    await relay.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const prompts = []
  const fake = dsBot.fakeContext()
  // What DSH would do with a prompt: nothing, here, beyond writing it down.
  Object.assign(fake, {
    pluginManager: { listBundles: async () => [] },
    sessionController: {
      prompt: async (request) => { prompts.push(request); return { ok: true } },
      resolveAgent: async () => ({ agent: undefined }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => {} },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
  })
  await dsBot.mountAgentLoopTestDependencies(root)
  for (const key of ['connection', 'sessions', 'sessionController', 'sessionManager', 'agents', 'llm', 'credentials', 'settings', 'approval', 'workspace', 'commands', 'skills', 'attachments', 'logger', 'pluginManager', 'workspaceRegistry']) {
    if (!root.get(key) && fake[key]) root.provide(key, fake[key])
  }

  const rt = dsBot.createRuntime(root, { home, pluginFetch: async () => { throw new Error('offline in test') } })
  await rt.load()
  await root.plugin({ ...dsBot.plugin, apply: dsBot.plugin.apply }, configFor(relay)).await()
  await rt.reconcilePlugins()

  // A Bot's Agent, in a scope of its own as DSH makes them, is what tools are served to.
  let scopeCtx
  await root.plugin({ name: 'relay-test-agent-scope', inject: ['tools', 'systemPrompt'], apply(child) { scopeCtx = child } }).await()
  const agentOf = (id) => {
    const agent = { id, session: { id, header: { id } } }
    const scope = dsBot.createScope(scopeCtx, agent)
    agent.ctx = scope.ctx
    t.after(() => scope.dispose())
    rt.hideBotUnusedTools(agent)
    return agent
  }
  const chief = agentOf('bot-1')
  const scout = agentOf('bot-2')
  const namesOf = agent => root.tools.schemas(agent).map(schema => schema.name)
  const tool = name => rt.teamTools.find(def => def.name === name)
  const promptFor = async (agent) => (await root.systemPrompt.assemble({ agent })).sections.map(section => section.text).join('\n')

  return { root, rt, relay, prompts, chief, scout, namesOf, tool, promptFor }
}

const published = relay => [...relay.instances.values()].find(instance => instance.bots.length === Object.keys(TEAM.bots).length)

test('the plugin is a native DS Bot plugin: it mounts by itself and reaches Bot sessions', { skip }, async (t) => {
  const { root, rt, relay, chief, namesOf, promptFor } = await startRuntime(t, relay => ({ url: relay.url, adminToken: TEST_ADMIN_TOKEN }))

  // DS Bot's own defineBotPlugin checked the descriptor, and its registration desk holds it.
  const [descriptor] = root.get('dsBotPlugins').listPlugins().filter(item => item.id === 'dsbot-relay')
  assert.equal(descriptor.execution, 'trusted-worker')
  assert.equal(descriptor.packageName, 'dsbot-relay')
  assert.equal(descriptor.supportsPerBot, true)
  assert.deepEqual(descriptor.toolPrefixes, [TOOL_NAMES.list, TOOL_NAMES.send])
  // First activation needs no approval: DS Bot records the baseline by itself.
  assert.notEqual(rt.plugins.getActiveMount('plugin:dsbot-relay'), null)

  // Every Bot of the team is on the relay, with the version the directory shows.
  const instance = await waitFor(() => published(relay), { label: 'the instance did not publish its Bots' })
  assert.deepEqual(instance.bots, [
    { id: 'bot-1', name: 'Chief', description: 'Lead' },
    { id: 'bot-2', name: 'Scout', description: 'Helper' },
  ])
  assert.equal(instance.version, PROFILE_VERSION)
  assert.equal(instance.online, true)

  // The tools are served to a Bot's session, and the prompt tells the Bot about them there and only there.
  assert.ok(namesOf(chief).includes(TOOL_NAMES.list))
  assert.ok(namesOf(chief).includes(TOOL_NAMES.send))
  assert.match(await promptFor(chief), /list_remote_bots shows every DS Bot instance/)
  assert.doesNotMatch(await promptFor({ id: 'plain-session' }), /list_remote_bots/)
})

test('inside DS Bot the tools list the directory and send as the calling Bot', { skip }, async (t) => {
  const { relay, chief, tool } = await startRuntime(t, relay => ({ url: relay.url, adminToken: TEST_ADMIN_TOKEN }))
  await waitFor(() => published(relay), { label: 'the instance did not publish its Bots' })
  relay.addInstance({ id: 'office', name: 'Office Server', bots: [{ id: 'writer', name: 'Writer', description: 'Writes' }] })

  const list = await tool(TOOL_NAMES.list).execute({ refresh: true }, { agent: chief })
  assert.match(list, /Bots on the relay: 2 instances/)
  assert.match(list, /Instance "Office Server": offline, id office/)
  assert.match(list, /- Writer, bot writer: Writes/)

  const sent = await tool(TOOL_NAMES.send).execute({ to: 'writer', text: 'Is the draft ready?' }, { agent: chief })
  assert.match(sent, /^Sent to Writer on "Office Server"\. /)
  const [message] = relay.pending('office')
  assert.equal(message.text, 'Is the draft ready?')
  assert.equal(message.from.botId, 'bot-1')
  assert.equal(message.from.botName, 'Chief')
})

test('a relay message reaches its Bot through DS Bot\'s own prompt path, in its own chat', { skip }, async (t) => {
  const { rt, relay, prompts } = await startRuntime(t, relay => ({ url: relay.url, adminToken: TEST_ADMIN_TOKEN }))
  const instance = await waitFor(() => published(relay), { label: 'the instance did not publish its Bots' })
  relay.offer({
    toInstanceId: instance.id,
    toBotId: 'bot-2',
    text: 'How many are in stock?',
    from: { instanceId: 'office', instanceName: 'Office Server', botId: 'writer', botName: 'Writer' },
  })
  await waitFor(() => prompts.length === 1, { label: 'the message was not delivered to the Bot' })
  const [prompt] = prompts
  assert.equal(prompt.sessionId, rt.chatOf('bot-2'))
  assert.equal(prompt.mode, 'queue')
  assert.match(prompt.requestId, /^relay:[0-9a-f-]{36}$/)
  assert.equal(prompt.content[0].type, 'text')
  assert.ok(prompt.content[0].text.startsWith(`${INBOUND_MARKER}\nFrom: Writer (bot writer) on Office Server (instance office).\n\nHow many are in stock?`))
  // Delivered, so told the relay it may drop it.
  await waitFor(() => relay.pending(instance.id).length === 0)
})

test('DS Bot can switch the plugin off for one Bot, and takes it away altogether when unmounted', { skip }, async (t) => {
  const { rt, relay, chief, scout, namesOf } = await startRuntime(t, relay => ({ url: relay.url, adminToken: TEST_ADMIN_TOKEN }))
  const instance = await waitFor(() => published(relay), { label: 'the instance did not publish its Bots' })

  await rt.pluginEndpoint('bot-toggle', { id: 'dsbot-relay', botId: 'bot-2', enabled: false })
  assert.equal(namesOf(chief).includes(TOOL_NAMES.send), true)
  assert.equal(namesOf(scout).includes(TOOL_NAMES.send), false)
  assert.equal(namesOf(scout).includes(TOOL_NAMES.list), false)

  rt.plugins.unregisterNative('dsbot-relay')
  await rt.reconcilePlugins()
  await delay(50)
  assert.equal(namesOf(chief).includes(TOOL_NAMES.list), false)
  assert.equal(rt.teamTools.some(def => def.name === TOOL_NAMES.list), false)
  // It said goodbye, so nobody waits for an instance that is gone.
  await waitFor(() => instance.online === false)
})

// The repository itself: what gets installed is the package, not the checkout.
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url))

test('the package is a DSH bundle, so DSH mounts it and can show it', { skip }, async (t) => {
  const { appBoot } = await loadDsBot()
  const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8'))
  // A package without this is installed as a plain dependency and never mounted.
  assert.equal(typeof manifest.dsh?.bundle?.patch, 'string')
  const patches = appBoot.bundlePatchPaths(PACKAGE_DIR, manifest.dsh.bundle).flatMap(file => appBoot.loadOverlayPatches('dsh', file))
  const rows = appBoot.composeEntries(patches.filter(patch => patch.insert !== undefined))
  assert.deepEqual(rows.map(({ id, name }) => ({ id, name })), [{ id: 'dsbot-relay', name: 'dsbot-relay' }])
  // It asks for nothing that the running DSH does not have.
  const runtime = appBoot.getDshRuntimeVersion()
  assert.ok(runtime)
  assert.equal(appBoot.evaluatePluginCompatibility(manifest, {}, runtime), undefined)
})

test('what DSH shows of the plugin, read through a link install as a profile has it', { skip }, async (t) => {
  const { appBoot } = await loadDsBot()
  const profile = mkdtempSync(join(tmpdir(), 'dsbot-relay-profile-'))
  mkdirSync(join(profile, 'node_modules'))
  const link = join(profile, 'node_modules', 'dsbot-relay')
  symlinkSync(PACKAGE_DIR, link, 'dir')
  t.after(() => {
    // The link goes first, so nothing below can follow it into the checkout.
    unlinkSync(link)
    rmSync(profile, { recursive: true, force: true })
  })
  const meta = appBoot.readPluginMeta('dsbot-relay', pathToFileURL(join(profile, 'package.json')).href)
  assert.equal(meta?.error, undefined)
  assert.equal(Object.values(meta?.title ?? {}).join(' '), 'DS Bot Relay DS Bot 中继')
  assert.match(Object.values(meta?.description ?? {}).join(' '), /Publishes the Bots of this DS Bot instance to a relay/)
  assert.match(Object.values(meta?.description ?? {}).join(' '), /把本实例的 Bot 发布到中继服务器/)
})


test('the settings page\'s route is served by DS Bot\'s own web channel, and only its owner reaches it', { skip }, async (t) => {
  const dsBot = await loadDsBot()
  const harness = createRequire(join(DSBOT_DIR, 'dev/harness/package.json'))
  const WebServer = (await import(pathToFileURL(harness.resolve('@deepseek-ai/dsh-host-webserver')).href)).default
  const connection = await import(pathToFileURL(harness.resolve('@deepseek-ai/dsh-client-connection')).href)

  const relay = await startFakeRelay()
  const home = mkdtempSync(join(tmpdir(), 'dsbot-relay-route-'))
  const root = new dsBot.Context()
  t.after(async () => {
    await root.fiber.dispose()
    await relay.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  // The connection service keeps its browser-session secret through credentials; a record
  // store of the test's own is enough for it to come up.
  const records = new Map()
  root.provide('credentials', {
    modifyRecord: async (key, change) => {
      const next = await change(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
  })
  // The web server and the connection service DS Bot serves its own API on, as the app mounts them.
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 }).await()
  await root.plugin(connection, { trustedHosts: [] }).await()

  const fake = dsBot.fakeContext()
  Object.assign(fake, {
    pluginManager: { listBundles: async () => [] },
    sessionController: {
      prompt: async () => ({ ok: true }),
      resolveAgent: async () => ({ agent: undefined }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => {} },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
  })
  await dsBot.mountAgentLoopTestDependencies(root)
  for (const key of ['sessions', 'sessionController', 'sessionManager', 'agents', 'llm', 'credentials', 'settings', 'approval', 'workspace', 'commands', 'skills', 'attachments', 'logger', 'pluginManager', 'workspaceRegistry']) {
    if (!root.get(key) && fake[key]) root.provide(key, fake[key])
  }
  const rt = dsBot.createRuntime(root, { home, pluginFetch: async () => { throw new Error('offline in test') } })
  await rt.load()
  await root.plugin({ ...dsBot.plugin, apply: dsBot.plugin.apply }, {}).await()
  await rt.reconcilePlugins()

  // The app's index route, which is where a launch token becomes the session cookie. The test
  // needs the cookie, not the page, so this stand-in does what that route does.
  root.effect(() => root.webServer.register({
    kind: 'exact',
    path: '/',
    handler: (request, response) => {
      if (root.connection.authorizeIndex(request, response)) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end('<!doctype html><title>DS Bot</title>')
      }
    },
  }), 'test: index route')

  // The app's own launch token, exchanged for the browser session cookie the page's calls carry.
  const origin = `http://127.0.0.1:${String(root.webServer.port)}`
  const exchange = await fetch(root.connection.authenticatedUrl(origin), { redirect: 'manual' })
  assert.equal(exchange.status, 303)
  const cookie = exchange.headers.get('set-cookie').split(';')[0]
  const ask = async (body, headers = {}) => fetch(`${origin}/api/dsbot-relay`, {
    method: 'POST',
    headers: { cookie, origin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

  // Without the session cookie there is no route to reach.
  assert.equal((await fetch(`${origin}/api/dsbot-relay`, { method: 'POST', body: '{"endpoint":"status"}' })).status, 401)
  // With it, the page's requests are answered by the plugin's route.
  const before = await ask({ endpoint: 'status' })
  assert.equal(before.status, 200)
  assert.equal(before.headers.get('cache-control'), 'no-store')
  assert.equal((await before.json()).value.state, 'unconfigured')

  const connected = await (await ask({ endpoint: 'connect', payload: { url: relay.url, instanceName: 'Route Test', adminToken: TEST_ADMIN_TOKEN } })).json()
  assert.equal(connected.ok, true)
  assert.equal(connected.value.state, 'online')
  assert.equal(connected.value.instanceName, 'Route Test')
  const instance = relay.instances.get(connected.value.instanceId)
  assert.equal(instance.name, 'Route Test')
  assert.equal(instance.online, true)
  assert.deepEqual(instance.bots, [
    { id: 'bot-1', name: 'Chief', description: 'Lead' },
    { id: 'bot-2', name: 'Scout', description: 'Helper' },
  ])
  // The admin token was used for the registration and for nothing else.
  assert.deepEqual(relay.requests.filter(request => request.token === TEST_ADMIN_TOKEN).map(request => request.path), ['/v1/register'])

  const after = await (await ask({ endpoint: 'status' })).json()
  assert.equal(after.value.state, 'online')
  assert.equal(after.value.registeredAt, relay.url)
  assert.equal(JSON.stringify(after).includes(TEST_ADMIN_TOKEN), false)

  // A request that is not this page's, and one that is not a request at all.
  assert.equal((await (await ask({ endpoint: 'delete-everything' })).json()).error.code, 'unknown-endpoint')
  assert.equal((await (await fetch(`${origin}/api/dsbot-relay`, {
    method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: 'not json',
  })).json()).error.code, 'unknown-endpoint')

  // Another principal never reaches an exact route, whatever it sends: the connection service
  // answers for every peer that is not the app's owner.
  const shared = root.connection.createSharedFetchHandler('/api')
  const guest = await shared.fetch(new Request(`${origin}/api/dsbot-relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"endpoint":"status"}',
  }), { principal: { kind: 'guest' } })
  assert.equal(guest.status, 403)
})

test('the app finds the settings page in the installed package, as a bundle\'s dsBot.ui', { skip }, async (t) => {
  const dsBot = await loadDsBot()
  void dsBot
  const uiPlugins = await import(pathToFileURL(join(DSBOT_DIR, '..', 'app/engine/ui-plugins.js')).href)
  const { plugins, roots } = await uiPlugins.discoverUiPlugins({
    bundles: [{ name: 'dsbot-relay', enabled: true }],
    resolveBundleDir: () => PACKAGE_DIR,
  })
  const descriptor = plugins.find(plugin => plugin.id === 'bundle:dsbot-relay')
  assert.equal(descriptor.error, undefined)
  assert.equal(descriptor.source, 'bundle')
  assert.equal(descriptor.kind, 'esm')
  assert.equal(descriptor.packageName, 'dsbot-relay')
  // Loaded only while Settings is open, with the one service the page uses.
  assert.deepEqual(descriptor.pages, ['settings'])
  assert.deepEqual(descriptor.inject, ['react'])
  assert.equal(descriptor.url, '/api/ui-plugins/files/bundle%3Adsbot-relay/ui/index.js')
  assert.equal(roots.get('bundle:dsbot-relay'), realpathSync(PACKAGE_DIR))
  // A bundle the engine does not take shows no page at all: switched off, missing, or in error.
  for (const bundle of [
    { name: 'dsbot-relay', enabled: false },
    { name: 'dsbot-relay', enabled: true, availability: 'missing' },
    { name: 'dsbot-relay', enabled: true, error: 'incompatible-version' },
  ]) {
    const found = await uiPlugins.discoverUiPlugins({ bundles: [bundle], resolveBundleDir: () => PACKAGE_DIR })
    assert.deepEqual(found.plugins, [], JSON.stringify(bundle))
  }
})

test('a relay message with a file reaches its Bot through DS Bot\'s own attachment path', { skip }, async (t) => {
  const { root, rt, relay, prompts } = await startRuntime(t, relay => ({ url: relay.url, adminToken: TEST_ADMIN_TOKEN }))
  const instance = await waitFor(() => published(relay), { label: 'the instance did not publish its Bots' })
  // The file store DS Bot's chat uses: it takes the bytes and mints a receipt the prompt cites.
  const uploads = []
  root.provide('fileUploads', {
    uploadStream: async ({ sessionId, name, data }) => {
      const chunks = []
      for await (const chunk of data) chunks.push(chunk)
      uploads.push({ sessionId, name, bytes: Buffer.concat(chunks) })
      return { receiptId: `upload-${uploads.length}` }
    },
  })
  const attachment = (name, mimeType, text) => ({ name, mimeType, size: Buffer.byteLength(text), data: Buffer.from(text).toString('base64') })
  relay.offer({
    toInstanceId: instance.id,
    toBotId: 'bot-2',
    text: 'The minutes are attached.',
    from: { instanceId: 'office', instanceName: 'Office Server', botId: 'writer', botName: 'Writer' },
    attachments: [attachment('minutes.txt', 'text/plain', 'agenda')],
  })
  await waitFor(() => prompts.length === 1, { label: 'the message was not delivered to the Bot' })
  const [prompt] = prompts
  assert.equal(prompt.sessionId, rt.chatOf('bot-2'))
  assert.ok(prompt.content[0].text.includes('Attachments: minutes.txt (text/plain, 6 B).'))
  assert.deepEqual(prompt.content.slice(1), [{ type: 'file', receiptId: 'upload-1' }])
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].sessionId, rt.chatOf('bot-2'))
  assert.equal(uploads[0].name, 'minutes.txt')
  assert.equal(uploads[0].bytes.toString(), 'agenda')
  await waitFor(() => relay.pending(instance.id).length === 0)
})

test('send_remote_message carries a file from the Bot\'s own folder to the relay', { skip }, async (t) => {
  const { root, rt, relay, chief, tool } = await startRuntime(t, relay => ({ url: relay.url, adminToken: TEST_ADMIN_TOKEN }))
  await waitFor(() => published(relay), { label: 'the instance did not publish its Bots' })
  relay.addInstance({ id: 'office', name: 'Office Server', bots: [{ id: 'writer', name: 'Writer', description: 'Writes' }] })
  // Reading the directory is what puts the other instance's Bot in reach.
  await tool(TOOL_NAMES.list).execute({ refresh: true }, { agent: chief })

  // The folder DS Bot gives this Bot to work in, as DSH's working directory of the session.
  const folder = mkdtempSync(join(rt.home, 'workspace-'))
  root.provide('workingDirectory', { get: () => folder })
  writeFileSync(join(folder, 'summary.md'), '# done\n')
  const sent = await tool(TOOL_NAMES.send).execute({ to: 'writer', text: 'Here is the summary.', attachments: ['summary.md'] }, { agent: chief })
  assert.match(sent, /^Sent to Writer on "Office Server", with 1 file \(7 B\)\. /)
  const [message] = relay.pending('office')
  assert.equal(message.text, 'Here is the summary.')
  assert.equal(message.attachments.length, 1)
  assert.equal(message.attachments[0].name, 'summary.md')
  assert.equal(message.attachments[0].mimeType, 'text/markdown')
  assert.equal(message.attachments[0].size, 7)
  assert.equal(Buffer.from(message.attachments[0].data, 'base64').toString(), '# done\n')
  // A file outside the Bot's own folder is not quietly sent.
  const outside = join(rt.home, 'outside.txt')
  writeFileSync(outside, 'no')
  assert.match(await tool(TOOL_NAMES.send).execute({ to: 'writer', text: 'x', attachments: [outside] }, { agent: chief }), /^Not sent: ".*outside\.txt" is outside this Bot's working folder/)
})

// ---- maxRemoteStreak approval inside real DS Bot runtime ------------------------------------

function teamWithPermission(permission) {
  const copy = structuredClone(TEAM)
  copy.bots['bot-2'].permission = permission
  return copy
}

const sessionLogs = new WeakMap()
function emitUserMessage(root, sessionId, rpcId) {
  let byId = sessionLogs.get(root)
  if (!byId) { byId = new Map(); sessionLogs.set(root, byId) }
  let log = byId.get(sessionId)
  if (!log) {
    const events = []
    log = {
      events,
      session: { id: sessionId, seq: 0, header: { id: sessionId }, snapshotEvents: () => [...events] },
    }
    byId.set(sessionId, log)
  }
  const event = {
    seq: log.events.length,
    time: Date.now(),
    type: 'user/message',
    data: { content: [{ type: 'text', text: 'turn' }], source: { kind: 'user', rpcId } },
  }
  log.events.push(event)
  log.session.seq = log.events.length
  root.emit('session/event', log.session, event)
}

test('maxRemoteStreak opens an answerable approval, inbox item, and mobile notice in all permission modes', { skip }, async (t) => {
  for (const permission of ['workspace-write', 'danger-full-access', 'review']) {
    const { root, rt, relay, prompts } = await startRuntime(
      t,
      relay => ({ url: relay.url, adminToken: TEST_ADMIN_TOKEN, maxRemoteStreak: 2 }),
      { relayOptions: { leaseMs: 60_000 }, team: teamWithPermission(permission) },
    )
    let llmStreamCalls = 0
    if (root.llm) {
      const originalStream = root.llm.stream?.bind(root.llm)
      root.llm.stream = (...args) => { llmStreamCalls += 1; return originalStream?.(...args) }
    }
    const instance = await waitFor(() => published(relay), { label: `instance did not publish (${permission})` })
    const cursor = rt.noticeCursor()
    const scoutSession = rt.chatOf('bot-2')

    emitUserMessage(root, scoutSession, 'relay:turn-1')
    emitUserMessage(root, scoutSession, 'relay:turn-2')
    relay.offer({
      toInstanceId: instance.id,
      toBotId: 'bot-2',
      text: 'Can we keep iterating?',
      from: { instanceId: 'office', instanceName: 'Office Server', botId: 'writer', botName: 'Writer' },
    })

    const entry = await waitFor(
      () => rt.approvalsView().find(item => item.tool === APPROVAL_TOOL_NAME && item.review?.status !== 'reviewing'),
      { label: `approval entry did not open (${permission})` },
    )
    assert.equal(entry.botId, 'bot-2')
    assert.equal(entry.sessionId, scoutSession)
    assert.equal(entry.tool, APPROVAL_TOOL_NAME)
    assert.equal(entry.answerable, true)
    assert.match(entry.reason, /^"Scout" paused after 2 remote messages in a row \(latest from Writer on "Office Server"\)\./)
    assert.match(entry.displayReason?.zh ?? '', /^“Scout”已连续收到 2 条远程消息（最新来自“Office Server”的 Writer）。/)
    if (permission === 'review') {
      assert.equal(entry.review?.status, 'manual')
      assert.equal(entry.review?.reasonCode, 'evidence-incomplete')
      assert.equal(llmStreamCalls, 0)
    }

    const inbox = rt.inboxView()
    const inboxItem = inbox.items.find(item => item.kind === 'approval' && item.ref === entry.id)
    assert.ok(inboxItem, `inbox approval item missing (${permission})`)
    assert.equal(inboxItem.group, 'decide')
    assert.equal(inboxItem.botId, 'bot-2')
    assert.equal(inboxItem.tool, APPROVAL_TOOL_NAME)

    const { notices } = await rt.mobileEndpoint('notices', { boot: cursor.boot, since: cursor.seq })
    const notice = notices.find(item => item.kind === 'approval' && item.botId === 'bot-2')
    assert.ok(notice, `mobile approval notice missing (${permission})`)
    assert.equal(notice.text, APPROVAL_TOOL_NAME)

    assert.equal(prompts.length, 0)
    assert.equal(relay.pending(instance.id).length, 1)
  }
})

test('answering allow on the streak approval clears the card and inbox and delivers the held message immediately', { skip }, async (t) => {
  const { root, rt, relay, prompts } = await startRuntime(
    t,
    relay => ({ url: relay.url, adminToken: TEST_ADMIN_TOKEN, maxRemoteStreak: 2 }),
    { relayOptions: { leaseMs: 60_000 }, team: teamWithPermission('danger-full-access') },
  )
  const instance = await waitFor(() => published(relay))
  const scoutSession = rt.chatOf('bot-2')

  emitUserMessage(root, scoutSession, 'relay:turn-1')
  emitUserMessage(root, scoutSession, 'relay:turn-2')
  const held = relay.offer({
    toInstanceId: instance.id,
    toBotId: 'bot-2',
    text: 'Please review draft v3.',
    from: { instanceId: 'office', instanceName: 'Office Server', botId: 'writer', botName: 'Writer' },
  })

  const entry = await waitFor(() => rt.approvalsView().find(item => item.tool === APPROVAL_TOOL_NAME))
  assert.equal(rt.inboxView().items.some(item => item.kind === 'approval' && item.ref === entry.id), true)

  const startedAt = Date.now()
  rt.answerApproval(entry.id, 'allow')
  assert.equal(rt.approvalsView().length, 0)
  assert.equal(rt.inboxView().items.length, 0)

  await waitFor(() => prompts.length === 1 && relay.pending(instance.id).length === 0, { timeoutMs: 1_000 })
  assert.ok(Date.now() - startedAt < 500, 'resumed message waited for relay lease')
  assert.equal(prompts[0].sessionId, scoutSession)
  assert.equal(prompts[0].requestId, `relay:${held.id}`)
})

test('answering reject keeps the Bot paused without reopening cards until a user message arrives', { skip }, async (t) => {
  const { root, rt, relay, prompts } = await startRuntime(
    t,
    relay => ({ url: relay.url, adminToken: TEST_ADMIN_TOKEN, maxRemoteStreak: 2 }),
    { relayOptions: { leaseMs: 40 } },
  )
  const instance = await waitFor(() => published(relay))
  const scoutSession = rt.chatOf('bot-2')

  emitUserMessage(root, scoutSession, 'relay:turn-1')
  emitUserMessage(root, scoutSession, 'relay:turn-2')
  const m3 = relay.offer({ toInstanceId: instance.id, toBotId: 'bot-2', text: 'third' })

  const entry = await waitFor(() => rt.approvalsView().find(item => item.tool === APPROVAL_TOOL_NAME))
  rt.answerApproval(entry.id, 'reject')
  assert.equal(rt.approvalsView().length, 0)
  assert.equal(rt.inboxView().items.length, 0)

  const m4 = relay.offer({ toInstanceId: instance.id, toBotId: 'bot-2', text: 'fourth' })
  await delay(180)
  assert.equal(rt.approvalsView().length, 0)
  assert.equal(rt.inboxView().items.length, 0)
  assert.equal(prompts.length, 0)
  assert.equal(relay.pending(instance.id).length, 2)

  emitUserMessage(root, scoutSession, 'user-speaks')
  await waitFor(() => prompts.length === 2 && relay.pending(instance.id).length === 0)
  assert.deepEqual(prompts.map(item => item.requestId), [`relay:${m3.id}`, `relay:${m4.id}`])
})

test('part rollover moves an open streak approval from the old session to the new session', { skip }, async (t) => {
  const { root, rt, relay, prompts } = await startRuntime(
    t,
    relay => ({ url: relay.url, adminToken: TEST_ADMIN_TOKEN, maxRemoteStreak: 2 }),
    { relayOptions: { leaseMs: 60_000 } },
  )
  const instance = await waitFor(() => published(relay))
  const firstSession = rt.chatOf('bot-2')

  emitUserMessage(root, firstSession, 'relay:turn-1')
  emitUserMessage(root, firstSession, 'relay:turn-2')
  const held = relay.offer({ toInstanceId: instance.id, toBotId: 'bot-2', text: 'after rollover' })

  const first = await waitFor(() => rt.approvalsView().find(item => item.tool === APPROVAL_TOOL_NAME))
  assert.equal(first.sessionId, firstSession)

  rt.state.bots['bot-2'].sessionId = 'bot-2-part-2'
  await rt.save()

  const second = await waitFor(() => rt.approvalsView().find(item => item.tool === APPROVAL_TOOL_NAME && item.sessionId === 'bot-2-part-2'))
  assert.notEqual(second.id, first.id)
  assert.equal(rt.approvalsView().length, 1)

  rt.answerApproval(second.id, 'allow')
  await waitFor(() => prompts.length === 1 && relay.pending(instance.id).length === 0, { timeoutMs: 1_000 })
  assert.equal(prompts[0].sessionId, 'bot-2-part-2')
  assert.equal(prompts[0].requestId, `relay:${held.id}`)
})

test('user speaking in the Bot chat closes the open runtime approval card and delivers held messages immediately', { skip }, async (t) => {
  const { root, rt, relay, prompts } = await startRuntime(
    t,
    relay => ({ url: relay.url, adminToken: TEST_ADMIN_TOKEN, maxRemoteStreak: 2 }),
    { relayOptions: { leaseMs: 60_000 } },
  )
  const instance = await waitFor(() => published(relay))
  const scoutSession = rt.chatOf('bot-2')

  emitUserMessage(root, scoutSession, 'relay:turn-1')
  emitUserMessage(root, scoutSession, 'relay:turn-2')
  const held = relay.offer({ toInstanceId: instance.id, toBotId: 'bot-2', text: 'waiting for user' })

  await waitFor(() => rt.approvalsView().length === 1)
  assert.equal(rt.inboxView().items.length, 1)

  const startedAt = Date.now()
  emitUserMessage(root, scoutSession, 'user-wrote-directly')
  assert.equal(rt.approvalsView().length, 0)
  assert.equal(rt.inboxView().items.length, 0)

  await waitFor(() => prompts.length === 1 && relay.pending(instance.id).length === 0, { timeoutMs: 1_000 })
  assert.ok(Date.now() - startedAt < 500)
  assert.equal(prompts[0].requestId, `relay:${held.id}`)
})
