// The settings page inside the app's own UI plugin runtime: the app lists it under Settings
// only once Settings opens, and the page then does what a user does — types the relay's
// address and admin token, connects, reads the roster, removes an instance.
//
// Needs a DS Bot checkout with its test harness (in DS Bot: `npm ci` and `npm run harness`).
// It is looked for in ./DS-Bot, or where DSBOT_DIR points; without it these tests are skipped.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRelayController } from '../src/controller.js'
import { memoryIdentity } from '../src/identity.js'
import { RelayLink } from '../src/relay-link.js'
import { answer } from '../src/route.js'
import { memorySettings } from '../src/settings.js'
import { startFakeRelay, TEST_ADMIN_TOKEN } from './fake-relay.js'
import { collectingLogger, waitFor } from './helpers.js'
import { DSBOT_DIR, loadUi, releaseLoop } from './ui-harness.js'

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url))
const APP_DIR = join(DSBOT_DIR, '..', 'app')
const installed = existsSync(join(DSBOT_DIR, 'dev/harness/node_modules')) && existsSync(join(APP_DIR, 'ui/src/plugin-runtime.js'))
const skip = installed ? false : `no DS Bot checkout with its test harness at ${DSBOT_DIR}`

const BOTS = [{ id: 'chief', name: 'Chief', description: 'Lead' }]

/**
 * The app as far as this page uses it: its UI plugin runtime with the React service, its
 * window (jsdom), and the plugin's route answered by a real controller and relay.
 */
async function open(t, { mayRun } = {}) {
  const ui = await loadUi()
  const relay = await startFakeRelay()
  t.after(() => relay.close())
  const settings = memorySettings()
  const identity = memoryIdentity()
  const controller = createRelayController({
    env: {},
    settings,
    identity,
    mayRun,
    logger: collectingLogger(),
    waitMs: 3_000,
    makeLink: (options, onChange) => new RelayLink({
      ...options,
      version: 'dsbot-relay/test',
      identity,
      localBots: async () => BOTS,
      onInbound: () => true,
      longPollSeconds: 1,
      backoffBaseMs: 20,
      unauthorizedRetryMs: 60,
      pausedCheckMs: 20,
      onChange,
    }),
  })
  t.after(() => controller.stop())

  // The page reaches its back end over the app's API; here that is the route, in-process.
  // Everything else — the link's own requests to the relay — goes where it would have gone.
  const realFetch = globalThis.fetch
  const routeFetch = (handler) => async (url, init) => (String(url).includes('api/dsbot-relay')
    ? handler(url, init)
    : realFetch(url, init))
  globalThis.fetch = routeFetch(async (url, init) => new Response(JSON.stringify(await answer(controller, JSON.parse(init.body))), {
    headers: { 'content-type': 'application/json' },
  }))
  t.after(() => { globalThis.fetch = realFetch })

  const runtime = ui.createPluginRuntime({
    slots: ui.createSlotRegistry(),
    importer: () => import(pathToFileURL(join(PACKAGE_DIR, 'ui/index.js')).href),
  })
  runtime.provide('react', Object.freeze({
    createElement: ui.createElement, Fragment: ui.Fragment,
    useState: ui.useState, useEffect: ui.useEffect, useMemo: ui.useMemo, useCallback: ui.useCallback, useRef: ui.useRef,
  }))
  // As the app registers a profile bundle's UI plugin (dsBot.ui in package.json).
  const dispose = runtime.use({
    id: 'bundle:dsbot-relay',
    name: 'DS Bot Relay',
    pages: ['settings'],
    inject: ['react'],
    url: '/api/ui-plugins/files/bundle%3Adsbot-relay/ui/index.js',
  })
  const container = globalThis.document.createElement('div')
  globalThis.document.body.appendChild(container)
  const root = ui.createRoot(container)
  t.after(async () => {
    await ui.act(async () => root.unmount())
    container.remove()
    dispose()
    runtime.dispose()
    // React's scheduler leaves a MessagePort ref'd, which would keep the test runner open.
    releaseLoop()
  })

  const page = async (props = {}) => {
    runtime.enterPage('settings')
    await waitFor(() => runtime.slots.list('settings.section').length > 0, { label: 'the page was not registered under Settings' })
    const [entry] = runtime.slots.list('settings.section')
    await ui.act(async () => { root.render(ui.createElement(entry.component, props)) })
    return entry
  }
  const text = () => container.textContent
  // Waits for the page to say something. What it says comes from promises its handlers
  // started, so this reads what it renders rather than what a call returned.
  const until = (pattern) => waitFor(() => (pattern.test(container.textContent) ? true : undefined), { label: `the page never said ${pattern}` })
  const find = (selector) => container.querySelector(selector)
  const all = (selector) => [...container.querySelectorAll(selector)]
  const button = (label) => all('button').find(item => item.textContent === label)
  const type = async (input, value) => {
    await ui.act(async () => {
      const set = Object.getOwnPropertyDescriptor(globalThis.HTMLInputElement.prototype, 'value').set
      set.call(input, value)
      input.dispatchEvent(new globalThis.window.Event('input', { bubbles: true }))
    })
  }
  const click = async (element) => {
    assert.ok(element, 'there is no such button')
    await ui.act(async () => { element.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true })) })
  }
  const submit = async (form) => {
    await ui.act(async () => { form.dispatchEvent(new globalThis.window.Event('submit', { bubbles: true, cancelable: true })) })
  }
  // Connecting the way a user does: the form's fields, then its button.
  const connectThroughPage = async ({ url, token, name }) => {
    await type(find('#dsbot-relay-url'), url)
    if (token !== undefined) await type(find('#dsbot-relay-token'), token)
    if (name !== undefined) await type(find('#dsbot-relay-name'), name)
    await submit(find('form'))
    await until(/Connected|Refused by the relay|Relay unreachable/)
  }
  return { ui, relay, settings, identity, controller, runtime, page, text, until, find, all, button, type, click, submit, connectThroughPage, routeFetch }
}

