// Files that ride with a message: the wire shape, the limits, and what a Bot may send.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  AttachmentRefused,
  decodeAttachment,
  mimeOf,
  readAttachments,
  safeName,
  sizeLabel,
} from '../src/attachments.js'
import {
  RELAY_MAX_ATTACHMENTS,
  RELAY_MAX_ATTACHMENT_BYTES,
  isRelayAttachment,
  isRelayMessage,
} from '../src/protocol.js'

const base64 = text => Buffer.from(text).toString('base64')
const file = (overrides = {}) => ({ name: 'note.txt', mimeType: 'text/plain', size: 5, data: base64('hello'), ...overrides })
const message = (attachments) => ({
  id: 'm1',
  from: { instanceId: 'a', instanceName: 'A', botId: 'b', botName: 'B' },
  toBotId: 'c',
  text: 'hi',
  ...(attachments === undefined ? {} : { attachments }),
})

test('a file on the wire is base64 of the bytes it says it has', () => {
  assert.equal(isRelayAttachment(file()), true)
  assert.equal(isRelayAttachment(file({ size: 4 })), false, 'a size that does not match the bytes')
  assert.equal(isRelayAttachment(file({ data: 'aGVsbG8' })), false, 'base64 without its padding')
  assert.equal(isRelayAttachment(file({ data: 'aGVs bG8=' })), false, 'whitespace in base64')
  assert.equal(isRelayAttachment(file({ data: 'data:text/plain;base64,aGVsbG8=' })), false, 'a data-url prefix')
  assert.equal(isRelayAttachment(file({ name: '' })), false)
  assert.equal(isRelayAttachment(file({ name: 'two\nlines.txt' })), false)
  assert.equal(isRelayAttachment(file({ name: 'x'.repeat(201) })), false)
  assert.equal(isRelayAttachment(file({ mimeType: '' })), false)
  assert.equal(isRelayAttachment(file({ size: -1 })), false)
  assert.equal(isRelayAttachment(file({ size: 1.5 })), false)
  assert.equal(isRelayAttachment(file({ size: RELAY_MAX_ATTACHMENT_BYTES + 1, data: '' })), false)
  assert.equal(isRelayAttachment({ name: 'a.txt', mimeType: 'text/plain', size: 0, data: '' }), true, 'an empty file')
  assert.equal(isRelayAttachment(null), false)
})

test('a message carries at most four files, and 32 MB of them', () => {
  assert.equal(isRelayMessage(message(undefined)), true)
  assert.equal(isRelayMessage(message([])), true)
  assert.equal(isRelayMessage(message(Array.from({ length: RELAY_MAX_ATTACHMENTS }, (_, i) => file({ name: `${i}.txt` })))), true)
  assert.equal(isRelayMessage(message(Array.from({ length: RELAY_MAX_ATTACHMENTS + 1 }, (_, i) => file({ name: `${i}.txt` })))), false)
  assert.equal(isRelayMessage(message([file({ size: 5, data: base64('hello') }), file({ name: 'b.txt', size: 4 })]),), false, 'one file that does not match')
  // Four files of 8 MB each are the most one message can hold: the per-file and the four-file
  // caps add up to exactly the total, so a message can reach it but not pass it.
  const big = Buffer.alloc(8 * 1024 * 1024, 7).toString('base64')
  const full = Array.from({ length: 4 }, (_, i) => ({ name: `${i}.bin`, mimeType: 'application/octet-stream', size: 8 * 1024 * 1024, data: big }))
  assert.equal(isRelayMessage(message(full)), true)
  assert.equal(isRelayMessage(message('not a list')), false)
})

test('a name says what the file is called, by extension', () => {
  assert.equal(mimeOf('photo.PNG'), 'image/png')
  assert.equal(mimeOf('report.pdf'), 'application/pdf')
  assert.equal(mimeOf('notes.md'), 'text/markdown')
  assert.equal(mimeOf('data.weird'), 'application/octet-stream')
  assert.equal(mimeOf(undefined), 'application/octet-stream')
  assert.equal(sizeLabel(900), '900 B')
  assert.equal(sizeLabel(1536), '1.5 KB')
  assert.equal(sizeLabel(5 * 1024 * 1024), '5 MB')
})

