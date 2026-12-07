// The two tools this plugin gives every Bot, and the text a relay message arrives as.
import { AttachmentRefused, readAttachments, sizeLabel } from './attachments.js'
import { RelayApiError, explainError } from './client.js'
import { RELAY_MAX_MESSAGE_CHARS } from './protocol.js'

export const TOOL_NAMES = Object.freeze({ list: 'list_remote_bots', send: 'send_remote_message' })

/** How a relay message starts. The system prompt names it, so a Bot can tell these from what the user writes. */
export const INBOUND_MARKER = '[Remote message from another instance]'
const REQUEST_PREFIX = 'relay:'

/**
 * A relay message is delivered as a prompt under this id. DS Bot refuses a prompt whose id it
 * already took, so a message the relay offers again starts no second turn.
 */
export function relayRequestId(messageId) {
  return REQUEST_PREFIX + messageId
}

export function isRelayRequestId(value) {
  return typeof value === 'string' && value.startsWith(REQUEST_PREFIX)
}

/** The Bot that calls a tool. The tools are served to Bot sessions only, so there is one unless the team is still loading. */
export function callerOf(rt, exec) {
  const botId = rt?.selfOf?.(exec?.agent?.id)
  const bot = botId === undefined ? undefined : rt?.botOf?.(botId)
  return typeof bot?.id === 'string' ? { id: bot.id, name: String(bot.name ?? bot.id) } : undefined
}

/** What a message from another instance is delivered to a Bot as. The header names the sender, so the Bot knows who it is answering. */
export function renderInbound(message) {
  const { from } = message
  const lines = [
    INBOUND_MARKER,
    `From: ${from.botName} (bot ${from.botId}) on ${from.instanceName} (instance ${from.instanceId}).`,
  ]
  // The files are attached to the prompt too; naming them here says what arrived, in words a Bot reads first.
  if (Array.isArray(message.attachments) && message.attachments.length > 0) {
    lines.push(`Attachments: ${message.attachments.map(file => `${file.name} (${file.mimeType}, ${sizeLabel(file.size)})`).join(', ')}.`)
  }
  // A message may carry files alone, with nothing written.
  if (message.text !== '') lines.push('', message.text)
  return lines.join('\n')
}

/**
 * The Bot a message is for. The bot id comes first, then the name among the Bots of other
 * instances: one of this instance is for send_message, and may share its name with another.
 */
export function resolveRecipient(instances, query, { self }) {
  const wanted = String(query ?? '').trim()
  if (wanted === '') return { error: 'the recipient is empty. Give the bot id from list_remote_bots.' }
  const entries = instances.flatMap(instance => instance.bots.map(bot => ({ bot, instance })))
  const byId = entries.filter(entry => entry.bot.id === wanted)
  if (byId.length === 1) {
    const [found] = byId
    if (found.instance.id !== self) return found
    return { error: `${found.bot.name} is on this instance. Use send_message for a Bot on the same instance.` }
  }
  const others = entries.filter(entry => entry.instance.id !== self)
  const folded = wanted.toLowerCase()
  const spelling = [name => name === wanted, name => name.toLowerCase() === folded, name => name.toLowerCase().startsWith(folded)]
  for (const matches of spelling) {
    const hits = others.filter(entry => matches(entry.bot.name))
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) return { error: `"${wanted}" matches several Bots on other instances: ${listOf(hits)}. Use the bot id.` }
  }
  const here = entries.filter(entry => entry.instance.id === self && entry.bot.name.toLowerCase() === folded)
  if (here.length > 0) return { error: `${listOf(here)}: on this instance. Use send_message for a Bot on the same instance.` }
  return { error: `no Bot on another instance has the id or name "${wanted}". Use list_remote_bots to see them.` }
}

/** The directory as a Bot reads it: one line per instance, then one per Bot. */
export function formatDirectory(directory, { self, statusOf }) {
  const instances = directory.instances
  const online = instances.filter(instance => instance.online).length
  const lines = [`Bots on the relay: ${instances.length} instance${instances.length === 1 ? '' : 's'}, ${online} online.`]
  for (const instance of instances) {
    const mine = instance.id === self
    lines.push('', `Instance "${instance.name}": ${instance.online ? 'online' : 'offline'}, id ${instance.id}${versionLabel(instance.version)}${mine ? ' (this instance)' : ''}`)
    if (instance.bots.length === 0) lines.push('  (no Bots)')
    for (const bot of instance.bots) {
      // What a Bot is doing is known only where it lives.
      const now = mine ? statusOf?.(bot.id) : undefined
      lines.push(`  - ${bot.name}, bot ${bot.id}${bot.description ? `: ${bot.description}` : ''}${now ? ` (now: ${now})` : ''}`)
    }
  }
  return lines.join('\n')
}

/**
 * `link` and `config` are getters, because the link is made and unmade, and the relay
 * configured, while the tools stay. `caller` names the Bot that calls. `statusOf` says what a
 * local Bot is doing. `folderOf` is the calling Bot's working folder, which files it sends
 * are resolved against.
 */
