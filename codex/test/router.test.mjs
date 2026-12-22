import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  TIERS,
  buildRequest,
  decide,
  downgradeAllowed,
  estimateContext,
  isAcknowledgement,
  pickEffort,
  pickTier,
  redact,
} from '../src/router.mjs'

const CFG = { tiers: TIERS, riskTolerance: 0.25, minEffort: 'low', maxEffort: 'high' }

test('pickTier leans up when the stronger tiers hold too much probability', () => {
  assert.equal(pickTier({ luna: 0.9, sol: 0.08, astra: 0.02 }, TIERS, 0.25), 'luna')
  assert.equal(pickTier({ luna: 0.6, sol: 0.3, astra: 0.1 }, TIERS, 0.25), 'sol')
  assert.equal(pickTier({ luna: 0.1, sol: 0.5, astra: 0.4 }, TIERS, 0.25), 'astra')
})

test('pickEffort rounds the score and respects the caps', () => {
  assert.equal(pickEffort(0.2, 'low', 'high'), 'low')
  assert.equal(pickEffort(1.6, 'low', 'high'), 'high')
  assert.equal(pickEffort(3.9, 'low', 'high'), 'high')
  assert.equal(pickEffort(0, 'medium', 'max'), 'medium')
  assert.equal(pickEffort(3.9, 'low', 'max'), 'max')
})

test('a continuation keeps the previous decision', () => {
  const previous = { tier: 'astra', effort: 'high', confidence: 0.9, source: 'jev' }
  const next = decide({ continuation: { noul: 0.95 }, tier: { choice: 'luna', probabilities: { luna: 1 }, confidence: 1 } }, CFG, previous)
  assert.equal(next.tier, 'astra')
  assert.equal(next.source, 'carry')
})

test('without a tier answer the middle tier is used', () => {
  assert.equal(decide({ effort: { score: 0 } }, CFG, null).tier, 'sol')
})

test('acknowledgements are recognised, new requests are not', () => {
  for (const text of ['ok', 'okey push', 'lanjut aja', 'Sip!', 'go on', 'yes do it']) assert.ok(isAcknowledgement(text), text)
  for (const text of ['', 'ok tapi tambahkan test', 'fix the login bug', 'lanjut ke file berikutnya dan refactor']) {
    assert.ok(!isAcknowledgement(text), text)
  }
})

test('redact strips pasted blocks and credentials', () => {
  const out = redact(
    'key sk-abcdefghijklmnopqrstuv dan <pasted_content id="1">rahasia</pasted_content> ' +
      'Authorization: Bearer abcdef0123456789xyz password=hunter22 ghp_abcdefghijklmnopqrstuvwxyz0123',
  )
  for (const leak of ['sk-abcdef', 'rahasia', 'abcdef0123456789xyz', 'hunter22', 'ghp_']) assert.ok(!out.includes(leak), leak)
  assert.ok(out.includes('[pasted content]'))
})

test('the Jev request asks about the Codex tiers and carries redacted context', () => {
  const body = buildRequest({ prompt: 'fix it token=abc123456789', previousPrompt: 'earlier', lastReply: 'x'.repeat(2000) }, 'jev-latest', TIERS)
  assert.deepEqual(Object.keys(body.questions.tier.criteria), ['luna', 'sol', 'astra'])
  assert.ok(!body.state.prompt.includes('abc123456789'))
  assert.equal(body.state.previous_prompt, 'earlier')
  assert.ok(body.state.last_reply.length <= 601)
})

test('the cache guard blocks a downgrade over a large warm conversation only', () => {
  const base = { fromRank: 2, toRank: 0, guardTokens: 40_000, cacheTtlMs: 600_000 }
  assert.equal(downgradeAllowed({ ...base, contextTokens: 120_000, idleMs: 60_000 }), false)
  assert.equal(downgradeAllowed({ ...base, contextTokens: 120_000, idleMs: 700_000 }), true, 'cold cache')
  assert.equal(downgradeAllowed({ ...base, contextTokens: 10_000, idleMs: 60_000 }), true, 'small conversation')
  assert.equal(downgradeAllowed({ ...base, fromRank: 0, toRank: 2, contextTokens: 120_000, idleMs: 0 }), true, 'moving up')
  assert.equal(downgradeAllowed({ ...base, fromRank: -1, contextTokens: 120_000, idleMs: 0 }), true, 'unknown model')
})

test('estimateContext spreads the turn input over its model requests', () => {
  assert.equal(estimateContext(9000, 2), 3000)
  assert.equal(estimateContext(9000, 0), 9000)
})
