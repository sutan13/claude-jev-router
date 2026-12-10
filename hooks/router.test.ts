import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { decide, isAcknowledgement, pickEffort, pickTier, redact, switchPaysOff } from './router'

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
    seen.bodies.push(e.init?.body ?? '')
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
  await drain($.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 1 }))
  await drain($.turn.step({ turnId: 't1', index: 1, model: 'claude-opus-5-5', effort: 'high', messageCount: 3 }))

  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5'])
  expect(seen.efforts).toEqual(['low', 'low'])
  expect(JSON.parse(seen.bodies[0] ?? '{}').state.prompt).toBe('rename foo to bar in utils.ts')
})

test('the cache guard keeps the expensive model in a long conversation', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.prompt.submit({ text: 'what does this function return?', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 't2', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 120 }))

  expect(seen.models).toEqual(['claude-opus-5-5'])
})

test('off mode leaves the model alone and never calls Jev', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.command.run({ command: 'jev', args: 'off', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  await $.prompt.submit({ text: 'refactor the whole auth module', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 't3', index: 0, model: 'claude-sonnet-5-5', effort: 'medium', messageCount: 1 }))

  expect(seen.bodies).toEqual([])
  expect(seen.models).toEqual(['claude-sonnet-5-5'])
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
  expect(switchPaysOff({ ...base, from: 'claude-opus-5-5', to: 'claude-haiku-5-5' })).toBe(true)
  expect(switchPaysOff({ ...base, from: 'claude-opus-5-5', to: 'claude-sonnet-5-5' })).toBe(false)
  // A cold cache has to be rewritten anyway.
  expect(switchPaysOff({ ...base, idleMs: 2 * 3_600_000, from: 'claude-opus-5-5', to: 'claude-sonnet-5-5' })).toBe(true)
  // A small conversation is cheap to move.
  expect(switchPaysOff({ ...base, contextTokens: 20_000, from: 'claude-opus-5-5', to: 'claude-sonnet-5-5' })).toBe(true)
  // Moving up is never blocked.
  expect(switchPaysOff({ ...base, from: 'claude-haiku-5-5', to: 'claude-opus-5-5' })).toBe(true)
})

test('a task notification keeps the model in use and never calls Jev', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.command.run({ command: 'jev', args: 'pin sonnet medium', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  await $.prompt.submit({ text: 'fix the login bug', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'n1', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 5 }))
  await $.prompt.submit({ text: '<task-notification>done</task-notification>', wait: false, origin: { kind: 'task-notification' } })
  await drain($.turn.step({ turnId: 'n2', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 9 }))

  expect(seen.bodies).toEqual([])
  expect(seen.models).toEqual(['claude-sonnet-5-5', 'claude-sonnet-5-5'])
})

test('an acknowledgement carries the last decision without calling Jev', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.prompt.submit({ text: 'rename foo to bar in utils.ts', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'a1', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 1 }))
  await $.prompt.submit({ text: 'okey push', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'a2', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 5 }))

  expect(seen.bodies.length).toBe(1)
  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5'])
})

test('the guard keeps opus over a large warm cache but lets haiku in', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen, [], { output: 1_000, cacheRead: 220_000 })

  await $.command.run({ command: 'jev', args: 'pin opus high', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  await $.prompt.submit({ text: 'design the sync engine', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'g1', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 60 }))
  await $.command.run({ command: 'jev', args: 'pin sonnet', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  await $.prompt.submit({ text: 'explain this function', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'g2', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 64 }))
  await $.command.run({ command: 'jev', args: 'pin haiku', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  await $.prompt.submit({ text: 'what is 2 + 2', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'g3', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 68 }))

  expect(seen.models).toEqual(['claude-opus-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'])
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

  await drain($.turn.step({ turnId: 's1', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 3 }))
  const submitted = $.prompt.submit({ text: 'rename foo to bar', wait: false, origin: { kind: 'composer' } })
  await clock.advance(3_500)
  await submitted
  await drain($.turn.step({ turnId: 's2', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 7 }))

  expect(seen.models).toEqual(['claude-opus-5-5', 'claude-opus-5-5'])
})

test('a herdr message typed into the composer keeps the model in use', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.prompt.submit({ text: 'refactor the payment module', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'h1', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 3 }))
  await $.prompt.submit({ text: '<hc from="t1b">Tugas read-only: ls saja</hc>', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'h2', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 7 }))

  expect(seen.bodies.length).toBe(1)
  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-haiku-5-5'])
})

test('a slash command turn does not inherit a cheaper routed model', async ($, on) => {
  const seen = { models: [] as string[], efforts: [] as unknown[], bodies: [] as string[] }
  engineBottom(on, seen)

  await $.prompt.submit({ text: 'hallo', wait: false, origin: { kind: 'composer' } })
  await drain($.turn.step({ turnId: 'c1', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 3 }))
  await $.prompt.submit({
    text: '/code-review',
    command: { name: 'code-review', args: '' },
    wait: false,
    origin: { kind: 'composer' },
  })
  await drain($.turn.step({ turnId: 'c2', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 7 }))

  expect(seen.models).toEqual(['claude-haiku-5-5', 'claude-opus-5-5'])
})
