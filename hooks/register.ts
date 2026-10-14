import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { JevDecision, JevEffort, JevMode, JevPin, JevTier } from '../types'
import {
  EFFORTS,
  JEV_URL,
  TIERS,
  buildRequest,
  decide,
  describe,
  tierRank,
  type JevAnswers,
  type RouteConfig,
} from './router'

const modeAtom = atom({ plugin: 'jev-router', key: 'mode' } as const, null)
const pinAtom = atom({ plugin: 'jev-router', key: 'pin' } as const, null)
const lastAtom = atom({ plugin: 'jev-router', key: 'last' } as const, null)
const countsAtom = atom({ plugin: 'jev-router', key: 'tierCounts' } as const, { haiku: 0, sonnet: 0, opus: 0, fable: 0 })
const statsAtom = atom({ plugin: 'jev-router', key: 'stats' } as const, {})

const str = (value: unknown, fallback: string) => (typeof value === 'string' && value !== '' ? value : fallback)
const num = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
const asEffort = (value: unknown, fallback: JevEffort): JevEffort =>
  EFFORTS.includes(value as JevEffort) ? (value as JevEffort) : fallback

type Settings = {
  apiKey: string
  defaultMode: JevMode
  jevModel: string
  cfg: RouteConfig
}

// Module state; a reload starts it over, the $.state values stay.
let previousPrompt = ''
let hasWarned = false
// A short note the status line shows until the next prompt (an error, the cache guard).
let notice: string | undefined

const shortModel = (model: string) => TIERS.find(tier => model.includes(tier)) ?? model

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return String(n)
}

async function currentMode($: EngineInterface, s: Settings): Promise<JevMode> {
  return (await read($, modeAtom)) ?? s.defaultMode
}

/** Draws the always-on status line entry: mode, the decision in force, tallies, tokens. */
async function refreshStatus($: EngineInterface, s: Settings): Promise<void> {
  const mode = await currentMode($, s)
  if (mode === 'off') {
    $.ui.status('jev ○ off')
    return
  }
  if (!(s.apiKey || (await $.env.get('TYPESAFE_API_KEY')))) {
    $.ui.status('jev ⚠ no API key')
    return
  }
  const pin = await read($, pinAtom)
  const last = await read($, lastAtom)
  const counts = await read($, countsAtom)
  const stats = await read($, statsAtom)

  const parts = [`jev ● ${mode}`]
  if (pin) parts.push(`pin ${pin.tier}·${pin.effort ?? s.cfg.maxEffort}`)
  else if (last) {
    const why = last.source === 'jev' ? `${Math.round(last.confidence * 100)}%` : last.source
    parts.push(`${last.tier}·${last.effort} ${why}`)
  } else parts.push('ready')
  if (notice) parts.push(notice)

  const tally = s.cfg.tiers.map(tier => `${tier[0]?.toUpperCase()}${counts[tier]}`).join(' ')
  const tokens = Object.values(stats).reduce((sum, m) => sum + m.input + m.cacheRead + m.cacheWrite + m.output, 0)
  parts.push(tally)
  if (tokens > 0) parts.push(`${formatTokens(tokens)} tok`)
  $.ui.status(parts.join(' │ '))
}

async function askJev($: EngineInterface, s: Settings, prompt: string): Promise<JevAnswers | null> {
  const key = s.apiKey || (await $.env.get('TYPESAFE_API_KEY'))
  if (!key) {
    if (!hasWarned) $.ui.toast('jev-router: no TypeSafe API key (set TYPESAFE_API_KEY or the plugin option)')
    hasWarned = true
    return null
  }
  const history = await $.session.messages().catch(() => [])
  const lastReply = history.filter(m => m.role === 'assistant' && m.text).at(-1)?.text
  const body = buildRequest({ prompt, previousPrompt, lastReply }, s.jevModel, s.cfg.tiers)
  const res = await $.http.fetch(JEV_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    $.ui.log(`jev-router: TypeSafe answered ${res.status}: ${res.text.slice(0, 200)}`, { to: 'debug' })
    notice = `error ${res.status}`
    return null
  }
  return (JSON.parse(res.text) as { answers: JevAnswers }).answers
}