test('the app lists the page under Settings, and loads it only when Settings opens', { skip }, async (t) => {
  const { ui, runtime, page } = await open(t)
  // Nothing is loaded until the user opens Settings: the runtime defers it by `pages`.
  assert.deepEqual(runtime.getSnapshot().map(plugin => plugin.status), ['idle'])
  const entry = await page()
  assert.equal(entry.id, 'dsbot-relay')
  assert.equal(entry.priority, 35)
  assert.equal(entry.meta.label(), 'Relay')
  // And the page's own icon, in the same list.
  const [icon] = runtime.slots.list('settings.section.icon')
  assert.equal(icon.id, 'dsbot-relay')
  // The page's stylesheet went through the app's sanitizer: it is there, with its rules.
  const sheet = ui.sanitizePluginCss((await import('../ui/styles.js')).CSS)
  assert.ok(sheet.includes('.dsbot-relay-card'))
  assert.ok(sheet.includes('@container'))
})

test('with nothing configured the page asks for the address and the admin token, and connects with them', { skip }, async (t) => {
  const { relay, settings, identity, page, text, until, find, button, type, submit } = await open(t)
  await page()
  assert.match(text(), /Not configured/)
  const url = find('#dsbot-relay-url')
  const token = find('#dsbot-relay-token')
  const name = find('#dsbot-relay-name')
  assert.ok(url && token && name)
  // Connecting needs an address, and — for a relay this instance never joined — a token.
  assert.equal(button('Connect').disabled, true)

  await type(url, relay.url)
  assert.equal(button('Connect').disabled, true)
  await type(token, TEST_ADMIN_TOKEN)
  await type(name, 'Office Mac')
  assert.equal(button('Connect').disabled, false)
  await submit(find('form'))

  await until(/Connected/)
  assert.match(text(), /Registered as “Office Mac”/)
  assert.match(text(), /Other instances/)
  assert.match(text(), /Disconnect and unregister/)
  // The token is not left in the form, nor in what the page keeps.
  assert.equal(find('#dsbot-relay-token'), null)
  assert.deepEqual(settings.load(), { url: relay.url, instanceName: 'Office Mac' })
  assert.equal(JSON.stringify(settings.load()).includes(TEST_ADMIN_TOKEN), false)
  // The relay has the instance, with the Bots it publishes.
  const instance = relay.instances.get(identity.load().instanceId)
  assert.equal(instance.name, 'Office Mac')
  assert.equal(instance.online, true)
  assert.deepEqual(instance.bots, BOTS)
})

test('a wrong admin token is said in the page\'s words, and the page asks again', { skip }, async (t) => {
  const { relay, page, text, until, find, type, submit } = await open(t)
  await page()
  await type(find('#dsbot-relay-url'), relay.url)
  await type(find('#dsbot-relay-token'), 'not-the-admin-token')
  await submit(find('form'))
  await until(/rejected the admin token/)
  // Still the form, with the token field empty: what was refused is not kept.
  assert.equal(find('#dsbot-relay-token').value, '')
  assert.equal(relay.count('POST', '/v1/register'), 1)
})

