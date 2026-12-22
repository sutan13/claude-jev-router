import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import type { JevTurnLog } from '../types'
import { decide, expiredKeys, isAcknowledgement, pickEffort, pickTier, redact, report, requestCost, switchPaysOff } from './router'

const CFG = { tiers: ['haiku', 'sonnet', 'opus'] as const, riskTolerance: 0.25, minEffort: 'low', maxEffort: 'high' } as const

test('pickTier leans up when the stronger tiers hold too much probability', () => {
  expect(pickTier({ haiku: 0.9, sonnet: 0.08, opus: 0.02 }, CFG.tiers, 0.25)).toBe('haiku')
  expect(pickTier({ haiku: 0.6, sonnet: 0.3, opus: 0.1 }, CFG.tiers, 0.25)).toBe('sonnet')
  expect(pickTier({ haiku: 0.1, sonnet: 0.5, opus: 0.4 }, CFG.tiers, 0.25)).toBe('opus')
})

test('pickEffort rounds the score and respects the caps', () => {
  expect(pickEffort(0.2, 'low', 'high')).toBe('low')
  expect(pickEffort(1.6, 'low', 'high')).toBe('high')
  expect(pickEffort(3.9, 'low', 'high')).toBe('high')
  expect(pickEffort(0, 'medium', 'max')).toBe('medium')
})

test('a continuation keeps the previous decision', () => {
  const previous = { tier: 'opus', effort: 'high', confidence: 0.9, source: 'jev' } as const
  const next = decide({ continuation: { noul: 0.95 }, tier: { choice: 'haiku', probabilities: { haiku: 1 }, confidence: 1 } }, CFG, previous)
  expect(next.tier).toBe('opus')
  expect(next.source).toBe('carry')
})

const JEV_ANSWER = {
  model: 'jev-1.13.0',
  answers: {
    tier: { type: 'choice', choice: 'haiku', probabilities: { haiku: 0.92, sonnet: 0.06, opus: 0.02 }, confidence: 0.85 },
    effort: { type: 'score', score: 0.1, confidence: 0.9 },
    continuation: { type: 'noul', noul: 0.02 },
  },
  usage: { input_tokens: 400, output_tokens: 30 },
}

function engineBottom(
  on: On,
  seen: { models: string[]; efforts: unknown[]; bodies: string[] },
  statuses: (string | undefined)[] = [],
  turnUsage = { output: 5, cacheRead: 0 },
) {
  mock.env(on, { TYPESAFE_API_KEY: 'test-key' })
  mock.clock(on, { now: 1_800_000_000_000 })
  on('ui.log', async () => ({ value: undefined }))
  on('http.fetch', async (_$, e) => {
    seen.bodies.push(typeof e.init?.body === 'string' ? e.init.body : '')
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(JEV_ANSWER) } }
  })
  on('session.messages', async () => ({ value: [] }))
  on('ui.status', async (_$, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', async () => ({ value: undefined }))
  on('prompt.submit', async (_$, e) => ({ text: e.text }))
  on('turn.step', async function* (_$, e) {
    seen.models.push(e.model)
    seen.efforts.push(e.effort)
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'done',
      toolUses: [],
      stopReason: 'end_turn',
      usage: {
        model: e.model,
        input_tokens: 10,
        output_tokens: turnUsage.output,
        cache_read_input_tokens: turnUsage.cacheRead,
        cache_creation_input_tokens: 0,
      },
    }
  })
}

async function drain(stream: AsyncIterable<unknown>) {
  for await (const _ of stream) {
    // chunks are not needed here
  }
}

test('a simple prompt is routed to haiku with low effort', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.prompt.submit({ text: 'rename foo to bar in utils.ts', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 1 }))
  await drain($.turn.step({ turnId: 't1', index: 1, model: 'claude-opus-5-6', effort: 'high', messageCount: 3 }))

  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5'])
  expect(seen.efforts).toEqual(['low', 'low'])
  expect(JSON.parse(seen.bodies[0] ?? '{}').state.prompt).toBe('rename foo to bar in utils.ts')
})

test('the cache guard keeps the expensive model in a long conversation', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.prompt.submit({ text: 'what does this function return?', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 't2', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 120 }))

  expect(seen.models).toEqual(['claude-opus-5-6'])
})