test('a received name is shown, never followed', () => {
  assert.equal(safeName('../../etc/passwd'), '.._.._etc_passwd')
  assert.equal(safeName('C:\\Windows\\x.txt'), 'C__Windows_x.txt')
  assert.equal(safeName('two\nlines.txt'), 'two lines.txt')
  assert.equal(safeName(''), 'file')
  assert.equal(safeName('x'.repeat(300)).length, 200)
})

/** A folder with files in it, and a file outside it. */
function folder(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsbot-relay-files-'))
  const inside = join(root, 'bot')
  mkdirSync(inside)
  writeFileSync(join(inside, 'note.txt'), 'hello')
  writeFileSync(join(inside, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  mkdirSync(join(inside, 'sub'))
  writeFileSync(join(inside, 'sub', 'deep.txt'), 'deep')
  writeFileSync(join(root, 'outside.txt'), 'outside')
  try {
    symlinkSync(join(root, 'outside.txt'), join(inside, 'escape.txt'))
  } catch {
    // Symlinks are not everywhere; the test that needs it checks below.
  }
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, inside }
}

test('a Bot sends files from its own working folder, by relative or full path', (t) => {
  const { inside } = folder(t)
  const files = readAttachments(['note.txt', join(inside, 'photo.png'), 'sub/deep.txt'], { folder: inside })
  assert.deepEqual(files.map(entry => entry.name), ['note.txt', 'photo.png', 'deep.txt'])
  assert.deepEqual(files.map(entry => entry.mimeType), ['text/plain', 'image/png', 'text/plain'])
  assert.equal(files[0].size, 5)
  assert.equal(Buffer.from(files[0].data, 'base64').toString(), 'hello')
  assert.deepEqual(readAttachments(undefined, { folder: inside }), [])
  assert.deepEqual(readAttachments([], { folder: inside }), [])
  assert.deepEqual(readAttachments(['  '], { folder: inside }), [])
})

test('a file outside the working folder, or not a file, is refused in words a Bot can pass on', (t) => {
  const { root, inside } = folder(t)
  const refuses = (paths, pattern) => assert.throws(
    () => readAttachments(paths, { folder: inside }),
    error => error instanceof AttachmentRefused && pattern.test(error.message),
  )
  refuses(['..'], /outside this Bot's working folder/)
  refuses([join(root, 'outside.txt')], /outside this Bot's working folder/)
  refuses(['missing.txt'], /does not exist/)
  refuses(['sub'], /is not a file/)
  const escaping = join(inside, 'escape.txt')
  try {
    refuses([escaping], /outside this Bot's working folder/)
  } catch (error) {
    if (error?.code !== 'ERR_ASSERTION') throw error
    // No symlinks here: the file could not be made, so there is nothing to refuse.
    if (!(`${error.message}`.includes('outside'))) throw error
  }
  refuses(Array.from({ length: RELAY_MAX_ATTACHMENTS + 1 }, () => 'note.txt'), /at most 4 files/)
  // A relative path with no folder to resolve it against is refused, not guessed.
  assert.throws(() => readAttachments(['note.txt'], {}), error => /no working folder/.test(error.message))
  assert.equal(readAttachments([join(inside, 'note.txt')], {}).length, 1, 'a full path needs no folder')
})

test('a file larger than one message may carry is refused before anything is read', (t) => {
  const { inside } = folder(t)
  // A sparse file of just over the cap; writing it costs no disk.
  const target = join(inside, 'huge.bin')
  writeFileSync(target, Buffer.alloc(RELAY_MAX_ATTACHMENT_BYTES + 1))
  t.after(() => rmSync(target, { force: true }))
  assert.throws(
    () => readAttachments(['huge.bin'], { folder: inside }),
    error => error instanceof AttachmentRefused && /at most 8 MB/.test(error.message),
  )
})

test('a received attachment gives its bytes back, and nothing over the cap', () => {
  const decoded = decodeAttachment(file())
  assert.equal(decoded.name, 'note.txt')
  assert.equal(decoded.mimeType, 'text/plain')
  assert.equal(decoded.bytes.toString(), 'hello')
  // One over the size the relay would have let through is not handed on.
  assert.equal(decodeAttachment(file({ data: base64('x'.repeat(RELAY_MAX_ATTACHMENT_BYTES + 1)) })), undefined)
})