test('the page follows the app\'s language while it is open', { skip }, async (t) => {
  const { ui, page, text, until, runtime } = await open(t)
  globalThis.document.documentElement.lang = 'zh-CN'
  t.after(() => { globalThis.document.documentElement.lang = 'en' })
  const entry = await page()
  assert.equal(entry.meta.label(), '中继服务器')
  assert.match(text(), /未配置/)
  assert.ok(text().includes('中继服务器地址'))
  // Switching language while the page is open: the label and the page change with the app.
  await ui.act(async () => { globalThis.document.documentElement.lang = 'en' })
  await until(/Not configured/)
  assert.equal(runtime.slots.list('settings.section')[0].meta.label(), 'Relay')
})

test('once connected, the page lists the relay\'s instances and removes one with the admin token', { skip }, async (t) => {
  const { ui, relay, page, text, until, all, button, type, click, controller, connectThroughPage } = await open(t)
  relay.addInstance({ id: 'ghost', name: 'Ghost Server', bots: [{ id: 'spook', name: 'Spook', description: '' }] })
  await page()
  await connectThroughPage({ url: relay.url, token: TEST_ADMIN_TOKEN, name: 'Laptop' })
  await until(/Ghost Server/)
  assert.match(text(), /This machine/)
  assert.match(text(), /Bots: Spook/)

  // Removing the other instance: the token is typed per removal, and goes no further than the request.
  const ghost = all('.dsbot-relay-instance').find(item => item.textContent.includes('Ghost Server'))
  await click([...ghost.querySelectorAll('button')].find(item => item.textContent === 'Remove'))
  const token = ghost.querySelector('input[type="password"]')
  assert.ok(token, 'the removal does not ask for the admin token')
  assert.equal([...ghost.querySelectorAll('button')].find(item => item.textContent === 'Remove it').disabled, true)
  await type(token, TEST_ADMIN_TOKEN)
  await click([...ghost.querySelectorAll('button')].find(item => item.textContent === 'Remove it'))
  await waitFor(() => relay.instances.has('ghost') ? undefined : true, { label: 'the instance was not removed' })
  await until(/^(?!.*Ghost Server).*Laptop/s)
  assert.match(text(), /Laptop/)
  // The admin token rests nowhere.
  assert.equal(JSON.stringify(await controller.status()).includes(TEST_ADMIN_TOKEN), false)
  assert.equal(button('Remove') !== undefined, true)
})

test('disconnecting says so, and the page goes back to asking for an address', { skip }, async (t) => {
  const { relay, settings, page, text, until, button, click, controller, connectThroughPage } = await open(t)
  await page()
  await connectThroughPage({ url: relay.url, token: TEST_ADMIN_TOKEN, name: 'Laptop' })
  await until(/Disconnect and unregister/)
  await click(button('Disconnect and unregister'))
  await until(/Not configured/)
  assert.deepEqual(settings.load(), {})
  assert.equal(relay.instances.size, 0)
})

test('a window where the route is not there says so instead of a form that cannot work', { skip }, async (t) => {
  const { page, until, controller, routeFetch } = await open(t)
  // As when the plugin is off, or this window only shows the team: the app's channel has no such route.
  globalThis.fetch = routeFetch(async () => new Response('not found', { status: 404 }))
  await page()
  await until(/not available here/)
  assert.equal(controller.status().state, 'unconfigured')
})

test('a window that only shows the team shows the page, but takes no changes', { skip }, async (t) => {
  let readOnly = true
  const { relay, page, text, find } = await open(t, { mayRun: () => !readOnly })
  readOnly = false
  await page({ readOnly: true })
  assert.match(text(), /only shows the team/)
  assert.equal(find('#dsbot-relay-url').disabled, true)
  assert.equal(relay.requests.length, 0)
})

test('an address the relay was never reached at keeps what was typed, so a typo can be fixed', { skip }, async (t) => {
  const { createServer } = await import('node:http')
  const { page, until, find, type, submit } = await open(t)
  // A port with nothing listening on it.
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))

  await page()
  await type(find('#dsbot-relay-url'), `http://127.0.0.1:${port}`)
  await type(find('#dsbot-relay-token'), 'a-token-that-was-never-sent')
  await submit(find('form'))
  await until(/Relay unreachable/)
  // Nothing was asked of the relay, so the token is still there for the corrected address.
  assert.equal(find('#dsbot-relay-token').value, 'a-token-that-was-never-sent')
})
