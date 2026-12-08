// This instance's connection to the relay.
//
// The relay never calls in. The instance keeps one long-poll request open at all times and the
// relay answers it as soon as something arrives, so a message crossing instances costs one
// poll's latency and needs no inbound port, public address or WebSocket on this side.
import { randomBytes, randomUUID } from 'node:crypto'
import { RelayApiError, RelayClient, explainError } from './client.js'
import {
  INSTANCE_ID_PATTERN,
  INSTANCE_NAME_MAX,
  RELAY_LONG_POLL_SECONDS,
  RELAY_MAX_BOTS_PER_INSTANCE,
  isRelayMessage,
  normalizeDirectory,
} from './protocol.js'

/** How often the Bots are published again and the directory read again, whatever else happened. */
const DIRECTORY_REFRESH_MS = 30_000
/** A directory read asked for on demand is never made more often than this. */
const DIRECTORY_MIN_INTERVAL_MS = 2_000
/** A burst of team changes is published as one request. */
const SYNC_DEBOUNCE_MS = 300
/** How long to wait after the relay refused this instance, before asking again. */
const UNAUTHORIZED_RETRY_MS = 60_000
const MAX_BACKOFF_MS = 30_000
const BACKOFF_BASE_MS = 1_000
/** How often a host that may not act for the team looks whether it may again. */
const PAUSED_CHECK_MS = 2_000
/** The relay's answers that mean it does not know this instance's token. */
const REJECTED = [401, 403, 404]

/**
 * The relay is reached and refuses this instance, and nothing here can change that by itself.
 * `code` says what is missing, in terms a settings page can word; `status` is the relay's
 * answer when it gave one.
 */
export class RelayRejected extends Error {
  constructor(message, code = 'refused', status = undefined) {
    super(message)
    this.name = 'RelayRejected'
    this.code = code
    this.status = status
  }
}

/** Why the connection is not up, for a settings page: a code it can word, and the line the log has. */
export function failureOf(error, code) {
  if (error instanceof RelayRejected) return { code: error.code, status: error.status, message: error.message }
  if (error instanceof RelayApiError) return { code: code ?? 'relay-error', status: error.status, message: explainError(error) }
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return { code: 'timeout', message: explainError(error) }
  return { code: code ?? 'unreachable', message: explainError(error) }
}

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

export class RelayLink {
  constructor(options) {
    this.url = String(options.url).replace(/\/+$/, '')
    this.instanceName = oneLine(options.instanceName).slice(0, INSTANCE_NAME_MAX) || 'ds-bot'
    /** What the instance tells the relay about itself; the directory shows it to everyone. */
    this.version = options.version
    /** Authorises the one request that registers. It is never written to disk. */
    this.adminToken = options.adminToken || undefined
    /** An instance token from the configuration, used as is instead of a stored one. */
    this.fixedToken = options.token || undefined
    this.instanceIdOption = cleanInstanceId(options.instanceId)
    /** `{ load(), save() }`: where the instance's id and token rest between runs. */
    this.identity = options.identity
    /** The Bots this instance publishes, read fresh each time the relay's copy is brought up to date. */
    this.localBots = options.localBots
    /**
     * Handles a message the relay holds for one of this instance's Bots. Return true (or
     * nothing) to acknowledge it, false to leave it for a later poll; throw when it could not
     * be handled, which leaves it unacknowledged too.
     */
    this.onInbound = options.onInbound
    /** Called after the status or the cached directory changed. */
    this.onChange = options.onChange ?? (() => {})
    /** False keeps this host away from the relay, so it takes none of the messages meant for the team. */
    this.canRun = options.canRun ?? (() => true)
    this.logger = options.logger ?? quiet
    this.fetch = options.fetch
    this.now = options.now ?? (() => Date.now())
    this.longPollSeconds = options.longPollSeconds ?? RELAY_LONG_POLL_SECONDS
    this.backoffBaseMs = options.backoffBaseMs ?? BACKOFF_BASE_MS
    this.unauthorizedRetryMs = options.unauthorizedRetryMs ?? UNAUTHORIZED_RETRY_MS
    this.pausedCheckMs = options.pausedCheckMs ?? PAUSED_CHECK_MS

    this.running = false
    // Goes up on every stop and reconnect: a request that comes back with an older number was out for an instance that is gone.
    this.generation = 0
    this.client = null
    this.verified = false
    this.instanceId = undefined
    this.ownIdentity = null
    /** When this instance last registered. Two within one wait means something is wrong that registering cannot fix. */
    this.registrations = []
    // True once a whole poll round went well on the current connection: only then is a refusal a surprise worth rejoining for at once.
    this.healthy = false
    // The listings the relay last took, as text: publishing again is skipped while they are the same.
    this.published = undefined
    this.directoryCache = null
    this.directoryVersion = null
    this.failures = 0
    this.pollAbort = null
    this.syncTimer = null
    this.wakeUp = null
    this.status = { state: 'idle', url: this.url, instanceName: this.instanceName }
  }

