// The relay's wire contract, version 1: what an instance sends and what it is sent back.
// The plugin in ../src speaks the same version; this file is the server's own copy of the
// numbers and shapes, so the server runs without the plugin's package.

export const PATHS = Object.freeze({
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
  adminInstances: '/v1/admin/instances',
})

/** The most characters one message may have. */
export const MAX_MESSAGE_CHARS = 32_000
/** The most Bots one instance may publish. */
export const MAX_BOTS_PER_INSTANCE = 100
/** The most messages one instance may have waiting for it. */
export const MAX_QUEUED_PER_INSTANCE = 1_000

/** How many files one message may carry, and how large they may be. */
export const MAX_ATTACHMENTS = 4
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024
export const MAX_ATTACHMENTS_TOTAL_BYTES = 32 * 1024 * 1024

/** The body limit of the messages route (files ride inside it), and of every other route. */
export const MAX_MESSAGE_BODY_BYTES = 64 * 1024 * 1024
export const MAX_BODY_BYTES = 2 * 1024 * 1024

/** How long the relay holds a poll open when nothing arrives. */
export const MAX_POLL_WAIT_SECONDS = 30
/** How long one polled message is held for its instance before it is offered again. */
export const LEASE_MS = 30_000
/** Undelivered messages older than this are dropped instead of delivered late. */
export const MESSAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** An instance that has not polled for this long is shown as offline. */
export const OFFLINE_AFTER_MS = 75_000

export const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/
export const INSTANCE_NAME_MAX = 60

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A file riding with a message: base64, no data-URL prefix, one line for the name. */
export function isPeerAttachment(value) {
  if (!isRecord(value)) return false
  if (typeof value.name !== 'string' || value.name === '' || value.name.length > 200 || /[\t\r\n\v\f]/.test(value.name)) return false
  if (typeof value.mimeType !== 'string' || value.mimeType === '' || value.mimeType.length > 200) return false
  if (!Number.isSafeInteger(value.size) || value.size < 0 || value.size > MAX_ATTACHMENT_BYTES) return false
  if (typeof value.data !== 'string' || !BASE64.test(value.data) || value.data.length % 4 !== 0) return false
  if (value.data.length > LONGEST_BASE64) return false
  return decodedLength(value.data) === value.size
}

/** The files of one message, or why they are not acceptable. */
export function peerAttachments(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new BadRequest('attachments must be a list')
  if (value.length > MAX_ATTACHMENTS) throw new BadRequest(`a message carries at most ${MAX_ATTACHMENTS} files`)
  let total = 0
  for (const attachment of value) {
    if (!isPeerAttachment(attachment)) throw new BadRequest('an attachment is malformed (name, mimeType, size and base64 data must agree)')
    total += attachment.size
  }
  if (total > MAX_ATTACHMENTS_TOTAL_BYTES) throw new BadRequest('the files of one message are too large together')
  return value.map(attachment => ({ name: attachment.name, mimeType: attachment.mimeType, size: attachment.size, data: attachment.data }))
}

/** A request the caller has to fix; the message is shown to it as the relay's answer. */
export class BadRequest extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'BadRequest'
    this.status = status
  }
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const LONGEST_BASE64 = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4

function decodedLength(data) {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return (data.length / 4) * 3 - padding
}
