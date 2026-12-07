// Files that ride with a message. Outbound, a Bot names files in its own working folder and
// they travel as base64 in the message (the relay keeps them with it until delivered); inbound,
// they are handed to the receiving chat the way a file the user attached there is.
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, isAbsolute, resolve, sep } from 'node:path'
import {
  RELAY_MAX_ATTACHMENT_BYTES,
  RELAY_MAX_ATTACHMENTS,
  RELAY_MAX_ATTACHMENTS_TOTAL_BYTES,
} from './protocol.js'

/** A request to send files that cannot be met, in a line a Bot can pass on. */
export class AttachmentRefused extends Error {
  constructor(message) {
    super(message)
    this.name = 'AttachmentRefused'
  }
}

/** By extension, as botion does; an unknown one is a plain byte stream. */
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/plain',
  '.py': 'text/x-python',
  '.sh': 'application/x-sh',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

export function mimeOf(name) {
  return MIME[extname(String(name ?? '')).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * Reads the files one message is to carry. Paths are resolved against `folder`, the sending
 * Bot's own working folder, and must stay inside it after `realpath`: a message can carry a
 * file the Bot could already read, not one it reached for elsewhere by accident.
 */
export function readAttachments(paths, { folder } = {}) {
  const wanted = Array.isArray(paths) ? paths.filter(path => typeof path === 'string' && path.trim() !== '') : []
  if (wanted.length === 0) return []
  if (wanted.length > RELAY_MAX_ATTACHMENTS) {
    throw new AttachmentRefused(`one message carries at most ${RELAY_MAX_ATTACHMENTS} files, and ${wanted.length} were given`)
  }
  const base = folder === undefined || folder === '' ? undefined : inside(folder)
  const out = []
  let total = 0
  for (const given of wanted) {
    if (!isAbsolute(given) && base === undefined) {
      throw new AttachmentRefused(`"${given}" is a relative path and this Bot has no working folder to resolve it against; give a full path inside the folder`)
    }
    const target = isAbsolute(given) ? given : resolve(base, given)
    let real
    try {
      real = realpathSync(target)
    } catch {
      throw new AttachmentRefused(`"${given}" does not exist`)
    }
    if (base !== undefined && real !== base && !real.startsWith(`${base}${sep}`)) {
      throw new AttachmentRefused(`"${given}" is outside this Bot's working folder (${base}); copy it into the folder first`)
    }
    let info
    try {
      info = statSync(real)
    } catch {
      throw new AttachmentRefused(`"${given}" cannot be read`)
    }
    if (!info.isFile()) throw new AttachmentRefused(`"${given}" is not a file`)
    if (info.size > RELAY_MAX_ATTACHMENT_BYTES) {
      throw new AttachmentRefused(`"${given}" is ${sizeLabel(info.size)}, and one file may be at most ${sizeLabel(RELAY_MAX_ATTACHMENT_BYTES)}`)
    }
    total += info.size
    if (total > RELAY_MAX_ATTACHMENTS_TOTAL_BYTES) {
      throw new AttachmentRefused(`the files together are more than ${sizeLabel(RELAY_MAX_ATTACHMENTS_TOTAL_BYTES)}`)
    }
    let bytes
    try {
      bytes = readFileSync(real)
    } catch {
      throw new AttachmentRefused(`"${given}" cannot be read`)
    }
    out.push({ name: basename(real), mimeType: mimeOf(real), size: bytes.length, data: bytes.toString('base64') })
  }
  return out
}

/** The bytes of one received attachment, checked again before they are handed on. */
export function decodeAttachment(attachment) {
  const bytes = Buffer.from(attachment.data, 'base64')
  if (bytes.length > RELAY_MAX_ATTACHMENT_BYTES) return undefined
  return { name: safeName(attachment.name), mimeType: attachment.mimeType, bytes }
}

/** A received name is shown and stored, never followed as a path. */
export function safeName(name) {
  const clean = String(name ?? '').replace(/[\\/:*?"<>|\0]/g, '_').replace(/[\t\r\n\v\f]+/g, ' ').trim()
  return clean === '' ? 'file' : clean.slice(0, 200)
}

export function sizeLabel(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`
}

function inside(folder) {
  try {
    return realpathSync(folder)
  } catch {
    return resolve(folder)
  }
}