export function createTools({ defineTool, link, config, caller, statusOf, folderOf = () => undefined }) {
  const listRemoteBots = defineTool({
    name: TOOL_NAMES.list,
    description: 'List the Bots of every DS Bot instance connected to the relay, with the instance each is on and whether that instance is online. Send to one of them with send_remote_message.',
    parameters: {
      refresh: { type: 'boolean', description: 'Read the list again from the relay first' },
    },
    async execute(args) {
      const relay = link()
      if (relay === undefined) return notConnected(config())
      const view = { self: relay.instanceId, statusOf }
      try {
        return formatDirectory(await relay.readDirectory(args?.refresh === true), view)
      } catch (error) {
        const cached = relay.cachedDirectory()
        // The last directory still says who is out there; only its online state may be old.
        if (!cached) return `The relay could not be reached (${cutPeriod(explainError(error))}). Try again in a moment.`
        return `${formatDirectory(cached, view)}\n\n(The relay could not be reached now: ${cutPeriod(explainError(error))}. This is what was last read.)`
      }
    },
  })

  const sendRemoteMessage = defineTool({
    name: TOOL_NAMES.send,
    description: 'Send a message to a Bot on another DS Bot instance through the relay. The relay holds the message until that instance is online. Find the Bot with list_remote_bots. Files can ride with it. It is asynchronous: a reply, if one comes, arrives in your chat as a remote message.',
    parameters: {
      to: { type: 'string', required: true, description: 'The recipient: its bot id from list_remote_bots, or its exact name' },
      text: { type: 'string', required: true, description: 'The message, in full; it goes with the files when any are attached' },
      attachments: {
        type: 'array',
        items: { type: 'string' },
        description: 'Paths of files to send with the message, relative to your working folder or full paths inside it. At most 4, 8 MB each, 32 MB together. Copy a file into your working folder first if it is elsewhere',
      },
    },
    async execute(args, exec) {
      const text = String(args?.text ?? '').trim()
      const paths = Array.isArray(args?.attachments) ? args.attachments : []
      // The relay takes every message with words: a file goes with a line, never alone.
      if (text === '') return 'Not sent: the message is empty. Write a line to go with it.'

      if (text.length > RELAY_MAX_MESSAGE_CHARS) {
        return `Not sent: the message has ${text.length} characters, and the relay takes at most ${RELAY_MAX_MESSAGE_CHARS}. Send it in parts.`
      }
      const relay = link()
      if (relay === undefined) return `Not sent: ${notConnected(config())}`
      const sender = caller(exec)
      if (sender === undefined) return 'Not sent: only a team Bot can send remote messages.'
      let instances
      try {
        instances = (await relay.readDirectory()).instances
      } catch (error) {
        return `Not sent: the relay could not be reached (${cutPeriod(explainError(error))}).`
      }
      const found = resolveRecipient(instances, args?.to, { self: relay.instanceId })
      if (found.error !== undefined) return `Not sent: ${found.error}`
      // The files are read only once the recipient is known, so a wrong name reads nothing.
      let attachments
      try {
        attachments = readAttachments(paths, { folder: folderOf(exec) })
      } catch (error) {
        if (error instanceof AttachmentRefused) return `Not sent: ${sentence(error.message)}`
        throw error
      }
      try {
        const result = await relay.send({
          toBotId: found.bot.id,
          text,
          ...(attachments.length > 0 ? { attachments } : {}),
          from: { botId: sender.id, botName: sender.name },
        })
        const when = result?.targetOnline === true
          ? 'That instance is online, so the Bot should pick it up shortly.'
          : 'That instance is offline: the relay keeps the message until it reconnects.'
        const carried = attachments.length === 0
          ? ''
          : `, with ${attachments.length} file${attachments.length === 1 ? '' : 's'} (${sizeLabel(attachments.reduce((total, file) => total + file.size, 0))})`
        return `Sent to ${found.bot.name} on "${found.instance.name}"${carried}. ${when}`
      } catch (error) {
        if (error instanceof RelayApiError && error.status === 429) {
          return `Not sent: the relay limits how fast this instance sends. Try again in about ${error.retryAfter ?? 60} seconds.`
        }
        return `Not sent: ${sentence(explainError(error))}`
      }
    },
  })

  return { listRemoteBots, sendRemoteMessage }
}

function notConnected(config) {
  return config.problem
    ?? 'This instance is not connected to a relay. The user connects it in DS Bot under Settings → Relay (or with DSBOT_RELAY_URL and, to register, DSBOT_RELAY_ADMIN_TOKEN).'
}

/** A line that ends in a period, whatever the relay's own line ended in. */
function sentence(text) {
  return /[.!?]$/.test(text) ? text : `${text}.`
}

function cutPeriod(text) {
  return text.replace(/[.!?]+$/, '')
}

function listOf(hits) {
  return hits.map(({ bot, instance }) => `${bot.name} (bot ${bot.id}) on "${instance.name}"`).join(', ')
}

/** The directory shows what each instance reported of itself. This plugin reports its version with its name in front. */
function versionLabel(version) {
  if (version === '') return ''
  const ours = /^dsbot-relay\/(.+)$/.exec(version)
  return ours ? ` (DS Bot relay ${ours[1]})` : ` (version ${version})`
}