export const register: Register = (on, options) => {
  const models: Record<JevTier, string> = {
    haiku: str(options.haikuModel, 'claude-haiku-5-5'),
    sonnet: str(options.sonnetModel, 'claude-sonnet-5-5'),
    opus: str(options.opusModel, 'claude-opus-5-5'),
    fable: str(options.fableModel, 'claude-fable-5-1'),
  }
  const cfg: RouteConfig = {
    tiers: options.enableFable === true ? TIERS : TIERS.filter(tier => tier !== 'fable'),
    riskTolerance: Math.min(1, Math.max(0, num(options.riskTolerance, 0.25))),
    minEffort: asEffort(options.minEffort, 'low'),
    maxEffort: asEffort(options.maxEffort, 'high'),
  }
  const settings: Settings = {
    apiKey: str(options.apiKey, ''),
    defaultMode: (['auto', 'suggest', 'off'] as const).find(m => m === options.mode) ?? 'auto',
    jevModel: str(options.jevModel, 'jev-latest'),
    cfg,
  }
  const cacheGuard = num(options.cacheGuardMessages, 40)

  // The decision made at prompt time, consumed by the next turn's first model request.
  let pending: JevDecision | null = null
  // What each turn runs on, fixed at its first request so every step of a turn shares one cache.
  const turns = new Map<string, { model: string; effort: JevEffort }>()
  let lastModel: string | null = null

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'jev',
      description: 'Jev model router: status, auto | suggest | off, pin <tier> [effort], unpin, stats',
      argumentHint: '[auto|suggest|off|pin <tier> [effort]|unpin|stats]',
    })
    await refreshStatus($, settings)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta) return next(e)
    const mode = await currentMode($, settings)
    if (mode === 'off') return next(e)

    notice = undefined
    const pin = await read($, pinAtom)
    let decision: JevDecision | null = null
    if (pin) {
      decision = { tier: pin.tier, effort: pin.effort ?? cfg.maxEffort, confidence: 1, source: 'pin' }
    } else {
      const answers = await askJev($, settings, e.text)
      if (answers) decision = decide(answers, cfg, await read($, lastAtom))
    }
    previousPrompt = e.text

    if (decision) {
      await update($, lastAtom, () => decision)
      await update($, countsAtom, counts => ({ ...counts, [decision.tier]: counts[decision.tier] + 1 }))
      if (mode === 'auto') pending = decision
    }
    await refreshStatus($, settings)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    // Subagents keep the model their spawner chose.
    if (e.agentId !== undefined) return yield* next(e)

    let chosen = turns.get(e.turnId)
    if (!chosen && pending && (await currentMode($, settings)) === 'auto') {
      const decision = pending
      pending = null
      let model = models[decision.tier]
      // Switching to a cheaper model mid-conversation throws away the cached prefix;
      // past the guard that costs more than it saves, so stay on the previous model.
      const from = lastModel ?? e.model
      if (e.messageCount > cacheGuard && tierRank(model) < tierRank(from)) {
        model = from
        notice = `kept ${shortModel(from)}: cache`
        await refreshStatus($, settings)
      }
      chosen = { model, effort: decision.effort }
      turns.set(e.turnId, chosen)
      if (turns.size > 50) turns.delete(turns.keys().next().value as string)
    }

    const request = chosen ? { ...e, model: chosen.model, effort: chosen.effort } : e
    const result = yield* next(request)
    lastModel = request.model

    const usage = result.usage
    if (usage) {
      await update($, statsAtom, stats => {
        const had = stats[usage.model] ?? { steps: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
        return {
          ...stats,
          [usage.model]: {
            steps: had.steps + 1,
            input: had.input + usage.input_tokens,
            cacheRead: had.cacheRead + usage.cache_read_input_tokens,
            cacheWrite: had.cacheWrite + usage.cache_creation_input_tokens,
            output: had.output + usage.output_tokens,
          },
        }
      })
    }
    return result
  })

  // Totals change with every request; redraw once the main loop's turn ends.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined) await refreshStatus($, settings)
    return done
  })

  on('command.run', { command: 'jev' }, async ($, e) => {
    const [verb = 'status', ...rest] = e.args.trim().toLowerCase().split(/\s+/).filter(Boolean)

    if (verb === 'auto' || verb === 'suggest' || verb === 'off') {
      await update($, modeAtom, () => verb)
      await refreshStatus($, settings)
      return { text: `jev-router mode: ${verb}` }
    }
    if (verb === 'pin') {
      const tier = TIERS.find(t => t === rest[0])
      if (!tier) return { text: `Usage: /jev pin <${TIERS.join('|')}> [${EFFORTS.join('|')}]` }
      const effort = EFFORTS.find(x => x === rest[1])
      const pin: JevPin = effort ? { tier, effort } : { tier }
      await update($, pinAtom, () => pin)
      await refreshStatus($, settings)
      return { text: `jev-router pinned to ${tier}${effort ? ` · ${effort}` : ''} (Jev is not called while pinned)` }
    }
    if (verb === 'unpin') {
      await update($, pinAtom, () => null)
      await refreshStatus($, settings)
      return { text: 'jev-router: pin removed, Jev decides again' }
    }

    const mode = await currentMode($, settings)
    const pin = await read($, pinAtom)
    const last = await read($, lastAtom)
    const counts = await read($, countsAtom)
    const stats = await read($, statsAtom)
    const lines = [
      `mode: ${mode}${pin ? `  ·  pinned: ${pin.tier}${pin.effort ? ` · ${pin.effort}` : ''}` : ''}`,
      `tiers allowed: ${cfg.tiers.join(', ')}  ·  effort ${cfg.minEffort}–${cfg.maxEffort}  ·  risk ${cfg.riskTolerance}`,
      `last decision: ${last ? describe(last) : 'none yet'}`,
      `decisions this session: ${TIERS.map(t => `${t} ${counts[t]}`).join(', ')}`,
    ]
    const models = Object.entries(stats)
    if (verb === 'stats' || models.length > 0) {
      lines.push('tokens by model (main loop):')
      for (const [model, s] of models) {
        lines.push(
          `  ${model}: ${s.steps} requests, in ${s.input}, cache read ${s.cacheRead}, cache write ${s.cacheWrite}, out ${s.output}`,
        )
      }
      if (models.length === 0) lines.push('  none yet')
    }
    return { text: lines.join('\n') }
  })
}
