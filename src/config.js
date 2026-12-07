// What the plugin was told. The profile's plugin config comes first, the environment second.
import { hostname } from 'node:os'
import { INSTANCE_ID_PATTERN, INSTANCE_NAME_MAX } from './protocol.js'

export const ENV = Object.freeze({
  url: 'DSBOT_RELAY_URL',
  adminToken: 'DSBOT_RELAY_ADMIN_TOKEN',
  token: 'DSBOT_RELAY_TOKEN',
  instanceId: 'DSBOT_RELAY_INSTANCE_ID',
  instanceName: 'DSBOT_RELAY_NAME',
  disabled: 'DSBOT_RELAY_DISABLED',
})

/**
 * Turns in a row that remote messages may start in one Bot's chat before the user has written
 * there. 0 switches the guard off, for a team meant to keep working without a person.
 */
export const DEFAULT_MAX_REMOTE_STREAK = 12

/**
 * The relay's base address. It is checked here because the token travels to it with every
 * request: only http and https, nothing that looks like a credential.
 */
export function parseRelayUrl(value) {
  const address = text(value)
  if (address === undefined) return { url: undefined, problem: undefined }
  let parsed
  try {
    parsed = new URL(address)
  } catch {
    return { url: undefined, problem: `The relay address "${address}" is not a valid URL.` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { url: undefined, problem: `The relay address must start with http:// or https:// (it is "${address}").` }
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    return { url: undefined, problem: 'The relay address must be the relay\'s base address, without a user name, a query or a fragment.' }
  }
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || /^127\./.test(parsed.hostname)
  return {
    url: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`,
    problem: undefined,
    // Plain http is fine on this machine; anywhere else the token and every message travel in clear.
    insecure: parsed.protocol === 'http:' && !loopback,
  }
}

/** `problem` says why the plugin cannot connect, in a line a Bot can pass on to the user. */
export function resolveConfig(config = {}, env = process.env) {
  const pick = (key, name) => text(config[key]) ?? text(env[name])
  const address = parseRelayUrl(pick('url', ENV.url))
  const givenId = text(pick('instanceId', ENV.instanceId))
  const idProblem = givenId !== undefined && !(INSTANCE_ID_PATTERN.test(givenId) && givenId.length <= 128)
    ? `The instance id "${givenId}" may only use letters, digits and _ . : -, and at most 128 of them.`
    : undefined
  return {
    enabled: config.enabled !== false && text(env[ENV.disabled]) !== '1',
    url: address.url,
    problem: address.problem ?? idProblem,
    insecure: address.insecure === true,
    adminToken: text(pick('adminToken', ENV.adminToken)),
    token: text(pick('token', ENV.token)),
    instanceId: givenId,
    instanceName: text(pick('instanceName', ENV.instanceName))?.replace(/[\t\r\n\v\f]+/g, ' ').trim().slice(0, INSTANCE_NAME_MAX) || hostname(),
    maxRemoteStreak: nonNegativeInteger(config.maxRemoteStreak) ?? DEFAULT_MAX_REMOTE_STREAK,
  }
}

function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}
