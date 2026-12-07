import assert from 'node:assert/strict'
import { hostname } from 'node:os'
import { test } from 'node:test'
import { DEFAULT_MAX_REMOTE_STREAK, ENV, parseRelayUrl, resolveConfig } from '../src/config.js'

test('a relay address is a base address, with nothing attached that could hide a credential', () => {
  assert.deepEqual(parseRelayUrl(undefined), { url: undefined, problem: undefined })
  assert.deepEqual(parseRelayUrl('   '), { url: undefined, problem: undefined })
  assert.deepEqual(parseRelayUrl('  https://relay.example.com/  '), { url: 'https://relay.example.com', problem: undefined, insecure: false })
  // A relay behind a path prefix is fine too.
  assert.equal(parseRelayUrl('https://example.com/relay///').url, 'https://example.com/relay')
})

test('plain http is unremarkable on this machine and a warning anywhere else', () => {
  for (const address of ['http://127.0.0.1:8787', 'http://localhost:8787', 'http://[::1]:8787']) {
    assert.equal(parseRelayUrl(address).insecure, false, address)
  }
  assert.equal(parseRelayUrl('http://relay.example.com').insecure, true)
  assert.equal(parseRelayUrl('https://relay.example.com').insecure, false)
})

test('an address that is not a relay address is refused with the reason', () => {
  const refused = (address, expected) => {
    const parsed = parseRelayUrl(address)
    assert.equal(parsed.url, undefined, address)
    assert.match(parsed.problem, expected)
  }
  refused('relay.example.com', /not a valid URL/)
  refused('ftp://relay.example.com', /must start with http:\/\/ or https:\/\//)
  refused('https://user:pass@relay.example.com', /without a user name, a query or a fragment/)
  refused('https://relay.example.com/?token=abc', /without a user name, a query or a fragment/)
  refused('https://relay.example.com/#token', /without a user name, a query or a fragment/)
})

test('the plugin config comes first and the environment second', () => {
  const env = { [ENV.url]: 'https://env.example.com', [ENV.adminToken]: 'admin-token-0123456789', [ENV.instanceName]: 'From env' }
  const configured = resolveConfig({ url: 'https://config.example.com', instanceName: 'Configured' }, env)
  assert.equal(configured.url, 'https://config.example.com')
  assert.equal(configured.adminToken, 'admin-token-0123456789')
  assert.equal(configured.instanceName, 'Configured')

  const fromEnv = resolveConfig({}, env)
  assert.equal(fromEnv.url, 'https://env.example.com')
  assert.equal(fromEnv.instanceName, 'From env')
  // Nothing set at all leaves the address open, which is not a problem: the plugin then stays idle.
  assert.deepEqual(resolveConfig({}, {}), {
    enabled: true, url: undefined, problem: undefined, insecure: false, adminToken: undefined, token: undefined,
    instanceId: undefined, instanceName: hostname(), maxRemoteStreak: DEFAULT_MAX_REMOTE_STREAK,
  })
})

test('every setting has an environment variable', () => {
  const config = resolveConfig({}, {
    [ENV.url]: 'https://env.example.com',
    [ENV.adminToken]: 'the admin token',
    [ENV.token]: 'the instance token',
    [ENV.instanceId]: 'laptop',
    [ENV.instanceName]: 'Laptop',
  })
  assert.deepEqual(
    { url: config.url, adminToken: config.adminToken, token: config.token, instanceId: config.instanceId, instanceName: config.instanceName },
    { url: 'https://env.example.com', adminToken: 'the admin token', token: 'the instance token', instanceId: 'laptop', instanceName: 'Laptop' },
  )
  // The plugin config wins over each of them.
  const configured = resolveConfig({ adminToken: 'from config', instanceId: 'named' }, { [ENV.adminToken]: 'from env', [ENV.instanceId]: 'laptop' })
  assert.equal(configured.adminToken, 'from config')
  assert.equal(configured.instanceId, 'named')
})

test('without a name the machine names the instance, on one line and as long as the relay takes', () => {
  const long = 'x'.repeat(80)
  assert.equal(resolveConfig({ instanceName: `Line one\n${long}` }, {}).instanceName, `Line one ${'x'.repeat(51)}`)
})

test('the plugin can be switched off, by the config or by the environment', () => {
  assert.equal(resolveConfig({}, {}).enabled, true)
  assert.equal(resolveConfig({ enabled: false }, {}).enabled, false)
  assert.equal(resolveConfig({}, { [ENV.disabled]: '1' }).enabled, false)
  assert.equal(resolveConfig({}, { [ENV.disabled]: '0' }).enabled, true)
})

test('an instance id the relay would refuse is reported, and the streak limit can be set', () => {
  assert.match(resolveConfig({ instanceId: 'has spaces' }, {}).problem, /instance id "has spaces" may only use letters, digits and _ \. : -/)
  assert.equal(resolveConfig({ instanceId: 'laptop.upstairs-2:desk' }, {}).problem, undefined)
  assert.match(resolveConfig({ instanceId: 'x'.repeat(129) }, {}).problem, /at most 128/)
  assert.equal(resolveConfig({}, {}).maxRemoteStreak, DEFAULT_MAX_REMOTE_STREAK)
  assert.equal(resolveConfig({ maxRemoteStreak: 3 }, {}).maxRemoteStreak, 3)
  // 0 switches the guard off; anything that is not a whole number keeps the default.
  assert.equal(resolveConfig({ maxRemoteStreak: 0 }, {}).maxRemoteStreak, 0)
  for (const wrong of [-1, 2.5, '4', null]) {
    assert.equal(resolveConfig({ maxRemoteStreak: wrong }, {}).maxRemoteStreak, DEFAULT_MAX_REMOTE_STREAK, String(wrong))
  }
})