test('off mode leaves the model alone and never calls Jev', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.command.run({ command: 'jev', args: 'off', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  await $.prompt.submit({ text: 'refactor the whole auth module', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 't3', index: 0, model: 'claude-sonnet-5-6', effort: 'medium', messageCount: 1 }))

  expect(seen.bodies).toEqual([])
  expect(seen.models).toEqual(['claude-sonnet-5-6'])
})

test('the status line shows the decision and tallies without running /jev', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  const statuses: (string | undefined)[] = []
  engineBottom(on, seen, statuses)

  await $.prompt.submit({ text: 'rename foo to bar in utils.ts', wait: false, origin: { kind: 'composer' } })

  expect(statuses.at(-1)).toBe('jev ● auto │ haiku·low 85% │ H1 S0 O0')
})

test('acknowledgements are recognised, new requests are not', () => {
  for (const text of ['ok', 'okey push', 'Lanjut aja!', 'sip', 'gas', 'iya lanjutkan', 'go on']) {
    expect(isAcknowledgement(text)).toBe(true)
  }
  for (const text of ['okey lanjut phase 2', 'sudH aktif', 'push ke branch dev', '', 'ok ok ok ok ok']) {
    expect(isAcknowledgement(text)).toBe(false)
  }
})

test('redact strips pasted blocks and credentials', () => {
  const out = redact(
    'pakai ini <pasted_content id="1">rahasia panjang</pasted_content> lalu ' +
      'https://www.rechat.id/api/v1/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8/messages dan token=abcdef123456 ' +
      'Authorization: Bearer abcdefghijklmnop1234 ghp_0123456789abcdefghijABCDEFGHIJ',
  )
  expect(out.includes('rahasia')).toBe(false)
  expect(out.includes('a1b2c3d4e5f6')).toBe(false)
  expect(out.includes('abcdef123456')).toBe(false)
  expect(out.includes('abcdefghijklmnop1234')).toBe(false)
  expect(out.includes('ghp_')).toBe(false)
  expect(out.includes('pakai ini [pasted content] lalu')).toBe(true)
  expect(redact('rename foo to bar in utils.ts')).toBe('rename foo to bar in utils.ts')
})

test('switchPaysOff weighs the cache rewrite against the savings', () => {
  const base = { contextTokens: 220_000, idleMs: 60_000, outputPerRequest: 1_100, horizon: 10, cacheTtlMs: 3_600_000 }
  // Haiku is cheap enough to repay its rewrite within a few requests; Sonnet is not.
  expect(switchPaysOff({ ...base, from: 'claude-opus-5-6', to: 'claude-haiku-5-5' })).toBe(true)
  expect(switchPaysOff({ ...base, from: 'claude-opus-5-6', to: 'claude-sonnet-5-6' })).toBe(false)
  // A cold cache has to be rewritten anyway.
  expect(switchPaysOff({ ...base, idleMs: 2 * 3_600_000, from: 'claude-opus-5-6', to: 'claude-sonnet-5-6' })).toBe(true)
  // A small conversation is cheap to move.
  expect(switchPaysOff({ ...base, contextTokens: 20_000, from: 'claude-opus-5-6', to: 'claude-sonnet-5-6' })).toBe(true)
  // Moving up is never blocked.
  expect(switchPaysOff({ ...base, from: 'claude-haiku-5-5', to: 'claude-opus-5-6' })).toBe(true)
})

test('a task notification keeps the model in use and never calls Jev', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.command.run({ command: 'jev', args: 'pin sonnet medium', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  await $.prompt.submit({ text: 'fix the login bug', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'n1', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 5 }))
  await $.prompt.submit({ text: '<task-notification>done</task-notification>', wait: false, origin: { kind: 'task-notification' } })
  await drain($.turn.step({ turnId: 'n2', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 9 }))

  expect(seen.bodies).toEqual([])
  expect(seen.models).toEqual(['claude-sonnet-5-6', 'claude-sonnet-5-6'])
})

test('an acknowledgement carries the last decision without calling Jev', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.prompt.submit({ text: 'rename foo to bar in utils.ts', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'a1', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 1 }))
  await $.prompt.submit({ text: 'okey push', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'a2', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 5 }))

  expect(seen.bodies.length).toBe(1)
  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5'])
})

