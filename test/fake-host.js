// DS Bot's plugin host and runtime, as far as this plugin uses them.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { format } from 'node:util'
import { PLUGIN_ID } from '../src/plugin.js'
import { TEST_ADMIN_TOKEN } from './fake-relay.js'

export const BOTS = {
  chief: { id: 'chief', name: 'Chief', role: 'Lead', sessionId: 's-chief' },
  scout: { id: 'scout', name: 'Scout', role: '', sessionId: 's-scout' },
}
export const LISTINGS = [
  { id: 'chief', name: 'Chief', description: 'Lead' },
  { id: 'scout', name: 'Scout', description: '' },
]
/** The environment of a plugin that gets its relay from the environment: the admin token is there, and the address is the test's to add. */
export const ENV = { DSBOT_RELAY_URL: undefined, DSBOT_RELAY_ADMIN_TOKEN: TEST_ADMIN_TOKEN }

/** A home folder, gone when the test is. */
export function homeFor(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-relay-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  return home
}

/**
 * `api` adds the channel the standalone app serves its API on, which the settings page's
 * route goes through; `register` may be replaced to make that channel misbehave.
 * `approval` adds `ctx.waterfall` for `approval/request` ('manual' for deferred settlement,
 * a string outcome, or a handler function).
 */
export function fakeHost(home, { bots = BOTS, readOnly, api = false, register, folder, approval } = {}) {
  const tools = new Map()
  const disposers = []
  const saved = new Set()
  const listeners = new Map()
  const prompts = []
  const warnings = []
  const inboxSources = new Set()
  const approvals = []
  let inboxChanges = 0
  let reason = readOnly
  let closed = false
  const rt = {
    state: { bots: structuredClone(bots) },
    load: async () => {},
    warn: (template, ...args) => warnings.push(format(template, ...args)),
    readOnly: () => reason,
    botOf: id => rt.state.bots[id],
    chatOf: id => rt.state.bots[id]?.sessionId ?? id,
    selfOf: sessionId => Object.values(rt.state.bots).find(bot => bot.sessionId === sessionId)?.id,
    chatOwners: new Map(),
    statusOf: () => 'idle',
    // The folder a Bot works in; files it sends with a message are resolved against it.
    sessionFolder: () => folder,
    onSaved: (listener) => { saved.add(listener); return () => saved.delete(listener) },
    addInboxSource: (source) => {
      inboxSources.add(source)
      return () => { inboxSources.delete(source) }
    },
    inboxChanged: () => { inboxChanges += 1 },
    sendUser: async (request) => {
      if (closed) throw new Error('that chat cannot be written to')
      prompts.push(request)
      return { sessionId: request.sessionId, requestId: request.requestId, durable: false }
    },
  }
  const own = () => { rt.chatOwners = new Map(Object.values(rt.state.bots).map(bot => [bot.sessionId, bot.id])) }
  own()
  const routes = new Map()
  const waterfall = approval === undefined ? undefined : async (event, request, fallback) => {
    if (event !== 'approval/request') return fallback?.()
    if (approval === 'manual') {
      return new Promise((resolve) => {
        let settled = false
        const settle = (outcome) => {
          if (settled) return
          settled = true
          record.settled = true
          record.outcome = outcome
          resolve(outcome)
        }
        const record = { request, resolve: settle, settled: false, outcome: undefined }
        approvals.push(record)
        if (request.signal?.aborted) {
          settle('cancelled')
          return
        }
        request.signal?.addEventListener('abort', () => settle('cancelled'), { once: true })
      })
    }
    const record = { request, settled: true, outcome: undefined }
    approvals.push(record)
    if (typeof approval === 'function') {
      const outcome = await approval(request, fallback)
      record.outcome = outcome
      return outcome
    }
    record.outcome = approval
    return approval
  }
  const host = {
    rt,
    ctx: {
      logger: { info() {} },
      on: (name, listener) => {
        listeners.set(name, [...(listeners.get(name) ?? []), listener])
        return () => listeners.set(name, (listeners.get(name) ?? []).filter(item => item !== listener))
      },
      ...(waterfall !== undefined ? { waterfall } : {}),
      // As the connection service does: one route per path, taken back by the disposer it returns.
      ...(api ? { connection: { fetch: {
        register: register ?? ((route) => {
          if (routes.has(route.path)) throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`)
          routes.set(route.path, route)
          return async () => { routes.delete(route.path) }
        }),
      } } } : {}),
    },
    defineTool: spec => spec,
    registerTool: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) },
    unregisterTool: name => tools.delete(name),
    addSystemPrompt: (text) => { host.prompt = text },
    onDispose: fn => disposers.push(fn),
    pluginDataDir: () => join(home, 'plugin-data', PLUGIN_ID),
  }
  return {
    host, rt, tools, saved, listeners, prompts, warnings, routes, approvals, inboxSources,
    inboxChanges: () => inboxChanges,
    inboxItems: () => [...inboxSources].flatMap(source => source()),
    setReadOnly: (value) => { reason = value },
    closeChats: () => { closed = true },
    addBot: (bot) => { rt.state.bots[bot.id] = bot; own() },
    deleteBot: (id) => { delete rt.state.bots[id]; own() },
    rolloverBot: (id, sessionId) => { if (rt.state.bots[id]) { rt.state.bots[id].sessionId = sessionId; own() } },
    // What DSH tells the host once a prompt was taken: a user/message on the session it went to.
    userMessage: (sessionId, rpcId) => {
      for (const listener of listeners.get('session/event') ?? []) listener({ id: sessionId }, { type: 'user/message', data: { source: { kind: 'user', rpcId } } })
    },
    // What the settings page does: a POST to the plugin's route.
    async ask(endpoint, payload) {
      const route = routes.get('/api/dsbot-relay')
      assert.ok(route, 'the route is not registered')
      assert.deepEqual([...route.methods], ['POST'])
      const response = await route.fetch(new Request('http://app/api/dsbot-relay', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint, payload: payload ?? null }),
      }))
      return response.json()
    },
    dispose: async () => { for (const dispose of disposers.reverse()) await dispose() },
  }
}
