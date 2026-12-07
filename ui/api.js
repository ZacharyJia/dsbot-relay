// How the page reaches its back end: the plugin's own route on the app's API, called the way
// the app calls its own. Document-relative, so it works under a mounted base path too.
const ROUTE = 'api/dsbot-relay'

/** A request that came back with a refusal. `code` says which one, so the page can word it. */
export class PageError extends Error {
  constructor(code, message) {
    super(message ?? code)
    this.name = 'PageError'
    this.code = code
  }
}

/** Asks the back end for `endpoint`, and returns what it answers. Throws a PageError otherwise. */
export async function call(endpoint, payload, { fetch: fetchImpl = globalThis.fetch } = {}) {
  let response
  try {
    response = await fetchImpl(ROUTE, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload: payload ?? null }),
    })
  } catch {
    throw new PageError('network')
  }
  if (!response.ok) {
    // A 404 is the route not being there: the plugin is off, or this window only shows the team.
    throw new PageError(response.status === 404 ? 'no-route' : response.status === 403 ? 'forbidden' : `http-${response.status}`)
  }
  let result
  try {
    result = await response.json()
  } catch {
    throw new PageError('bad-answer')
  }
  if (!result?.ok) throw new PageError(result.error?.code ?? 'failed', result.error?.message)
  return result.value
}
