// What the relay settings page asks for and what it changes. The page is the standalone DS
// Bot app's own window (see ui/), which reaches this over the route in route.js.
//
// Two rules hold for everything here. The admin token is used for the request it was given
// for and then dropped: it rests on disk nowhere, and the instance keeps a token of its own.
// And a refusal is an answer the page can act on, so it carries a code rather than a stack.
import { RelayApiError, RelayClient, explainError } from './client.js'
import { parseRelayUrl, resolveConfig } from './config.js'
import { INSTANCE_ID_PATTERN, INSTANCE_NAME_MAX } from './protocol.js'
import { VERSION } from './version.js'

/** How long "connect" waits for the relay's first answer before reporting how things stand. */
const CONNECT_WAIT_MS = 20_000
/** The states in which a connection has made up its mind, for now. */
const SETTLED = new Set(['online', 'unauthorized', 'offline', 'paused', 'stopped'])
const REJECTED = [401, 403]

/** A request the page can do something about. `code` says what; `message` is the line the log has. */
export class Refused extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'Refused'
    this.code = code
  }
}

/**
 * `settings` and `identity` are the stores of src/settings.js and src/identity.js.
 * `makeLink(options)` makes the connection of src/relay-link.js. `mayRun()` says whether
 * this host may act for the team; one that may not is shown the page but changes nothing.
 * `onConfigured()` is called whenever a relay is configured, which is when the Bots have
 * something to be told about it.
 */
