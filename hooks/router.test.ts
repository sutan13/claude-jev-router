import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { decide, pickEffort, pickTier } from './router'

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

function engineBottom(on: On, seen: { models: string[]; efforts: unknown[]; bodies: string[] }, statuses: (string | undefined)[] = []) {
  mock.env(on, { TYPESAFE_API_KEY: 'test-key' })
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
      usage: { model: e.model, input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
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
