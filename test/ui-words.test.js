// The page's words and its calls to the back end: what can be checked without a browser.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PageError, call } from '../ui/api.js'
import { languageOf, words } from '../ui/i18n.js'

test('the page is written in Chinese for the Chinese locales and in English for the rest', () => {
  for (const tag of ['zh', 'zh-CN', 'zh-Hans', 'ZH-cn']) assert.equal(languageOf(tag), 'zh', tag)
  for (const tag of ['en', 'en-US', 'ja', 'de-CH', '', undefined, 'zh-TW']) assert.equal(languageOf(tag), 'en', String(tag))
})

test('a line takes its values, and its plural form by the number', () => {
  const zh = words('zh')
  const en = words('en')
  assert.equal(zh.t(zh.registeredAs, { name: '办公室' }), '以“办公室”注册')
  assert.equal(en.t(en.registeredAs, { name: 'Office' }), 'Registered as “Office”')
  assert.equal(en.t(en.others, { instances: 1, bots: 1 }), '1 instance · 1 remote Bot')
  assert.equal(en.t(en.others, { instances: 2, bots: 0 }), '2 instances · 0 remote Bots')
  assert.equal(zh.t(zh.others, { instances: 2, bots: 3 }), '2 个实例 · 3 个远端 Bot')
  // A value nobody passed stays as it was written, rather than reading "undefined".
  assert.equal(en.t(en.registry.bots, {}), 'Bots: {names}')
})

test('every state the back end reports has a word in both languages', () => {
  for (const lang of ['zh', 'en']) {
    const t = words(lang)
    for (const state of ['online', 'connecting', 'offline', 'unauthorized', 'paused', 'stopped', 'idle', 'disabled', 'unconfigured']) {
      assert.equal(typeof t.state[state], 'string', `${lang} has no word for ${state}`)
    }
  }
})

test('a call answers what the back end sent, and a refusal as a PageError carrying its code', async () => {
  const answerWith = (body, status = 200) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  assert.deepEqual(await call('status', undefined, { fetch: answerWith({ ok: true, value: { state: 'online' } }) }), { state: 'online' })
  await assert.rejects(
    call('connect', { url: 'x' }, { fetch: answerWith({ ok: false, error: { code: 'admin-token-required', message: 'Enter it.' } }) }),
    error => error instanceof PageError && error.code === 'admin-token-required' && error.message === 'Enter it.',
  )
  // The app's own refusals, as the page words them.
  await assert.rejects(call('status', undefined, { fetch: answerWith('not found', 404) }), error => error.code === 'no-route')
  await assert.rejects(call('status', undefined, { fetch: answerWith('forbidden', 403) }), error => error.code === 'forbidden')
  await assert.rejects(call('status', undefined, { fetch: answerWith('down', 502) }), error => error.code === 'http-502')
  await assert.rejects(call('status', undefined, { fetch: answerWith('not json') }), error => error.code === 'bad-answer')
  await assert.rejects(call('status', undefined, { fetch: async () => { throw new TypeError('Failed to fetch') } }), error => error.code === 'network')
})

test('a call is a POST to the plugin\'s route, with the endpoint and payload in the body', async () => {
  const seen = []
  await call('removeInstance', { id: 'ghost', adminToken: 't' }, { fetch: async (url, init) => {
    seen.push({ url, init })
    return new Response(JSON.stringify({ ok: true, value: null }))
  } })
  assert.equal(seen[0].url, 'api/dsbot-relay')
  assert.equal(seen[0].init.method, 'POST')
  assert.equal(seen[0].init.credentials, 'same-origin')
  assert.deepEqual(JSON.parse(seen[0].init.body), { endpoint: 'removeInstance', payload: { id: 'ghost', adminToken: 't' } })
})