test('the guard keeps opus over a large warm cache but lets haiku in', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen, [], { output: 1_000, cacheRead: 220_000 })

  await $.command.run({ command: 'jev', args: 'pin opus high', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  await $.prompt.submit({ text: 'design the sync engine', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'g1', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 60 }))
  await $.command.run({ command: 'jev', args: 'pin sonnet', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  await $.prompt.submit({ text: 'explain this function', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'g2', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 64 }))
  await $.command.run({ command: 'jev', args: 'pin haiku', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  await $.prompt.submit({ text: 'what is 2 + 2', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'g3', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 68 }))

  expect(seen.models).toEqual(['claude-opus-5-6', 'claude-opus-5-6', 'claude-haiku-5-5'])
})

test('the prompt sent to Jev has pasted content removed', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.prompt.submit({ text: 'cek ini <pasted_content id="9">API_KEY=sk-abcdefghijklmnopqrstu</pasted_content>', wait: false, origin: { kind: 'composer' } })

  expect(JSON.parse(seen.bodies[0] ?? '{}').state.prompt).toBe('cek ini [pasted content]')
})

test('a slow Jev times out and the turn keeps the model in use', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  mock.env(on, { TYPESAFE_API_KEY: 'test-key' })
  const clock = mock.clock(on, { now: 1_800_000_000_000 })
  on('ui.log', async () => ({ value: undefined }))
  on('ui.status', async () => ({ value: undefined }))
  on('ui.toast', async () => ({ value: undefined }))
  on('session.messages', async () => ({ value: [] }))
  on('http.fetch', () => new Promise(() => {}))
  on('prompt.submit', async (_$, e) => ({ text: e.text }))
  on('turn.step', async function* (_$, e) {
    seen.models.push(e.model)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  await drain($.turn.step({ turnId: 's1', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 3 }))
  const submitted = $.prompt.submit({ text: 'rename foo to bar', wait: false, origin: { kind: 'composer' } })
  await clock.advance(3_500)
  await submitted
  await drain($.turn.step({ turnId: 's2', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 7 }))

  expect(seen.models).toEqual(['claude-opus-5-6', 'claude-opus-5-6'])
})

test('a herdr message typed into the composer keeps the model in use', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.prompt.submit({ text: 'refactor the payment module', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'h1', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 3 }))
  await $.prompt.submit({ text: '<hc from="t1b">Tugas read-only: ls saja</hc>', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'h2', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 7 }))

  expect(seen.bodies.length).toBe(1)
  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5'])
})

test('a slash command turn does not inherit a cheaper routed model', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.prompt.submit({ text: 'hallo', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'c1', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 3 }))
  await $.prompt.submit({
    text: '/code-review',
    command: { name: 'code-review', args: '' },
    wait: false,
    origin: { kind: 'composer' },
  })
  await drain($.turn.step({ turnId: 'c2', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 7 }))

  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-opus-5-6'])
})

test('requestCost does not credit the router for a cache rewrite its own switch caused', () => {
  const tokens = { input: 0, cacheRead: 0, cacheWrite: 100_000, output: 0, cacheTtlMs: 3_600_000 }
  const stayed = requestCost({ ...tokens, model: 'claude-sonnet-5-6', switchedContext: 0 })
  const switched = requestCost({ ...tokens, model: 'claude-sonnet-5-6', switchedContext: 100_000 })
  expect(stayed).toEqual({ cost: 0.4, opusCost: 0.8 })
  expect(switched).toEqual({ cost: 0.4, opusCost: 0.02 })
  expect(requestCost({ ...tokens, model: 'some-other-model', switchedContext: 0 })).toBe(null)
})

test('expiredKeys picks turn logs older than 90 days and nothing else', () => {
  const now = Date.parse('2026-12-22T10:00:00Z')
  expect(expiredKeys(['turns:2026-09-23', 'turns:2026-09-24', 'turns:2026-12-22', 'other'], now)).toEqual(['turns:2026-09-23'])
})

const LOGGED: JevTurnLog = {
  id: 'x',
  at: 0,
  model: 'claude-haiku-5-5',
  source: 'jev',
  reason: 'answer',
  tokens: { steps: 1, input: 1, cacheRead: 0, cacheWrite: 0, output: 1 },
  cost: 1,
  opusCost: 4,
}

