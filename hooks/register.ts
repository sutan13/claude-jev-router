import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { JevDecision, JevEffort, JevMode, JevPin, JevRun, JevTier } from '../types'
import {
  EFFORTS,
  JEV_URL,
  TIERS,
  buildRequest,
  decide,
  describe,
  isAcknowledgement,
  switchPaysOff,
  tierRank,
  type JevAnswers,
  type RouteConfig,
} from './router'

const modeAtom = atom({ plugin: 'jev-router', key: 'mode' } as const, null)
const pinAtom = atom({ plugin: 'jev-router', key: 'pin' } as const, null)
const lastAtom = atom({ plugin: 'jev-router', key: 'last' } as const, null)
const runAtom = atom({ plugin: 'jev-router', key: 'run' } as const, null)
const countsAtom = atom({ plugin: 'jev-router', key: 'tierCounts' } as const, { haiku: 0, sonnet: 0, opus: 0, fable: 0 })
const statsAtom = atom({ plugin: 'jev-router', key: 'stats' } as const, {})

// Prompts a person typed (at the terminal, through Remote Control, or as the SDK host). Anything
// else (a task notification, a peer agent's message, a scheduled run) keeps the model in use.
const USER_ORIGINS = new Set(['composer', 'bridge', 'sdk'])
// Herdr agents and task notifications can also arrive through the composer: tell them by their text.
const MACHINE_TEXT = /^\s*<(?:hc\s+from=|task-notification>)/

const str = (value: unknown, fallback: string) => (typeof value === 'string' && value !== '' ? value : fallback)
const num = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
const asEffort = (value: unknown, fallback: JevEffort): JevEffort =>
  EFFORTS.includes(value as JevEffort) ? (value as JevEffort) : fallback

type Settings = {
  apiKey: string
  defaultMode: JevMode
  jevModel: string
  timeoutMs: number
  cfg: RouteConfig
}

