// What the relay holds: the instances that joined, the Bots each publishes, and the messages
// waiting for them. A file keeps all of it, so a restart costs no registrations and loses no
// queued message. Leases live in memory only: after a restart a message is simply offered again.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  BadRequest,
  INSTANCE_ID_PATTERN,
  INSTANCE_NAME_MAX,
  LEASE_MS,
  MAX_BOTS_PER_INSTANCE,
  MAX_MESSAGE_CHARS,
  MAX_QUEUED_PER_INSTANCE,
  MESSAGE_TTL_MS,
  OFFLINE_AFTER_MS,
  isRecord,
} from './protocol.js'

const SNAPSHOT_VERSION = 1

const hashOf = token => createHash('sha256').update(token).digest('hex')
const oneLine = value => String(value ?? '').replace(/[\t\r\n\v\f]+/g, ' ').trim()

/**
 * `file` is where the state rests between runs; without one everything is in memory, which is
 * what the tests use. `now` is injectable so a test can age an instance or a message.
 */
export function createStore({ file = undefined, now = () => Date.now(), saveDelayMs = 150, log = () => {} } = {}) {
  const instances = new Map()
  const messages = new Map()
  const queues = new Map()
  // A message offered to an instance is held for it until this moment; in memory, by design.
  const leases = new Map()
  const waiters = new Set()
  let directoryVersion = 1
  let onlineSignature = ''
  let saveTimer = null
  let closed = false

  load()

  // ---- instances --------------------------------------------------------------------------

  function register({ instanceId, name, token, previousToken }) {
    const id = text(instanceId, 'instanceId', 128)
    if (!INSTANCE_ID_PATTERN.test(id)) throw new BadRequest('instanceId may only use letters, digits and _ . : -')
    const shown = text(name, 'name', INSTANCE_NAME_MAX)
    if (shown === '') throw new BadRequest('name is required')
    const secret = text(token, 'token', 512)
    if (secret.length < 16) throw new BadRequest('token must be at least 16 characters')
    const existing = instances.get(id)
    if (existing !== undefined) {
      // An id already registered can be re-registered only by someone who shows its current token:
      // that is what keeps one instance from taking another's seat.
      const proof = typeof previousToken === 'string' && previousToken !== '' ? previousToken : secret
      if (existing.tokenHash !== hashOf(proof)) {
        throw new BadRequest(`Instance ${id} is already registered. Send its current token as previousToken to re-register it.`, 409)
      }
      existing.name = shown
      existing.tokenHash = hashOf(secret)
      bump()
      return existing
    }
    const instance = {
      id,
      name: shown,
      tokenHash: hashOf(secret),
      version: '',
      remoteControl: false,
      bots: [],
      paused: false,
      lastSeenAt: 0,
      createdAt: now(),
    }
    instances.set(id, instance)
    queues.set(id, [])
    save()
    bump()
    return instance
  }

  function authenticate(token) {
    if (typeof token !== 'string' || token === '') return undefined
    const hash = hashOf(token)
    for (const instance of instances.values()) if (instance.tokenHash === hash) return instance
    return undefined
  }

  /**
   * The instance was heard from. Only a poll means it is taking messages again: an instance
   * that said goodbye stays offline until then, whatever else it asks.
   */
  function touch(instance, polling = false) {
    instance.lastSeenAt = now()
    if (polling) instance.paused = false
    bumpIfOnlineChanged()
  }

  function me(instance) {
    return { id: instance.id, name: instance.name, remoteControl: instance.remoteControl, version: instance.version }
  }

  function updateProfile(instance, profile) {
    if (profile?.name !== undefined) {
      const name = oneLine(profile.name).slice(0, INSTANCE_NAME_MAX)
      if (name === '') throw new BadRequest('name cannot be empty')
      instance.name = name
    }
    if (profile?.version !== undefined) {
      if (typeof profile.version !== 'string') throw new BadRequest('version must be a string')
      instance.version = profile.version.slice(0, 120)
    }
    if (typeof profile?.remoteControl === 'boolean') instance.remoteControl = profile.remoteControl
    save()
    bump()
  }

  /** Says this instance is going offline on purpose, so it stops being shown as online at once. */
  function pause(instance) {
    instance.paused = true
    instance.lastSeenAt = 0
    bump()
  }

  function remove(instance) {
    forget(instance.id)
    bump()
  }

  function forget(id) {
    instances.delete(id)
    queues.delete(id)
    for (const [messageId, message] of messages) {
      if (message.toInstanceId !== id) continue
      messages.delete(messageId)
      leases.delete(messageId)
    }
    save()
  }

  // ---- Bots -------------------------------------------------------------------------------

  function syncBots(instance, bots) {
    if (!Array.isArray(bots)) throw new BadRequest('bots must be a list')
    if (bots.length > MAX_BOTS_PER_INSTANCE) throw new BadRequest(`bots must hold at most ${MAX_BOTS_PER_INSTANCE} entries`)
    const accepted = []
    const conflicted = []
    for (const bot of bots) {
      if (!isRecord(bot) || typeof bot.id !== 'string' || bot.id === '' || bot.id.length > 128) throw new BadRequest('every bot needs an id')
      if (typeof bot.name !== 'string' || oneLine(bot.name) === '') throw new BadRequest('every bot needs a name')
      // A bot id belongs to the instance that published it first: a message for it must not
      // start going somewhere else because another instance claimed the id.
      const owner = [...instances.values()].find(other => other !== instance && other.bots.some(known => known.id === bot.id))
      if (owner !== undefined) {
        conflicted.push(bot.id)
        continue
      }
      accepted.push({
        id: bot.id,
        name: oneLine(bot.name).slice(0, INSTANCE_NAME_MAX),
        description: typeof bot.description === 'string' ? bot.description.slice(0, 500) : '',
      })
    }
    instance.bots = accepted
    save()
    bump()
    return { accepted: accepted.length, conflicted }
  }

  // ---- messages ---------------------------------------------------------------------------

  function send(sender, message) {
    if (!isRecord(message)) throw new BadRequest('message is required')
    const id = text(message.id, 'message.id', 128)
    const toBotId = text(message.toBotId, 'message.toBotId', 128)
    if (typeof message.text !== 'string' || message.text === '') throw new BadRequest('message.text is required')
    if (message.text.length > MAX_MESSAGE_CHARS) throw new BadRequest(`message.text is longer than ${MAX_MESSAGE_CHARS} characters`)
    const from = isRecord(message.from) ? message.from : {}
    const fromBotId = text(from.botId, 'message.from.botId', 128)
    // Only the name this instance published is passed on, so a Bot cannot be spoken for by name.
    const senderBot = sender.bots.find(bot => bot.id === fromBotId)
    if (senderBot === undefined) throw new BadRequest(`Bot ${fromBotId} is not registered by your instance. Publish your bots before messaging.`)
    const holder = holderOf(toBotId)
    if (holder === undefined) throw new BadRequest(`No instance has published a bot with id ${toBotId}.`, 404)
    const queue = queues.get(holder.id)
    // A retried id is already queued and must not be refused because the inbox filled after it.
    if (!messages.has(id) && queue.length >= MAX_QUEUED_PER_INSTANCE) {
      throw new BadRequest(`The recipient's inbox is full (${MAX_QUEUED_PER_INSTANCE} undelivered messages).`, 429)
    }
    const sentAt = Number.isFinite(message.sentAt) ? message.sentAt : now()
    if (sentAt < 0 || sentAt > 8_640_000_000_000_000) throw new BadRequest('sentAt is out of range')
    if (messages.has(id)) {
      return { status: 'queued', targetInstanceId: holder.id, targetOnline: onlineOf(holder) }
    }
    const createdAt = now()
    const envelope = {
      id,
      fromInstanceId: sender.id,
      fromInstanceName: sender.name,
      fromBotId: senderBot.id,
      fromBotName: senderBot.name,
      toInstanceId: holder.id,
      toBotId,
      text: message.text,
      attachments: message.attachments ?? [],
      sentAt,
      createdAt,
      expiresAt: createdAt + MESSAGE_TTL_MS,
    }
    messages.set(id, envelope)
    queue.push(id)
    save()
    wake(holder.id)
    return { status: 'queued', targetInstanceId: holder.id, targetOnline: onlineOf(holder) }
  }

  /** The messages an instance may take now; each is held for it until the lease runs out. */
  function take(instanceId) {
    prune()
    const queue = queues.get(instanceId)
    if (queue === undefined) return []
    const at = now()
    const out = []
    for (const id of [...queue]) {
      const message = messages.get(id)
      if (message === undefined) {
        queue.splice(queue.indexOf(id), 1)
        continue
      }
      if ((leases.get(id) ?? 0) > at) continue
      leases.set(id, at + LEASE_MS)
      out.push(envelopeOf(message))
    }
    if (out.length > 0) scheduleLeaseWake(instanceId)
    return out
  }

  function ack(ids) {
    if (!Array.isArray(ids)) throw new BadRequest('ids must be a list')
    for (const id of ids) {
      if (typeof id !== 'string') continue
      messages.delete(id)
      leases.delete(id)
      for (const queue of queues.values()) {
        const at = queue.indexOf(id)
        if (at >= 0) queue.splice(at, 1)
      }
    }
    save()
  }

  function holderOf(botId) {
    for (const instance of instances.values()) if (instance.bots.some(bot => bot.id === botId)) return instance
    return undefined
  }

  // ---- directory --------------------------------------------------------------------------

  function directory() {
    bumpIfOnlineChanged()
    return {
      instances: [...instances.values()].map(instance => ({
        id: instance.id,
        name: instance.name,
        online: onlineOf(instance),
        lastSeenAt: instance.lastSeenAt,
        bots: instance.bots.map(bot => ({ ...bot })),
        remoteControl: instance.remoteControl,
        version: instance.version,
      })),
    }
  }

  function adminList() {
    return directory()
  }

  function adminRemove(id) {
    if (!instances.has(id)) throw new BadRequest(`No instance ${id} on this relay.`, 404)
    forget(id)
    bump()
  }

  function onlineOf(instance) {
    return instance.paused !== true && instance.lastSeenAt > 0 && now() - instance.lastSeenAt < OFFLINE_AFTER_MS
  }

  // ---- waiting, versions, persistence -----------------------------------------------------

  /**
   * Resolves when something happens for this instance (or for everyone), after `ms`, or when
   * `signal` aborts — a poll whose caller went away must not hold its handler open.
   */
  function wait(instanceId, ms, signal = undefined) {
    return new Promise((resolve) => {
      const waiter = { instanceId, finish: undefined }
      const finish = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        waiters.delete(waiter)
        resolve()
      }
      const timer = setTimeout(finish, ms)
      timer.unref?.()
      waiter.finish = finish
      waiters.add(waiter)
      if (signal?.aborted) finish()
      else signal?.addEventListener('abort', finish, { once: true })
    })
  }

  function wake(instanceId) {
    for (const waiter of [...waiters]) if (waiter.instanceId === instanceId) waiter.finish()
  }

  function wakeAll() {
    for (const waiter of [...waiters]) waiter.finish()
  }

  function bump() {
    directoryVersion += 1
    wakeAll()
    save()
  }

  function bumpIfOnlineChanged() {
    const signature = [...instances.values()].map(instance => `${instance.id}:${onlineOf(instance) ? 1 : 0}`).join(',')
    if (signature === onlineSignature) return
    onlineSignature = signature
    bump()
  }

  function prune() {
    const at = now()
    let dropped = 0
    for (const [id, message] of messages) {
      if (message.expiresAt <= at) {
        messages.delete(id)
        leases.delete(id)
        dropped += 1
      }
    }
    if (dropped === 0) return
    for (const queue of queues.values()) {
      for (let index = queue.length - 1; index >= 0; index -= 1) if (!messages.has(queue[index])) queue.splice(index, 1)
    }
    save()
  }

  // A poll that found nothing must come back when the lease it saw runs out, so a message is
  // offered again without the instance asking again first.
  function scheduleLeaseWake(instanceId) {
    const timer = setTimeout(() => wake(instanceId), LEASE_MS)
    timer.unref?.()
  }

  function save() {
    if (file === undefined || closed || saveTimer !== null) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      write()
    }, saveDelayMs)
    saveTimer.unref?.()
  }

  function write() {
    if (file === undefined) return
    const snapshot = {
      version: SNAPSHOT_VERSION,
      directoryVersion,
      instances: [...instances.values()],
      messages: [...messages.values()],
    }
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      const temporary = `${file}.${process.pid}.tmp`
      writeFileSync(temporary, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 })
      renameSync(temporary, file)
    } catch (error) {
      log(`could not write ${file}: ${error?.message ?? error}`)
    }
  }

  function load() {
    if (file === undefined) return
    let snapshot
    try {
      snapshot = JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') log(`could not read ${file}: ${error?.message ?? error}`)
      return
    }
    if (!isRecord(snapshot) || snapshot.version !== SNAPSHOT_VERSION) {
      log(`${file} is not a snapshot this relay understands; starting empty`)
      return
    }
    directoryVersion = Number.isSafeInteger(snapshot.directoryVersion) ? snapshot.directoryVersion : 1
    for (const instance of Array.isArray(snapshot.instances) ? snapshot.instances : []) {
      if (!isRecord(instance) || typeof instance.id !== 'string' || typeof instance.tokenHash !== 'string') continue
      instances.set(instance.id, {
        id: instance.id,
        name: String(instance.name ?? instance.id),
        tokenHash: instance.tokenHash,
        version: typeof instance.version === 'string' ? instance.version : '',
        remoteControl: instance.remoteControl === true,
        bots: Array.isArray(instance.bots) ? instance.bots.filter(isRecord) : [],
        paused: false,
        lastSeenAt: Number.isFinite(instance.lastSeenAt) ? instance.lastSeenAt : 0,
        createdAt: Number.isFinite(instance.createdAt) ? instance.createdAt : now(),
      })
      queues.set(instance.id, [])
    }
    const at = now()
    const loaded = (Array.isArray(snapshot.messages) ? snapshot.messages : [])
      .filter(message => isRecord(message) && typeof message.id === 'string' && instances.has(message.toInstanceId))
      .filter(message => Number.isFinite(message.expiresAt) && message.expiresAt > at)
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    for (const message of loaded) {
      messages.set(message.id, message)
      queues.get(message.toInstanceId).push(message.id)
    }
    onlineSignature = [...instances.values()].map(instance => `${instance.id}:${onlineOf(instance) ? 1 : 0}`).join(',')
  }

  function envelopeOf(message) {
    return {
      id: message.id,
      from: {
        instanceId: message.fromInstanceId,
        instanceName: message.fromInstanceName,
        botId: message.fromBotId,
        botName: message.fromBotName,
      },
      toBotId: message.toBotId,
      text: message.text,
      ...(message.attachments.length > 0 ? { attachments: message.attachments } : {}),
      sentAt: message.sentAt,
    }
  }

  return {
    register,
    authenticate,
    touch,
    me,
    updateProfile,
    pause,
    remove,
    syncBots,
    send,
    take,
    ack,
    directory,
    adminList,
    adminRemove,
    wait,
    get directoryVersion() {
      return directoryVersion
    },
    prune,
    close() {
      closed = true
      if (saveTimer !== null) clearTimeout(saveTimer)
      saveTimer = null
      write()
    },
  }
}

function text(value, field, max) {
  if (typeof value !== 'string' || value.trim() === '') throw new BadRequest(`${field} is required`)
  if (value.length > max) throw new BadRequest(`${field} is longer than ${max} characters`)
  return value
}
