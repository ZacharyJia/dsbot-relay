// The wire contract with the relay: the protocol of the botion relay (version 1).
//
// An instance joins with the admin token once and gets a token of its own. It then keeps one
// long poll open, and the relay answers as soon as something arrives for it. Listings of Bots
// travel both ways. Messages go through the relay's queue, which keeps them until the
// receiving instance acknowledges them.

export const RELAY_PATHS = Object.freeze({
  health: '/v1/health',
  register: '/v1/register',
  me: '/v1/me',
  profile: '/v1/me/profile',
  pause: '/v1/me/pause',
  bots: '/v1/me/bots',
  directory: '/v1/directory',
  messages: '/v1/messages',
  poll: '/v1/poll',
  ack: '/v1/ack',
  /** Admin only: the relay's whole roster, and removing one instance of it. */
  adminInstances: '/v1/admin/instances',
})

/** How long the relay holds a poll open when there is nothing to deliver. */
export const RELAY_LONG_POLL_SECONDS = 25

/** The most characters one message may have. */
export const RELAY_MAX_MESSAGE_CHARS = 32_000

/** The most Bots one instance may publish. */
export const RELAY_MAX_BOTS_PER_INSTANCE = 100

/** What an instance id may be made of, and the longest the relay takes for a name. */
export const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/
export const INSTANCE_NAME_MAX = 60

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The shape of a message as a poll brings it. It comes from another instance, so it is checked before use. */
export function isRelayMessage(value) {
  if (!isRecord(value)) return false
  if (typeof value.id !== 'string' || typeof value.toBotId !== 'string' || typeof value.text !== 'string') return false
  const from = value.from
  return isRecord(from)
    && typeof from.instanceId === 'string'
    && typeof from.instanceName === 'string'
    && typeof from.botId === 'string'
    && typeof from.botName === 'string'
}

export function isRelayInstance(value) {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.name === 'string'
    && Array.isArray(value.bots)
    && value.bots.every(bot => isRecord(bot) && typeof bot.id === 'string' && typeof bot.name === 'string')
}

/** The relay's directory with anything malformed left out and the optional fields set to what the rest of the code expects. */
export function normalizeDirectory(response) {
  const raw = isRecord(response) && Array.isArray(response.instances) ? response.instances : []
  return raw.filter(isRelayInstance).map(instance => ({
    id: instance.id,
    name: instance.name,
    online: instance.online === true,
    version: typeof instance.version === 'string' ? instance.version : '',
    bots: instance.bots.map(bot => ({
      id: bot.id,
      name: bot.name,
      description: typeof bot.description === 'string' ? bot.description : '',
    })),
  }))
}