// Module state; a reload starts it over, the $.state values stay.
let previousPrompt = ''
let hasWarned = false
// A short note the status line shows until the next prompt (an error, the cache guard).
let notice: string | undefined
// Set when a slash command or skill starts a turn: it runs on at least the session's own tier.
let commandTurn = false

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

  // $.http.fetch has no timeout of its own: a slow TypeSafe must not hold up the prompt.
  const stop = new AbortController()
  const timeout = $.clock.sleep(s.timeoutMs, { signal: stop.signal }).then(
    () => 'timeout' as const,
    () => 'timeout' as const,
  )
  const res = await Promise.race([
    $.http.fetch(JEV_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    timeout,
  ])
  stop.abort()
  if (res === 'timeout') {
    $.ui.log(`jev-router: TypeSafe took over ${s.timeoutMs} ms, keeping the current model`, { to: 'debug' })
    notice = 'jev timeout'
    return null
  }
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
    fable: str(options.fableModel, 'claude-fable-5-2'),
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
    // Below the engine's 10 s hook budget, so the timeout fires before the hook is cut off.
    timeoutMs: Math.min(8000, Math.max(500, num(options.jevTimeoutMs, 3000))),
    cfg,
  }
  // Used only when the context size is not known yet (the first request after a reload).
  const cacheGuard = num(options.cacheGuardMessages, 40)
  const horizon = Math.max(1, num(options.switchHorizon, 10))
  const cacheTtlMs = Math.max(1, num(options.cacheTtlMinutes, 60)) * 60_000

  // The decision made at prompt time, consumed by the next turn's first model request.
  let pending: JevDecision | null = null
  // What each turn runs on, fixed at its first request so every step of a turn shares one cache.
  const turns = new Map<string, { model: string; effort?: JevEffort }>()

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
    if (e.command) {
      commandTurn = true
      return next(e)
    }
    if (e.isMeta) return next(e)
    // Not typed by a person: the turn stays on the model in use (see turn.step).
    if (!USER_ORIGINS.has(e.origin?.kind ?? 'composer') || MACHINE_TEXT.test(e.text)) return next(e)
    const mode = await currentMode($, settings)
    if (mode === 'off') return next(e)
    commandTurn = false

    notice = undefined
    const pin = await read($, pinAtom)
    const last = await read($, lastAtom)
    let decision: JevDecision | null = null
    if (pin) {
      decision = { tier: pin.tier, effort: pin.effort ?? cfg.maxEffort, confidence: 1, source: 'pin' }
    } else if (last && isAcknowledgement(e.text)) {
      // "okey push", "lanjut": no new requirement, and no round trip to Jev.
      decision = { tier: last.tier, effort: last.effort, confidence: last.confidence, source: 'carry' }
    } else {
      const answers = await askJev($, settings, e.text)
      if (answers) decision = decide(answers, cfg, last)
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

    const run = await read($, runAtom)
    let chosen = turns.get(e.turnId)
    if (!chosen && (await currentMode($, settings)) === 'auto') {
      // The same conversation, no compaction or /clear since: its cache is the one `run` wrote.
      const sameConversation = run !== null && e.messageCount >= run.messageCount
      if (pending) {
        const decision = pending
        pending = null
        let model = models[decision.tier]
        const from = run && sameConversation ? run.model : e.model
        if (tierRank(model) < tierRank(from)) {
          const paysOff =
            run && sameConversation && run.contextTokens > 0
              ? switchPaysOff({
                  from,
                  to: model,
                  contextTokens: run.contextTokens,
                  idleMs: (await $.clock.now()) - run.at,
                  outputPerRequest: run.output,
                  horizon,
                  cacheTtlMs,
                })
              : e.messageCount <= cacheGuard
          if (!paysOff) {
            // Rewriting the cache for a cheaper model would cost more than it saves.
            model = from
            notice = `kept ${shortModel(from)}: cache`
            const keptTier = TIERS.find(tier => tier === shortModel(from))
            if (keptTier) await update($, lastAtom, () => ({ ...decision, tier: keptTier, note: '(cache)' }))
            await refreshStatus($, settings)
          }
        }
        chosen = { model, effort: decision.effort }
      } else if (run && sameConversation && run.sessionModel === e.model) {
        // No fresh decision (a notification, a peer's message, Jev unreachable): stay on the
        // model in use so the cache holds. A /model change since the last request wins. A slash
        // command or skill (a review, say) never drops below the session's own model.
        if (!commandTurn || tierRank(run.model) >= tierRank(e.model)) chosen = { model: run.model, effort: run.effort }
      }
      commandTurn = false
      if (chosen) {
        turns.set(e.turnId, chosen)
        if (turns.size > 50) turns.delete(turns.keys().next().value as string)
      }
    }

    const request = chosen ? { ...e, model: chosen.model, ...(chosen.effort ? { effort: chosen.effort } : {}) } : e
    const result = yield* next(request)

    const usage = result.usage
    const now = await $.clock.now()
    await update($, runAtom, previous => {
      const output = usage ? usage.output_tokens : (previous?.output ?? 0)
      const effort = typeof request.effort === 'string' ? asEffort(request.effort, 'high') : previous?.effort
      const updated: JevRun = {
        model: request.model,
        sessionModel: e.model,
        contextTokens: usage
          ? usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens + usage.output_tokens
          : (previous?.contextTokens ?? 0),
        output: previous && previous.output > 0 ? Math.round(previous.output * 0.8 + output * 0.2) : output,
        messageCount: e.messageCount,
        at: now,
      }
      if (effort) updated.effort = effort
      return updated
    })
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
    const run = await read($, runAtom)
    const counts = await read($, countsAtom)
    const stats = await read($, statsAtom)
    const lines = [
      `mode: ${mode}${pin ? `  ·  pinned: ${pin.tier}${pin.effort ? ` · ${pin.effort}` : ''}` : ''}`,
      `tiers allowed: ${cfg.tiers.join(', ')}  ·  effort ${cfg.minEffort}–${cfg.maxEffort}  ·  risk ${cfg.riskTolerance}`,
      `cache guard: a cheaper model must pay back its cache rewrite within ${horizon} requests (cache TTL ${cacheTtlMs / 60_000} min)`,
      `last decision: ${last ? describe(last) : 'none yet'}`,
      `running on: ${run ? `${run.model}${run.effort ? ` · ${run.effort}` : ''}, context ${formatTokens(run.contextTokens)} tok` : 'no request yet'}`,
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
