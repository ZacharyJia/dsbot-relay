// The route the settings page talks to: one exact Fetch route on the app's shared /api channel,
// the way DS Bot's own `api/bot` route works. Only the app's owner reaches an exact route; the
// connection service sees to that before the request comes here.
import { isRecord } from './protocol.js'
import { Refused } from './controller.js'

export const RELAY_ROUTE = '/api/dsbot-relay'

const ENDPOINTS = new Set(['status', 'connect', 'disconnect', 'directory', 'removeInstance'])
/** Nothing the page sends is longer than this, so nothing longer is read. */
const LONGEST = { url: 2000, instanceName: 200, adminToken: 1000, id: 128, refresh: 8 }

/** The Fetch-shaped handler for `ctx.connection.fetch.register`. `fault` is told what broke, for the log. */
export function relayRoute(controller, { fault = (line) => console.error(`[dsbot-relay] ${line}`) } = {}) {
  return async (request) => {
    let body
    try {
      body = await request.json()
    } catch {
      body = {}
    }
    const result = await answer(controller, body, fault)
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
  }
}

/** `{ endpoint, payload }` in, `{ ok: true, value }` or `{ ok: false, error: { code, message } }` out. */
export async function answer(controller, body, fault = () => {}) {
  const endpoint = typeof body?.endpoint === 'string' ? body.endpoint : ''
  if (!ENDPOINTS.has(endpoint)) return failure('unknown-endpoint', `The relay settings have no "${endpoint}" request.`)
  try {
    return { ok: true, value: await controller[endpoint](bounded(body.payload)) }
  } catch (error) {
    if (error instanceof Refused) return failure(error.code, error.message)
    // What broke is for the log, not the page. Nothing of it is put in an answer.
    fault(`the settings page's "${endpoint}" request failed: ${error?.stack ?? error}`)
    return failure('failed', 'The relay settings could not do that. DS Bot\'s diagnostics have the details.')
  }
}

/** The fields the requests are read by, cut to the length each may have. */
function bounded(payload) {
  const source = isRecord(payload) ? payload : {}
  const out = {}
  for (const [field, max] of Object.entries(LONGEST)) {
    if (typeof source[field] === 'string') out[field] = source[field].slice(0, max)
  }
  if (typeof source.refresh === 'boolean') out.refresh = source.refresh
  return out
}

function failure(code, message) {
  return { ok: false, error: { code, message } }
}
