// The relay's HTTP API, as one small client. Every request carries a bearer token: the admin
// token to register, the instance's own token for everything after.
import { RELAY_PATHS } from './protocol.js'

export class RelayApiError extends Error {
  constructor(status, message, retryAfter = undefined) {
    super(message)
    this.name = 'RelayApiError'
    this.status = status
    this.retryAfter = retryAfter
  }
}

/** One line for a log or a Bot: what went wrong. It never holds a token. */
export function explainError(error) {
  if (error instanceof RelayApiError) return `the relay answered ${error.status}: ${error.message}`
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'the relay did not answer in time'
  const code = error?.cause?.code ?? error?.code
  return code ? `${error.message} (${code})` : String(error?.message ?? error)
}

function retryAfterOf(response) {
  const seconds = Number(response.headers.get('retry-after'))
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined
}

export class RelayClient {
  constructor({ baseUrl, token, fetch = globalThis.fetch, timeoutMs = 15_000 }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '')
    this.token = token
    this.fetch = fetch
    this.timeoutMs = timeoutMs
  }

  /**
   * Joins the relay. `token` is the secret the instance presents from then on. An id that is
   * already registered can only be re-registered by someone who also knows `previousToken`,
   * its current secret: the relay answers 409 otherwise.
   */
  async register(instanceId, name, token, previousToken) {
    await this.call('POST', RELAY_PATHS.register, { instanceId, name, token, ...(previousToken ? { previousToken } : {}) })
  }

  async me() {
    return this.call('GET', RELAY_PATHS.me)
  }

  async updateProfile(profile) {
    await this.call('PATCH', RELAY_PATHS.profile, profile)
  }

  /** Replaces everything this instance publishes. */
  async syncBots(bots) {
    // A relay from before bot ownership answered 204 here; treat that as "all accepted".
    const response = await this.call('PUT', RELAY_PATHS.bots, { bots })
    return {
      accepted: typeof response?.accepted === 'number' ? response.accepted : bots.length,
      conflicted: Array.isArray(response?.conflicted) ? response.conflicted : [],
    }
  }

  async directory() {
    return this.call('GET', RELAY_PATHS.directory)
  }

  async send(message) {
    return this.call('POST', RELAY_PATHS.messages, { message })
  }

  /** Long poll. A small `waitSeconds` makes this a quick drain. */
  async poll(waitSeconds, signal) {
    return this.call('GET', `${RELAY_PATHS.poll}?wait=${waitSeconds}`, undefined, (waitSeconds + 15) * 1000, signal)
  }

  /** Says this instance is going offline on purpose, so the relay stops showing it as online right away. */
  async pause() {
    await this.call('POST', RELAY_PATHS.pause)
  }

  /** Leaves the relay. The instance's Bots leave the directory and its queue is dropped. */
  async unregister() {
    await this.call('DELETE', RELAY_PATHS.me)
  }

  /**
   * Admin only. Forgets an instance that can no longer unregister itself; its Bots and the
   * messages waiting for it go with it. `token` here is the admin token.
   */
  async removeInstance(instanceId) {
    await this.call('DELETE', `${RELAY_PATHS.adminInstances}/${encodeURIComponent(instanceId)}`)
  }

  async ack(ids) {
    await this.call('POST', RELAY_PATHS.ack, { ids })
  }

  async health() {
    return this.call('GET', RELAY_PATHS.health)
  }

  async call(method, path, body, timeoutMs = this.timeoutMs, signal = undefined) {
    const cut = cutoff(timeoutMs, signal)
    let response
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: cut.signal,
      })
    } finally {
      cut.release()
    }
    const text = await response.text()
    let parsed
    try {
      parsed = text ? JSON.parse(text) : undefined
    } catch {
      parsed = undefined
    }
    if (!response.ok) {
      const message = typeof parsed?.error === 'string' ? parsed.error : `${response.status} ${response.statusText}`
      throw new RelayApiError(response.status, message, retryAfterOf(response))
    }
    return parsed
  }
}

/**
 * A signal that ends with `signal` or when `ms` has passed, whichever comes first. Written
 * out rather than `AbortSignal.any`, which the Node of an older DSH may not have.
 */
function cutoff(ms, signal) {
  const controller = new AbortController()
  const follow = () => controller.abort(signal.reason)
  const timer = setTimeout(() => controller.abort(new DOMException('The relay did not answer in time', 'TimeoutError')), ms)
  timer.unref?.()
  if (signal?.aborted) follow()
  else signal?.addEventListener('abort', follow, { once: true })
  return {
    signal: controller.signal,
    release: () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', follow)
    },
  }
}