  /** The directory as last read from the relay, without asking it again. */
  cachedDirectory() {
    return this.directoryCache
  }

  /**
   * Other instances and their Bots. A copy younger than a couple of seconds is returned as it
   * is; `force` reads again. Throws when the relay cannot be reached and nothing was ever read.
   */
  async readDirectory(force = false) {
    const client = this.client
    if (!client) throw new Error('This instance is not connected to the relay.')
    const fresh = this.directoryCache !== null && this.now() - this.directoryCache.fetchedAt < DIRECTORY_MIN_INTERVAL_MS
    if (!force && fresh) return this.directoryCache
    const response = await client.directory()
    // A read that came back after a reconnect still describes the relay, so it is kept.
    this.directoryCache = { instances: normalizeDirectory(response), fetchedAt: this.now() }
    this.onChange()
    return this.directoryCache
  }

  /** Queues a message on the relay for the instance that holds `toBotId`, with any files it carries. */
  async send({ toBotId, text, from, attachments }) {
    const client = this.client
    if (!client || !this.verified) throw new Error('This instance is not connected to the relay.')
    // The relay refuses a sender it has not been told about, so the Bots are published first when they changed.
    await this.syncBots(client)
    if (client !== this.client) throw new Error('The connection to the relay changed while sending. Try again.')
    return client.send({
      id: randomUUID(),
      from: { instanceId: this.instanceId, instanceName: this.instanceName, ...from },
      toBotId,
      text,
      ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {}),
      sentAt: this.now(),
    })
  }

  /** Acknowledges messages delivered outside the active poll loop (e.g. after user approval). */
  async ack(ids) {
    const client = this.client
    if (!client || !this.verified || !Array.isArray(ids) || ids.length === 0) return
    const valid = ids.filter(id => typeof id === 'string' && id !== '')
    if (valid.length === 0) return
    await client.ack(valid)
  }

  /** Connects and keeps polling until `stop()`. */
  start() {
    if (this.running) return
    this.running = true
    this.set({ state: 'connecting', lastError: undefined, failure: undefined })
    void this.run().catch(error => {
      // A bug in this loop must not leave the instance silently offline.
      this.set({ state: 'offline', lastError: explainError(error), failure: failureOf(error) })
      this.logger.error(`the connection to the relay stopped: ${explainError(error)}`)
    })
  }

  async stop() {
    this.running = false
    this.generation++
    this.clearSyncTimer()
    this.pollAbort?.abort()
    this.wake()
    const client = this.client
    const verified = this.verified
    this.client = null
    this.verified = false
    // Say goodbye, so other instances do not show this one as online until it times out.
    if (client && verified) await client.pause().catch(() => undefined)
    this.set({ state: 'stopped', lastError: undefined, failure: undefined })
  }

  /**
   * Stops without a word to the relay and without touching the status: a settings page that
   * ended the attempt shows why it ended, which `stop()` would clear.
   */
  halt() {
    this.running = false
    this.generation++
    this.clearSyncTimer()
    this.pollAbort?.abort()
    this.wake()
    this.client = null
    this.verified = false
  }

  /**
   * Leaves the relay for good, as the settings page's "disconnect" means: the instance's Bots
   * leave the directory and what was queued for them is dropped. Says with its answer whether
   * the relay confirmed it, which is when the stored identity has become worthless.
   */
  async leave() {
    const client = this.client
    this.running = false
    this.generation++
    this.clearSyncTimer()
    this.pollAbort?.abort()
    this.wake()
    this.client = null
    this.verified = false
    this.directoryCache = null
    let left = false
    const token = client ? client.token : this.storedToken()
    if (token) {
      try {
        await new RelayClient({ baseUrl: this.url, token, fetch: this.fetch }).unregister()
        left = true
      } catch (error) {
        // An answer that does not know this instance means it is not on the relay. Anything else, an outage or no answer at all, leaves it there.
        left = error instanceof RelayApiError && REJECTED.includes(error.status)
        this.logger.warn(`could not leave the relay: ${explainError(error)}`)
      }
    }
    this.set({ state: 'stopped', instanceId: undefined, lastError: undefined, failure: undefined, remoteInstances: 0, remoteBots: 0 })
    return left
  }

  /** The token this instance is known by on this relay, when it registered here before. */
  storedToken() {
    const stored = this.identity?.load() ?? this.ownIdentity ?? null
    return this.fixedToken ?? (stored?.url === this.url ? stored.token : undefined)
  }

  /** Publishes the local Bots shortly from now, collapsing a burst of changes into one request. */
  requestSync() {
    if (!this.running || !this.client || !this.verified || this.syncTimer) return
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null
      void this.syncNow()
    }, SYNC_DEBOUNCE_MS)
    this.syncTimer.unref?.()
  }

  // ---- connection loop --------------------------------------------------------------------

  async run() {
    while (this.running) {
      if (!this.canRun()) {
        await this.suspend()
        await this.sleep(this.pausedCheckMs)
        continue
      }
      const round = this.generation
      try {
        let known
        if (this.client === null) known = await this.establish()
        if (!this.alive(round)) continue
        if (!this.verified) await this.verify(this.client, known)
      } catch (error) {
        if (!this.alive(round)) continue
        if (error instanceof RelayRejected) {
          this.set({ state: 'unauthorized', lastError: error.message, failure: failureOf(error) })
          this.logger.warn(error.message)
          await this.sleep(this.unauthorizedRetryMs)
        } else if (this.client === null) {
          // Nothing to rejoin with, or nothing came back: wait, then try again from the start.
          await this.backOff(error)
        } else {
          await this.failed(this.client, error)
        }
        continue
      }
      if (this.alive(round)) await this.pollRound(round)
    }
  }

  /** One long poll, then what its answer asks for. */
  async pollRound(round) {
    const client = this.client
    try {
      this.pollAbort = new AbortController()
      const response = await client.poll(this.longPollSeconds, this.pollAbort.signal)
      this.pollAbort = null
      // Stopped or reconnected while the poll was out: what follows acts for the team, which may no longer be this host's to act for.
      if (!this.alive(round) || client !== this.client) return
      // The right to act may have gone while the poll was out; the top of the loop then lets go of the relay.
      if (!this.canRun()) return
      await this.deliver(client, response?.messages)
      if (!this.alive(round) || client !== this.client) return
      // Every poll says how often the directory changed since the relay started. A new number means it is worth reading again now.
      if (Number.isFinite(response?.directoryVersion) && response.directoryVersion !== this.directoryVersion) {
        this.directoryVersion = response.directoryVersion
        await this.readDirectory(true, client)
      }
      if (this.now() - (this.directoryCache?.fetchedAt ?? 0) >= DIRECTORY_REFRESH_MS) {
        await this.syncBots(client)
        await this.readDirectory(true, client)
      }
      this.failures = 0
      this.healthy = true
      this.set({ state: 'online', lastError: undefined, failure: undefined })
    } catch (error) {
      this.pollAbort = null
      if (!this.alive(round) || client !== this.client) return
      await this.failed(client, error)
    }
  }

  /**
   * Finds a token the relay knows, or makes one: the stored one, the configured one, or a
   * fresh registration. Returns what the relay says of the instance, when it was asked.
   */
  async establish() {
    const stored = this.identity?.load() ?? this.ownIdentity ?? null
    const here = stored !== null && stored.url === this.url ? stored : null
    const token = this.fixedToken ?? here?.token
    if (token) {
      const client = this.newClient(token)
      let me
      let rejected = false
      try {
        me = await client.me()
      } catch (error) {
        if (!(error instanceof RelayApiError) || !REJECTED.includes(error.status)) throw error
        if (this.fixedToken) {
          throw new RelayRejected('The relay does not know the instance token from the configuration. Register this instance again, or remove the token so that a new one is made.', 'token-unknown', error.status)
        }
        rejected = true
      }
      if (!rejected) {
        if (!this.running) return undefined
        this.adopt(client)
        return me
      }
    }
    await this.register(stored)
    return undefined
  }

  /** Registers with the admin token and keeps the token the relay was given. */
  async register(stored) {
    if (!this.adminToken) {
      throw new RelayRejected(stored !== null && stored.url !== this.url
        ? 'The relay address changed, and joining the new relay needs the admin token once. Enter it on the relay settings page, or set DSBOT_RELAY_ADMIN_TOKEN and reload.'
        : 'The relay does not know this instance yet, and joining needs the admin token once. Enter it on the relay settings page, or set DSBOT_RELAY_ADMIN_TOKEN and reload.', 'admin-token-required')
    }
    const now = this.now()
    this.registrations = this.registrations.filter(at => now - at < this.unauthorizedRetryMs)
    if (this.registrations.length >= 2) {
      throw new RelayRejected('The relay let this instance register twice in the last minute and does not keep it. Waiting before trying again.', 'register-loop')
    }
    const instanceId = this.instanceIdOption ?? stored?.instanceId ?? `dsbot-${randomBytes(8).toString('hex')}`
    // The instance picks its own long-lived secret; the relay stores only a hash of it.
    const token = randomBytes(32).toString('base64url')
    if (stored !== null && stored.url !== this.url) {
      // A different relay than the one this identity was made for: leave that one, or its directory keeps this instance and its Bots.
      const old = new RelayClient({ baseUrl: stored.url, token: stored.token, fetch: this.fetch })
      await old.unregister().catch(error => this.logger.warn(`could not leave the relay at ${stored.url}: ${explainError(error)}`))
    }
    // Registering again on the same relay replaces this instance's own entry, which the relay allows only with its current token.
    const sameInstance = stored !== null && stored.url === this.url && stored.instanceId === instanceId
    const admin = new RelayClient({ baseUrl: this.url, token: this.adminToken, fetch: this.fetch })
    try {
      await admin.register(instanceId, this.instanceName, token, sameInstance ? stored.token : undefined)
    } catch (error) {
      if (error instanceof RelayApiError && error.status >= 400 && error.status < 500 && error.status !== 429) {
        throw new RelayRejected(`The relay refused to register this instance: ${error.message}`, registerRefusal(error.status), error.status)
      }
      throw error
    }
    this.registrations.push(now)
    this.ownIdentity = { instanceId, token, url: this.url }
    try {
      this.identity?.save(this.ownIdentity)
    } catch (error) {
      this.logger.warn(`could not store the instance token (${explainError(error)}); this instance registers again after a restart`)
    }
    this.logger.info(`registered with the relay as "${this.instanceName}" (${instanceId})`)
    if (!this.running) return
    this.adopt(this.newClient(token))
  }

  /** Confirms the relay knows this instance, then publishes the Bots and reads the directory. */
  async verify(client, known) {
    const me = known ?? await client.me()
    if (client !== this.client) return
    this.instanceId = me.id
    // A change made while the connection was down never reached the relay; apply it now.
    if (me.name !== this.instanceName || me.version !== this.version) {
      await client.updateProfile({ name: this.instanceName, version: this.version })
        .catch(error => this.logger.warn(`could not update the instance's profile: ${explainError(error)}`))
    }
    this.verified = true
    await this.syncBots(client)
    if (client !== this.client) return
    await this.readDirectory(true, client)
    if (client !== this.client) return
    this.failures = 0
    this.set({ state: 'online', instanceId: me.id, instanceName: me.name, lastError: undefined, failure: undefined })
    this.logger.info(`connected to the relay as "${me.name}"`)
  }

  async deliver(client, raw) {
    const acked = []
    for (const message of Array.isArray(raw) ? raw : []) {
      const id = typeof message?.id === 'string' ? message.id : undefined
      if (!isRelayMessage(message)) {
        // Nothing can be done with it. Acknowledging lets the relay drop it instead of offering it until it expires.
        if (id === undefined) continue
        this.logger.warn(`dropping a malformed relay message ${id}`)
        acked.push(id)
        continue
      }
      try {
        if (await this.onInbound(message) !== false) acked.push(message.id)
      } catch (error) {
        // Left unacknowledged on purpose: the relay offers it again.
        this.logger.error(`relay message ${message.id} was not accepted: ${explainError(error)}`)
      }
      // Stopped or reconnected meanwhile: the rest is still leased, and comes back with a later poll.
      if (client !== this.client) break
    }
    if (acked.length > 0 && client === this.client) await client.ack(acked)
  }

  /** Publishes the local Bots when they differ from what the relay last took. */
  async syncBots(client) {
    const all = await this.localBots()
    const bots = all.length > RELAY_MAX_BOTS_PER_INSTANCE ? all.slice(0, RELAY_MAX_BOTS_PER_INSTANCE) : all
    if (bots.length < all.length) {
      this.logger.warn(`${all.length} Bots exceed the ${RELAY_MAX_BOTS_PER_INSTANCE} the relay takes from one instance; ${all.length - bots.length} are not published`)
    }
    const listings = JSON.stringify(bots)
    if (this.published === listings) return
    const result = await client.syncBots(bots)
    this.published = listings
    const conflicted = Array.isArray(result?.conflicted) ? result.conflicted : []
    if (conflicted.length > 0) {
      // Another instance already owns these ids. Refusing them keeps messages for that Bot going to its real owner.
      this.logger.warn(`the relay refused ${conflicted.length} bot id(s) published elsewhere: ${conflicted.join(', ')}`)
    }
  }

  /** The relay was reached and did not answer as hoped, on a connection that was made. */
  async failed(client, error) {
    const rejected = error instanceof RelayApiError && REJECTED.includes(error.status)
    if (rejected) {
      // The relay no longer knows this token. Drop it: the next round registers again when an admin token is at hand.
      this.client = null
      this.verified = false
      this.logger.warn('the relay no longer recognises this instance')
      // After a connection that worked, it joins again at once. One that never got that far waits first, as after any failure, so a relay that keeps refusing is not hammered.
      if (this.healthy) {
        this.set({ state: 'unauthorized', lastError: 'The relay no longer recognises this instance.', failure: { code: 'token-unknown', status: error.status, message: 'The relay no longer recognises this instance.' } })
        return
      }
      await this.backOff(error, 'unauthorized', 'token-unknown')
      return
    }
    await this.backOff(error, 'offline')
  }

  async backOff(error, state = 'offline', code) {
    this.failures++
    const wait = Math.min(this.backoffBaseMs * 2 ** (this.failures - 1), MAX_BACKOFF_MS)
    this.set({ state, lastError: explainError(error), failure: failureOf(error, code) })
    this.logger.warn(`relay trouble (${explainError(error)}); retrying in ${Math.ceil(wait / 1000)}s`)
    await this.sleep(wait)
  }

  /** Lets go of the relay while this host may not act for the team: its messages are left for the host that may. */
  async suspend() {
    this.generation++
    this.clearSyncTimer()
    this.pollAbort?.abort()
    const client = this.client
    const verified = this.verified
    this.client = null
    this.verified = false
    const lastError = 'This DS Bot shows the team but cannot act for it: another one is open on the same team.'
    if (client && verified) await client.pause().catch(() => undefined)
    this.set({ state: 'paused', lastError, failure: { code: 'paused', message: lastError } })
  }

  adopt(client) {
    this.client = client
    this.verified = false
    this.healthy = false
    this.published = undefined
    this.directoryVersion = null
  }

  newClient(token) {
    return new RelayClient({ baseUrl: this.url, token, fetch: this.fetch })
  }

  // True while this round speaks for the instance that is connected now.
  alive(round) {
    return this.running && round === this.generation
  }

  async syncNow() {
    const client = this.client
    if (!client || client !== this.client) return
    try {
      await this.syncBots(client)
    } catch (error) {
      // The next poll publishes them again; nothing is lost by waiting.
      this.logger.debug(`bots not published yet: ${explainError(error)}`)
    }
  }

  clearSyncTimer() {
    if (this.syncTimer) clearTimeout(this.syncTimer)
    this.syncTimer = null
  }

  set(patch) {
    const others = (this.directoryCache?.instances ?? []).filter(instance => instance.id !== this.instanceId)
    const next = {
      ...this.status,
      remoteInstances: others.length,
      remoteBots: others.reduce((total, instance) => total + instance.bots.length, 0),
      ...patch,
    }
    // The poll loop reports "online" after every round: a status that did not change is not news.
    if (JSON.stringify(next) === JSON.stringify(this.status)) return
    this.status = next
    this.onChange()
  }

  sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wakeUp = null
        resolve()
      }, ms)
      timer.unref?.()
      this.wakeUp = () => {
        clearTimeout(timer)
        this.wakeUp = null
        resolve()
      }
    })
  }

  wake() {
    this.wakeUp?.()
  }
}

/** What the relay's refusal of a registration means, in terms of what may fix it. */
function registerRefusal(status) {
  if (status === 401 || status === 403) return 'admin-token-rejected'
  if (status === 409) return 'instance-taken'
  if (status === 404) return 'no-relay'
  return 'refused'
}

/** Names reach logs, the directory and other instances: keep them on one line. */
function oneLine(value) {
  return String(value ?? '').replace(/[\t\r\n\v\f]+/g, ' ').trim()
}

function cleanInstanceId(value) {
  const id = oneLine(value)
  return id !== '' && INSTANCE_ID_PATTERN.test(id) && id.length <= 128 ? id : undefined
}
