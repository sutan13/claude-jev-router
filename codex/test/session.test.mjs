import assert from 'node:assert/strict'
import { test } from 'node:test'
import { askJev } from '../src/jev.mjs'
import { DEFAULTS, Session } from '../src/session.mjs'

const answer = (choice, probabilities, score = 0.1, noul = 0.02) => ({
  model: 'jev-test',
  answers: {
    tier: { type: 'choice', choice, probabilities, confidence: 0.85 },
    effort: { type: 'score', score, confidence: 0.9 },
    continuation: { type: 'noul', noul },
  },
})

/** A fetch that answers from a queue and records what it was sent. */
function fakeFetch(...replies) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    const next = replies.shift() ?? answer('sol', { sol: 1 })
    if (next === 'hang') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))))
    if (typeof next === 'number') return { ok: false, status: next, text: async () => 'nope' }
    return { ok: true, status: 200, text: async () => JSON.stringify(next) }
  }
  return { impl, calls }
}

const config = (over = {}) => ({ ...DEFAULTS, apiKey: 'test-key', ...over })

test('askJev sends the key as a bearer token and returns the answers', async () => {
  const { impl, calls } = fakeFetch(answer('luna', { luna: 1 }))
  const reply = await askJev({ key: 'k1', body: { a: 1 }, timeoutMs: 1000, fetchImpl: impl })
  assert.equal(reply.answers.tier.choice, 'luna')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer k1')
  assert.equal(calls[0].url, 'https://api.typesafe.ai/v1/systemone')
})

test('askJev reports a timeout and an HTTP error without throwing', async () => {
  assert.match((await askJev({ key: 'k', body: {}, timeoutMs: 20, fetchImpl: fakeFetch('hang').impl })).error, /^timeout/)
  assert.match((await askJev({ key: 'k', body: {}, timeoutMs: 1000, fetchImpl: fakeFetch(401).impl })).error, /401/)
})

test('a simple prompt is routed to luna with low effort', async () => {
  const { impl } = fakeFetch(answer('luna', { luna: 0.92, sol: 0.06, astra: 0.02 }))
  const route = await new Session(config(), { fetchImpl: impl }).route('rename foo to bar', 0)
  assert.equal(route.model, 'gpt-6-luna')
  assert.equal(route.effort, 'low')
})

test('a hard prompt goes to astra, capped at maxEffort', async () => {
  const { impl } = fakeFetch(answer('astra', { luna: 0.05, sol: 0.25, astra: 0.7 }, 3.8))
  const route = await new Session(config(), { fetchImpl: impl }).route('redesign the auth layer', 0)
  assert.equal(route.model, 'gpt-6.3-astra')
  assert.equal(route.effort, 'high')
})

test('no API key keeps the model in use and never calls Jev', async () => {
  const { impl, calls } = fakeFetch()
  const route = await new Session(config({ apiKey: '' }), { fetchImpl: impl }).route('hi', 0)
  assert.equal(route.model, undefined)
  assert.equal(route.notice, 'no API key')
  assert.equal(calls.length, 0)
})

test('a slow Jev times out and the turn keeps the model in use', async () => {
  const s = new Session(config({ jevTimeoutMs: 20 }), { fetchImpl: fakeFetch('hang').impl })
  s.current = { model: 'gpt-6.2-sol', effort: 'medium' }
  const route = await s.route('do something', 0)
  assert.equal(route.model, 'gpt-6.2-sol')
  assert.equal(route.effort, 'medium')
  assert.equal(route.notice, 'jev timeout')
})

test('an acknowledgement carries the last decision without calling Jev', async () => {
  const { impl, calls } = fakeFetch(answer('astra', { astra: 1 }, 2))
  const s = new Session(config(), { fetchImpl: impl })
  await s.route('refactor the parser', 0)
  const route = await s.route('ok lanjut', 1)
  assert.equal(route.model, 'gpt-6.3-astra')
  assert.equal(route.decision.source, 'carry')
  assert.equal(calls.length, 1)
})

test('the guard keeps astra over a large warm conversation, but lets luna in once the cache is cold', async () => {
  const s = new Session(config(), { fetchImpl: fakeFetch(answer('luna', { luna: 1 }), answer('luna', { luna: 1 })).impl })
  s.record({ prompt: 'big task', route: { model: 'gpt-6.3-astra', effort: 'high', decision: null }, lastMessage: 'done', toolCalls: 0, usage: { input: 150_000, cached: 140_000, output: 900 } }, 1_000)

  const warm = await s.route('rename x', 61_000)
  assert.equal(warm.model, 'gpt-6.3-astra')
  assert.equal(warm.effort, 'low', 'effort still follows Jev')
  assert.match(warm.decision.note, /kept astra: cache/)

  const cold = await s.route('rename y', 1_000 + 11 * 60_000)
  assert.equal(cold.model, 'gpt-6-luna')
})

test('off mode leaves the model alone and never calls Jev', async () => {
  const { impl, calls } = fakeFetch()
  const s = new Session(config({ mode: 'off' }), { fetchImpl: impl })
  assert.equal((await s.route('anything', 0)).model, undefined)
  assert.equal(calls.length, 0)
})

test('suggest mode shows the pick but keeps the model, also for an acknowledgement', async () => {
  const s = new Session(config({ mode: 'suggest' }), { fetchImpl: fakeFetch(answer('astra', { astra: 1 })).impl })
  s.current = { model: 'gpt-6.2-sol', effort: 'medium' }
  const first = await s.route('hard thing', 0)
  assert.equal(first.model, 'gpt-6.2-sol')
  assert.equal(first.notice, 'suggest: astra · low')
  const ack = await s.route('ok', 1)
  assert.equal(ack.model, 'gpt-6.2-sol')
})

test('a pin forces the tier without asking Jev; unpin restores routing', async () => {
  const { impl, calls } = fakeFetch(answer('luna', { luna: 1 }))
  const s = new Session(config(), { fetchImpl: impl })
  assert.match(s.command(['pin', 'astra', 'max']), /pinned astra · max/)
  const pinned = await s.route('anything', 0)
  assert.equal(pinned.model, 'gpt-6.3-astra')
  assert.equal(pinned.effort, 'max')
  assert.equal(calls.length, 0)
  s.command(['unpin'])
  assert.equal((await s.route('rename', 1)).model, 'gpt-6-luna')
  assert.match(s.command(['pin', 'opus']), /needs a tier/)
})

test('record keeps context for the next Jev call and tallies use per model', async () => {
  const { impl, calls } = fakeFetch()
  const s = new Session(config(), { fetchImpl: impl })
  s.record({ prompt: 'first', route: { model: 'gpt-6-luna', effort: 'low', decision: null }, lastMessage: 'reply one', toolCalls: 2, usage: { input: 9000, cached: 6000, output: 120 } }, 5)
  await s.route('second', 10)
  assert.equal(calls[0].body.state.previous_prompt, 'first')
  assert.equal(calls[0].body.state.last_reply, 'reply one')
  assert.equal(s.contextTokens, 3000)
  assert.equal(s.tierCounts.luna, 1)
  assert.match(s.status(), /gpt-6-luna: 1 turns, in 9.0k \(cached 6.0k\), out 120/)
})

test('custom model ids from the config are used', async () => {
  const s = new Session(config({ models: { luna: 'my-mini', sol: 'my-mid', astra: 'my-max' } }), {
    fetchImpl: fakeFetch(answer('sol', { sol: 1 })).impl,
  })
  assert.equal((await s.route('add a test', 0)).model, 'my-mid')
})