export function createRelayController({
  pluginConfig = {},
  env = process.env,
  settings,
  identity,
  makeLink,
  mayRun = () => true,
  onConfigured = () => {},
  logger = { info() {}, warn() {}, error() {} },
  fetch,
  waitMs = CONNECT_WAIT_MS,
}) {
  const watchers = new Set()
  let link
  let config = resolveConfig(pluginConfig, env)

  /** What is in effect: what the settings page holds, then the plugin config, then the environment. */
  function resolve() {
    return resolveConfig({ ...pluginConfig, ...settings.load() }, env)
  }

  function changed(current) {
    // The page's admin token did its work once the relay knows this instance. It is not kept.
    if (current.pageToken && current.status.state === 'online') {
      current.adminToken = undefined
      current.pageToken = false
    }
    for (const watcher of watchers) watcher(current)
  }

  /** Connects when a relay is configured and this host may act for the team. `adminToken` is one the settings page just received. */
  function start(adminToken) {
    config = resolve()
    if (!config.url || !config.enabled) {
      if (config.problem !== undefined) logger.warn(config.problem)
      return undefined
    }
    onConfigured(config)
    if (!mayRun()) return undefined
    if (config.insecure) {
      logger.warn(`the relay at ${config.url} is plain http, so the instance token and every message travel unencrypted`)
    }
    const current = makeLink({ ...config, adminToken: adminToken ?? config.adminToken }, () => changed(current))
    current.pageToken = adminToken !== undefined && config.adminToken === undefined
    link = current
    current.start()
    return current
  }

  /** The link is made anew: the old one's goodbye goes out behind it, as a relay that does not answer must not hold up the new one. */
  function restart(adminToken) {
    const previous = link
    link = undefined
    if (previous) void previous.stop()
    return start(adminToken)
  }

  /** Resolves when the connection has made up its mind, or when the page has waited long enough. */
  function settled(current) {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        watchers.delete(check)
        resolve()
      }
      const check = (which) => {
        if (which === current && SETTLED.has(current.status.state)) finish()
      }
      const timer = setTimeout(finish, waitMs)
      timer.unref?.()
      watchers.add(check)
      check(current)
    })
  }

  function status() {
    // Read again: the page may be asking right after its settings were cleared.
    config = resolve()
    const current = link
    const live = current?.status ?? {}
    const page = settings.load()
    const stored = identity.load()
    // Other instances' Bots as last read, for the page to list under the connection.
    const remote = (current?.cachedDirectory()?.instances ?? [])
      .filter(instance => instance.id !== live.instanceId)
      .flatMap(instance => instance.bots.map(bot => ({
        instanceId: instance.id,
        instanceName: instance.name,
        online: instance.online,
        botId: bot.id,
        name: bot.name,
        description: bot.description,
      })))
    return {
      version: VERSION,
      state: current ? live.state : config.url ? (config.enabled ? 'idle' : 'disabled') : 'unconfigured',
      url: config.url,
      instanceName: live.instanceName ?? config.instanceName,
      instanceId: live.instanceId,
      lastError: live.lastError,
      failure: live.failure,
      remoteInstances: live.remoteInstances ?? 0,
      remoteBots: remote,
      insecure: config.insecure,
      problem: config.problem,
      readOnly: !mayRun(),
      // What the page itself holds, as its form was left.
      settings: { url: page.url, instanceName: page.instanceName },
      // Said as booleans: whether a token would be asked for is all the page may know of them.
      adminTokenConfigured: config.adminToken !== undefined,
      tokenConfigured: config.token !== undefined,
      // Where this instance registered before, when it did: joining that relay again needs no admin token.
      registeredAt: stored !== null ? stored.url : undefined,
    }
  }

  return {
    get link() {
      return link
    },
    /** What the tools and the prompt go by; read again as the page changes it. */
    get config() {
      return config
    },
    status,
    changed,
    onChange(watcher) {
      watchers.add(watcher)
      return () => watchers.delete(watcher)
    },
    /** Called when the plugin mounts. Nothing starts without a relay, and nothing goes wrong either. */
    start: () => start(),
    async connect({ url, instanceName, adminToken } = {}) {
      const parsed = parseRelayUrl(url)
      if (parsed.url === undefined || parsed.problem !== undefined) {
        throw new Refused('invalid-url', parsed.problem ?? 'Enter the relay\'s address.')
      }
      if (!mayRun()) {
        throw new Refused('read-only', 'This DS Bot shows the team but cannot act for it, so it cannot connect to a relay. Use the DS Bot that can.')
      }
      const token = secret(adminToken, 1000) ?? config.adminToken
      const stored = identity.load()
      if (token === undefined && config.token === undefined && stored?.url !== parsed.url) {
        throw new Refused('admin-token-required', 'This instance is not registered at that relay yet. Enter its admin token; it authorises the registration and is not kept.')
      }
      // The page's form is the whole of the settings: an empty name means the default one.
      const name = cleanName(instanceName)
      settings.save({ url: parsed.url, ...(name !== undefined ? { instanceName: name } : {}) })
      const current = restart(token)
      if (current === undefined) return status()
      await settled(current)
      // The relay refused the registration. Asking again with what it just refused gets nobody anywhere, so the attempt ends here, and what was refused is not kept.
      if (link === current && current.pageToken && current.status.state === 'unauthorized') {
        current.halt()
        current.adminToken = undefined
        current.pageToken = false
      }
      return status()
    },
    /** "Disconnect" on the page: this instance leaves the relay and the page forgets the relay. */
    async disconnect() {
      const current = link
      link = undefined
      const left = current ? await current.leave() : false
      settings.clear()
      // The relay let this instance go, so it will not know its token again: keeping the identity would only promise otherwise.
      if (left) identity.clear()
      return status()
    },
    /** Every instance on the relay, this one included. `refresh` asks the relay rather than the last reading. */
    async directory({ refresh = false } = {}) {
      const current = link
      if (!current) throw new Refused('not-connected', 'This instance is not connected to a relay.')
      const read = refresh === true ? null : current.cachedDirectory()
      const found = read ?? await current.readDirectory(true).catch(() => {
        throw new Refused('not-connected', 'This instance is not connected to the relay.')
      })
      return { selfId: current.instanceId, instances: found.instances }
    },
    /** Removes an instance from the relay, with its Bots and what waits for them. The admin token comes with the request and goes with it. */
    async removeInstance({ id, adminToken } = {}) {
      const token = secret(adminToken, 1000)
      if (token === undefined) throw new Refused('admin-token-required', 'Send the relay\'s admin token as "adminToken".')
      if (typeof id !== 'string' || !INSTANCE_ID_PATTERN.test(id) || id.length > 128) throw new Refused('bad-request', 'That is not an instance id.')
      if (!config.url) throw new Refused('not-connected', 'This instance is not connected to a relay.')
      const admin = new RelayClient({ baseUrl: config.url, token, fetch })
      try {
        await admin.removeInstance(id)
      } catch (error) {
        if (error instanceof RelayApiError) {
          if (REJECTED.includes(error.status)) throw new Refused('admin-token-rejected', 'The relay rejected the admin token.')
          if (error.status === 404) throw new Refused('not-found', 'The relay has no instance with that id, or is not a relay at all.')
          throw new Refused('relay-error', explainError(error))
        }
        throw new Refused('unreachable', explainError(error))
      }
      const current = link
      if (current) await current.readDirectory(true).catch(() => undefined)
      return status()
    },
    /** Called when the plugin unmounts. */
    async stop() {
      const current = link
      link = undefined
      if (current) await current.stop()
    },
  }
}

function secret(value, max) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, max) : undefined
}

/** The name the page typed: on one line, as long as the relay takes, and nothing when left empty. */
function cleanName(value) {
  if (typeof value !== 'string') return undefined
  const name = value.replace(/[\t\r\n\v\f]+/g, ' ').trim().slice(0, INSTANCE_NAME_MAX)
  return name === '' ? undefined : name
}
