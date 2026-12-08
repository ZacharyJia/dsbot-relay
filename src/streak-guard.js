// Anti-loop guard for remote messages: pauses a Bot after too many consecutive remote
// turns without the user writing in its chat, prompts the user through DS Bot's approval
// channel (desktop, mobile, IM) with an Inbox fallback, and holds incoming messages for
// immediate delivery once the user allows or speaks.
import { isRelayRequestId } from './tools.js'

export const APPROVAL_TOOL_NAME = 'dsbot-relay'
export const INBOX_KIND = 'relay-paused'
export const MAX_HELD_PER_BOT = 32

const LABEL_MAX = 60
const INBOX_LABEL_MAX = 48
const REASON_MAX = 500
const INBOX_TEXT_MAX = 300

function cleanLabel(value, fallback, max = LABEL_MAX) {
  const cleaned = String(value ?? '').replace(/[\t\r\n\v\f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned === '') return fallback
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned
}

function sessionIdOf(rt, bot) {
  return rt?.chatOf?.(bot.id) ?? bot.sessionId ?? bot.id
}

function senderOf(message) {
  return {
    botName: cleanLabel(message?.from?.botName ?? message?.from?.botId, 'remote bot', LABEL_MAX),
    instanceName: cleanLabel(message?.from?.instanceName ?? message?.from?.instanceId, 'another instance', LABEL_MAX),
  }
}

/** Approval card copy in English (also read by mobile) and Chinese (desktop zh / zh-TW). */
export function approvalCopy({ botName, limit, latestFrom }) {
  const bot = cleanLabel(botName, 'Bot', LABEL_MAX)
  const fromBot = cleanLabel(latestFrom?.botName, 'remote bot', LABEL_MAX)
  const fromInstance = cleanLabel(latestFrom?.instanceName, 'another instance', LABEL_MAX)
  const reason = `"${bot}" paused after ${limit} remote messages in a row (latest from ${fromBot} on "${fromInstance}"). Allow once to continue for up to ${limit} more, or Reject to keep paused.`.slice(0, REASON_MAX)
  const reasonZh = `“${bot}”已连续收到 ${limit} 条远程消息（最新来自“${fromInstance}”的 ${fromBot}）。点击“允许一次”继续接收最多 ${limit} 条，或点击“拒绝”保持暂停。`.slice(0, REASON_MAX)
  return { reason, reasonZh }
}

/** Cross-surface Inbox text used when the host has no approval listener. */
export function fallbackInboxText({ botName, limit, latestFrom }) {
  const bot = cleanLabel(botName, 'Bot', INBOX_LABEL_MAX)
  const fromBot = cleanLabel(latestFrom?.botName, 'remote bot', INBOX_LABEL_MAX)
  const fromInstance = cleanLabel(latestFrom?.instanceName, 'another instance', INBOX_LABEL_MAX)
  return `"${bot}" paused after ${limit} remote messages (latest from ${fromBot} on "${fromInstance}"). Write a message in its chat to continue.`.slice(0, INBOX_TEXT_MAX)
}

async function dispatchApproval(ctx, request) {
  if (typeof ctx?.waterfall !== 'function') return 'unavailable'
  try {
    const outcome = await ctx.waterfall(
      'approval/request',
      request,
      () => Promise.resolve('unavailable'),
    )
    return typeof outcome === 'string' ? outcome : 'unavailable'
  } catch {
    return 'unavailable'
  }
}

/**
 * Tracks each Bot's consecutive remote-turn streak and manages the approval / fallback
 * pause state when `maxRemoteStreak` is reached.
 */
export function createStreakGuard({ rt, ctx, logger, maxRemoteStreak, onResume }) {
  const readLimit = typeof maxRemoteStreak === 'function' ? maxRemoteStreak : () => maxRemoteStreak
  // Turns in a row that remote messages started in each Bot's own chat, since the user last wrote there.
  const streak = new Map()
  // botId -> { status: 'awaiting' | 'fallback' | 'rejected', botId, botName, sessionId, since, limit, latestFrom, held, abort }
  const parked = new Map()
  // Message ids currently being delivered by either the poll loop or a post-approval flush.
  const inFlight = new Set()
  let disposed = false

  const offInbox = typeof rt?.addInboxSource === 'function'
    ? rt.addInboxSource(() => {
      const items = []
      for (const entry of parked.values()) {
        if (entry.status !== 'fallback') continue
        items.push({
          kind: INBOX_KIND,
          group: 'decide',
          ref: entry.botId,
          at: entry.since,
          botId: entry.botId,
          sessionId: entry.sessionId,
          text: fallbackInboxText(entry),
        })
      }
      return items
    })
    : undefined

  function resumeBot(botId) {
    const entry = parked.get(botId)
    streak.set(botId, 0)
    if (entry === undefined) return
    parked.delete(botId)
    const hadFallback = entry.status === 'fallback'
    const abort = entry.abort
    entry.abort = undefined
    abort?.abort()
    if (hadFallback) rt?.inboxChanged?.()
    const held = [...entry.held.values()]
    entry.held.clear()
    if (held.length === 0 || typeof onResume !== 'function') return
    try {
      void Promise.resolve(onResume(botId, held)).catch((error) => {
        logger?.warn?.(`failed to deliver resumed relay messages for ${botId}: ${error?.message ?? error}`)
      })
    } catch (error) {
      logger?.warn?.(`failed to deliver resumed relay messages for ${botId}: ${error?.message ?? error}`)
    }
  }

  async function requestStreakApproval(bot, entry) {
    const abort = new AbortController()
    entry.abort = abort
    const { reason, reasonZh } = approvalCopy(entry)
    const request = {
      agent: { id: entry.sessionId, session: { id: entry.sessionId } },
      toolName: APPROVAL_TOOL_NAME,
      reason,
      displayReason: { en: reason, zh: reasonZh },
      signal: abort.signal,
    }
    const outcome = await dispatchApproval(ctx, request)
    // Ignore stale settlements after the user already resumed, the Bot rolled over, or state was cleared.
    if (disposed || parked.get(entry.botId) !== entry || entry.abort !== abort) return
    entry.abort = undefined
    if (outcome === 'allowed-once') {
      resumeBot(entry.botId)
      return
    }
    if (outcome === 'rejected' || outcome === 'cancelled') {
      entry.status = 'rejected'
      return
    }
    // Host has no approval handler: announce through Inbox so desktop and mobile still notify the user.
    entry.status = 'fallback'
    rt?.inboxChanged?.()
  }

  /** Counts remote-started turns in each Bot's own chat, and resumes immediately whenever the user writes there. */
  function notePrompt(session, event) {
    if (disposed || event?.type !== 'user/message') return
    const sessionId = session?.id
    if (rt?.taskOwners?.has?.(sessionId)) return
    const botId = rt?.chatOwners?.get?.(sessionId)
    if (botId === undefined) return
    const data = event.data ?? {}
    const remote = isRelayRequestId(data.id) || isRelayRequestId(data.message?.id) || isRelayRequestId(data.source?.rpcId)
    if (remote) {
      streak.set(botId, (streak.get(botId) ?? 0) + 1)
      return
    }
    streak.set(botId, 0)
    if (parked.has(botId)) resumeBot(botId)
  }

  /**
   * Decides whether an inbound relay message may be delivered to `bot` right now.
   * Returns `false` when paused; holds the message in memory for immediate delivery on resume
   * and opens an approval card once without blocking the poll loop.
   */
  function checkInbound(bot, message) {
    const limit = readLimit()
    if (!(limit > 0)) {
      if (parked.size > 0) clearAll()
      return true
    }
    if ((streak.get(bot.id) ?? 0) < limit) {
      if (parked.has(bot.id)) clearBot(bot.id)
      return true
    }
    const existing = parked.get(bot.id)
    if (existing !== undefined) {
      const nextFrom = senderOf(message)
      const senderChanged = existing.latestFrom.botName !== nextFrom.botName
        || existing.latestFrom.instanceName !== nextFrom.instanceName
      existing.latestFrom = nextFrom
      if (typeof message?.id === 'string' && !existing.held.has(message.id) && existing.held.size < MAX_HELD_PER_BOT) {
        existing.held.set(message.id, message)
      }
      if (existing.status === 'fallback' && senderChanged) rt?.inboxChanged?.()
      return false
    }
    const entry = {
      status: 'awaiting',
      botId: bot.id,
      botName: cleanLabel(bot.name, bot.id, LABEL_MAX),
      sessionId: sessionIdOf(rt, bot),
      since: Date.now(),
      limit,
      latestFrom: senderOf(message),
      held: new Map(),
      abort: undefined,
    }
    if (typeof message?.id === 'string') entry.held.set(message.id, message)
    parked.set(bot.id, entry)
    logger?.warn?.(`"${bot.name}" got ${limit} remote messages in a row without the user writing in its chat. Later ones wait until the user approves or writes there.`)
    // Dispatched without awaiting so one paused Bot never stalls the instance's long-poll loop.
    void requestStreakApproval(bot, entry)
    return false
  }

  function clearBot(botId) {
    const entry = parked.get(botId)
    if (entry === undefined) return
    parked.delete(botId)
    const hadFallback = entry.status === 'fallback'
    const abort = entry.abort
    entry.abort = undefined
    abort?.abort()
    if (hadFallback) rt?.inboxChanged?.()
  }

  /** Reconciles parked entries after team saves: cleans up deleted Bots and follows chat part rollovers. */
  function syncBots() {
    if (disposed) return
    const alive = rt?.state?.bots ?? {}
    let inboxDirty = false
    for (const botId of new Set([...streak.keys(), ...parked.keys()])) {
      const bot = alive[botId]
      if (bot === undefined) {
        streak.delete(botId)
        const entry = parked.get(botId)
        if (entry !== undefined) {
          parked.delete(botId)
          if (entry.status === 'fallback') inboxDirty = true
          const abort = entry.abort
          entry.abort = undefined
          abort?.abort()
        }
        continue
      }
      const entry = parked.get(botId)
      if (entry === undefined) continue
      const nextSessionId = sessionIdOf(rt, bot)
      const nextName = cleanLabel(bot.name, bot.id, LABEL_MAX)
      const nameChanged = entry.botName !== nextName
      entry.botName = nextName
      if (nextSessionId !== entry.sessionId) {
        entry.sessionId = nextSessionId
        if (entry.status === 'awaiting') {
          const prevAbort = entry.abort
          entry.abort = undefined
          prevAbort?.abort()
          void requestStreakApproval(bot, entry)
        } else if (entry.status === 'fallback') {
          inboxDirty = true
        }
      } else if (entry.status === 'fallback' && nameChanged) {
        inboxDirty = true
      }
    }
    if (inboxDirty) rt?.inboxChanged?.()
  }

  /** Withdraws all pending approval cards and fallback Inbox items (e.g. on readOnly, limit=0, or dispose). */
  function clearAll() {
    if (parked.size === 0) return
    let hadFallback = false
    const entries = [...parked.values()]
    parked.clear()
    for (const entry of entries) {
      if (entry.status === 'fallback') hadFallback = true
      const abort = entry.abort
      entry.abort = undefined
      abort?.abort()
    }
    if (hadFallback) rt?.inboxChanged?.()
  }

  function dispose() {
    if (disposed) return
    disposed = true
    clearAll()
    offInbox?.()
    streak.clear()
    inFlight.clear()
  }

  return {
    notePrompt,
    checkInbound,
    syncBots,
    clearAll,
    dispose,
    streakOf: botId => streak.get(botId) ?? 0,
    isParked: botId => parked.has(botId),
    isInFlight: id => inFlight.has(id),
    markInFlight: id => { inFlight.add(id) },
    unmarkInFlight: id => { inFlight.delete(id) },
  }
}