test('report advises a lower risk only on enough bad ratings of routed turns', () => {
  const bad = Array.from({ length: 5 }, () => ({ ...LOGGED, rating: 'bad' as const }))
  expect(report(bad, 7, 0.25)).toContain('lower riskTolerance (now 0.25)')
  expect(report(bad, 7, 0.25)).toContain('saved ~$15.00 (75%)')
  expect(report(bad.slice(1), 7, 0.25)).toContain('4 of 5 needed')
  expect(report(bad.map(t => ({ ...t, source: 'pin' as const })), 7, 0.25)).toContain('0 of 5 needed')
  expect(report([], 7, 0.25)).toContain('no turns logged yet')
  expect(report([{ ...LOGGED, cost: 6 }], 1, 0.25)).toContain('extra ~$2.00 (50%)')
})

/** A store in memory that records its writes; the first `refusals` of them lose their race. */
function recordingStore(on: On, entries: Record<string, unknown> = {}, refusals = 0) {
  const held = new Map(Object.entries(entries))
  const seen = { writes: [] as string[], deleted: [] as string[] }
  let version = 1
  on('store.keys', async () => ({ value: [...held.keys()] }))
  on('store.get', async (_$, e) => ({ value: held.get(e.key), version: held.has(e.key) ? version : 0 }))
  on('store.set', async (_$, e) => {
    if (refusals-- > 0) return { value: { isSet: false, version } }
    if (e.ifVersion !== (held.has(e.key) ? version : 0)) return { value: { isSet: false, version } }
    seen.writes.push(JSON.stringify(e.value))
    held.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: { isSet: true, version: ++version } }
  })
  on('store.delete', async (_$, e) => {
    seen.deleted.push(e.key)
    held.delete(e.key)
    return { value: undefined }
  })
  return seen
}

async function jev($: Engine, args: string): Promise<string> {
  const result = await $.command.run({
    command: 'jev',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 120 },
  })
  return result.text ?? ''
}

async function runTurn($: Engine, turnId: string, text: string, messageCount: number) {
  await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId, index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount }))
  await $.turn.complete({ turnId, answer: 'secret answer', durationMs: 5, isAborted: false, reason: 'answer' })
}

test('turns are logged, rated and reported, without any prompt or answer text', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)
  const { writes, deleted } = recordingStore(on, { 'turns:2020-01-01': [LOGGED] })
  on('turn.complete', async (_$, e) => ({ text: e.answer }))

  expect(await jev($, 'good')).toContain('no routed turn to rate')
  await runTurn($, 'r1', 'rename the secretprompt variable', 1)
  expect(await jev($, 'bad')).toContain('rated bad (claude-haiku-5-5 · low)')
  await jev($, 'good')
  await jev($, 'pin opus')
  await runTurn($, 'r2', 'another secretprompt', 5)

  const text = await jev($, 'report')
  expect(text).toContain('last 7 days: 2 turns')
  expect(text).toContain('claude-haiku-5-5: 1 turns')
  expect(text).toContain('jev 1, carry 0, pin 1, kept as is 0')
  expect(text).toContain("router's choice good 1, bad 0 (0% bad); pinned not rated")
  expect(await jev($, 'report 0')).toContain('Usage')
  expect(deleted).toEqual(['turns:2020-01-01'])
  expect(writes.length).toBe(4)
  expect(writes.join('')).not.toContain('secret')
})

test('a write that lost a race against another session is made again', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)
  const { writes } = recordingStore(on, {}, 1)
  on('turn.complete', async (_$, e) => ({ text: e.answer }))

  await runTurn($, 'w1', 'rename foo', 1)
  expect(await jev($, 'report')).toContain('1 turns')
  expect(writes.length).toBe(1)
})

test('a store that fails leaves the turn alone', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)
  on('store.keys', async () => {
    throw new Error('locked')
  })
  on('turn.complete', async (_$, e) => ({ text: e.answer }))

  await $.prompt.submit({ text: 'rename foo', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'f1', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 1 }))
  const done = await $.turn.complete({ turnId: 'f1', answer: 'ok', durationMs: 5, isAborted: false, reason: 'answer' })
  expect(done.text).toBe('ok')
})

test("a turn on the session's own model is not logged as the router's saving", async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)
  const { writes } = recordingStore(on)
  on('turn.complete', async (_$, e) => ({ text: e.answer }))

  await drain($.turn.step({ turnId: 'o1', index: 0, model: 'claude-haiku-5-5', effort: 'high', messageCount: 1 }))
  await $.turn.complete({ turnId: 'o1', answer: 'ok', durationMs: 5, isAborted: false, reason: 'answer' })
  expect(writes).toEqual([])
})
