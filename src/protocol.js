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

/** How many files one message may carry, and how large they may be (the botion relay's caps, D36). */
export const RELAY_MAX_ATTACHMENTS = 4
export const RELAY_MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024
export const RELAY_MAX_ATTACHMENTS_TOTAL_BYTES = 32 * 1024 * 1024

/** What an instance id may be made of, and the longest the relay takes for a name. */
export const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/
export const INSTANCE_NAME_MAX = 60

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A file riding with a message: base64, no data-URL prefix, one line for the name. */
export function isRelayAttachment(value) {
  if (!isRecord(value)) return false
  if (typeof value.name !== 'string' || value.name === '' || value.name.length > 200 || /[\t\r\n\v\f]/.test(value.name)) return false
  if (typeof value.mimeType !== 'string' || value.mimeType === '' || value.mimeType.length > 200) return false
  if (!Number.isSafeInteger(value.size) || value.size < 0 || value.size > RELAY_MAX_ATTACHMENT_BYTES) return false
  if (typeof value.data !== 'string' || !BASE64.test(value.data) || value.data.length % 4 !== 0) return false
  if (value.data.length > LONGEST_BASE64) return false
  // The bytes the sender counted and the bytes it sent must be the same, or nothing here can trust either.
  return decodedLength(value.data) === value.size
}

/** The shape of a message as a poll brings it. It comes from another instance, so it is checked before use. */
export function isRelayMessage(value) {
  if (!isRecord(value)) return false
  if (typeof value.id !== 'string' || typeof value.toBotId !== 'string' || typeof value.text !== 'string') return false
  const from = value.from
  if (!isRecord(from)
    || typeof from.instanceId !== 'string'
    || typeof from.instanceName !== 'string'
    || typeof from.botId !== 'string'
    || typeof from.botName !== 'string') return false
  if (value.attachments === undefined) return true
  if (!Array.isArray(value.attachments) || value.attachments.length > RELAY_MAX_ATTACHMENTS) return false
  if (!value.attachments.every(isRelayAttachment)) return false
  return value.attachments.reduce((total, attachment) => total + attachment.size, 0) <= RELAY_MAX_ATTACHMENTS_TOTAL_BYTES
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

/** Standard base64, as the relay and botion write it: no data-URL prefix, no whitespace. */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
/** The longest base64 text one attachment of the largest size can be. */
const LONGEST_BASE64 = Math.ceil(RELAY_MAX_ATTACHMENT_BYTES / 3) * 4

function decodedLength(data) {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return (data.length / 4) * 3 - padding
}
