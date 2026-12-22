// @ts-check
// The router's state across one jev-codex session: mode, pin, last decision, cache guard and stats.
import { askJev } from './jev.mjs'
import {
  EFFORTS,
  TIERS,
  buildRequest,
  decide,
  downgradeAllowed,
  estimateContext,
  isAcknowledgement,
} from './router.mjs'

/** @typedef {import('./router.mjs').Tier} Tier */
/** @typedef {import('./router.mjs').Effort} Effort */
/** @typedef {import('./router.mjs').Decision} Decision */
/** @typedef {'auto' | 'suggest' | 'off'} Mode */

/**
 * @typedef {object} Config
 * @property {string} apiKey
 * @property {Mode} mode
 * @property {number} riskTolerance
 * @property {Effort} minEffort
 * @property {Effort} maxEffort
 * @property {string} jevModel
 * @property {number} jevTimeoutMs
 * @property {Record<Tier, string>} models
 * @property {number} cacheGuardTokens
 * @property {number} cacheTtlMinutes
 */

/** @type {Omit<Config, 'apiKey'>} */
export const DEFAULTS = {
  mode: 'auto',
  riskTolerance: 0.25,
  minEffort: 'low',
  maxEffort: 'high',
  jevModel: 'jev-latest',
  jevTimeoutMs: 3000,
  models: { luna: 'gpt-6-luna', sol: 'gpt-6.2-sol', astra: 'gpt-6.3-astra' },
  cacheGuardTokens: 40_000,
  cacheTtlMinutes: 10,
}

/**
 * @typedef {object} Route
 * @property {string} [model] Undefined: let Codex use its own configured model.
 * @property {Effort} [effort]
 * @property {Decision | null} decision
 * @property {string} [notice] Why the router kept the model in use, or what it only suggests.
 */

export class Session {
  /** @param {Config} cfg @param {{ fetchImpl?: typeof fetch }} [deps] */
  constructor(cfg, deps = {}) {
    this.cfg = cfg
    this.fetchImpl = deps.fetchImpl
    /** @type {Mode} */
    this.mode = cfg.mode
    /** @type {{ tier: Tier, effort?: Effort } | null} */
    this.pin = null
    /** @type {Decision | null} */
    this.last = null
    /** @type {{ model: string, effort?: Effort } | null} What the last turn ran on. */
    this.current = null
    this.previousPrompt = ''
    this.lastReply = ''
    this.contextTokens = 0
    this.lastAt = 0
    /** @type {Record<Tier, number>} */
    this.tierCounts = { luna: 0, sol: 0, astra: 0 }
    /** @type {Record<string, { turns: number, input: number, cached: number, output: number }>} */
    this.stats = {}
  }

  /** Forget the conversation (a new Codex session), keep the stats. */
  reset() {
    this.last = null
    this.current = null
    this.previousPrompt = ''
    this.lastReply = ''
    this.contextTokens = 0
    this.lastAt = 0
  }

  /** The tier a model id belongs to, by the configured ids. @param {string} model @returns {number} */
  rankOf(model) {
    return TIERS.findIndex(tier => this.cfg.models[tier] === model)
  }

  /** @returns {Route} */
  keep(/** @type {string} */ notice) {
    return { model: this.current?.model, effort: this.current?.effort, decision: null, notice }
  }

  /**
   * Decides the model and effort for the next prompt.
   * @param {string} prompt
   * @param {number} now ms since the epoch
   * @returns {Promise<Route>}
   */
  async route(prompt, now) {
    if (this.mode === 'off') return this.keep('off')

    if (this.pin) {
      const effort = this.pin.effort ?? this.last?.effort ?? 'medium'
      return this.use({ tier: this.pin.tier, effort, confidence: 1, source: 'pin' })
    }

    // "ok", "lanjut aja": no new requirement, so no round trip to Jev.
    if (this.last && isAcknowledgement(prompt)) return this.finish({ ...this.last, source: 'carry' })

    if (!this.cfg.apiKey) return this.keep('no API key')

    const body = buildRequest(
      { prompt, previousPrompt: this.previousPrompt, lastReply: this.lastReply },
      this.cfg.jevModel,
      TIERS,
    )
    const reply = await askJev({ key: this.cfg.apiKey, body, timeoutMs: this.cfg.jevTimeoutMs, fetchImpl: this.fetchImpl })
    if ('error' in reply) return this.keep(reply.error.startsWith('timeout') ? 'jev timeout' : `jev error: ${reply.error}`)

    let decision = decide(reply.answers, { ...this.cfg, tiers: TIERS }, this.last)

    // Cache guard: a cheaper model would have to pay the whole conversation again.
    if (this.current) {
      const fromRank = this.rankOf(this.current.model)
      const allowed = downgradeAllowed({
        fromRank,
        toRank: TIERS.indexOf(decision.tier),
        contextTokens: this.contextTokens,
        idleMs: now - this.lastAt,
        guardTokens: this.cfg.cacheGuardTokens,
        cacheTtlMs: this.cfg.cacheTtlMinutes * 60_000,
      })
      const fromTier = TIERS[fromRank]
      if (!allowed && fromTier) decision = { ...decision, tier: fromTier, note: `kept ${fromTier}: cache` }
    }

    return this.finish(decision)
  }

  /** In suggest mode only shows the decision; otherwise applies it. @param {Decision} decision @returns {Route} */
  finish(decision) {
    if (this.mode !== 'suggest') return this.use(decision)
    this.last = decision
    return { ...this.keep(`suggest: ${decision.tier} · ${decision.effort}`), decision }
  }

  /** @param {Decision} decision @returns {Route} */
  use(decision) {
    this.last = decision
    return { model: this.cfg.models[decision.tier], effort: decision.effort, decision }
  }

  /**
   * Records what a finished turn ran on and used.
   * @param {{ prompt: string, route: Route, lastMessage: string, toolCalls: number,
   *   usage: { input: number, cached: number, output: number } | null }} turn
   * @param {number} now
   */
  record(turn, now) {
    this.previousPrompt = turn.prompt
    if (turn.lastMessage) this.lastReply = turn.lastMessage
    this.lastAt = now
    if (turn.route.model) this.current = { model: turn.route.model, effort: turn.route.effort }
    const tier = TIERS[this.rankOf(turn.route.model ?? '')]
    if (tier) this.tierCounts[tier]++
    if (turn.usage) {
      this.contextTokens = estimateContext(turn.usage.input, turn.toolCalls)
      const key = turn.route.model ?? 'codex default'
      const s = (this.stats[key] ??= { turns: 0, input: 0, cached: 0, output: 0 })
      s.turns++
      s.input += turn.usage.input
      s.cached += turn.usage.cached
      s.output += turn.usage.output
    }
  }

  /**
   * Applies a `/jev ...` command. Returns the text to show.
   * @param {string[]} args the words after /jev
   */
  command(args) {
    const [verb, a, b] = args
    if (!verb) return this.status()
    if (verb === 'auto' || verb === 'suggest' || verb === 'off') {
      this.mode = verb
      return `jev: mode ${verb}`
    }
    if (verb === 'unpin') {
      this.pin = null
      return 'jev: unpinned'
    }
    if (verb === 'pin') {
      const tier = /** @type {Tier} */ (a)
      const effort = /** @type {Effort | undefined} */ (b)
      if (!TIERS.includes(tier)) return `jev: pin needs a tier: ${TIERS.join(', ')}`
      if (effort && !EFFORTS.includes(effort)) return `jev: effort must be one of ${EFFORTS.join(', ')}`
      this.pin = effort ? { tier, effort } : { tier }
      return `jev: pinned ${tier}${effort ? ` · ${effort}` : ''} (Jev is not asked)`
    }
    return 'jev: use /jev, /jev auto|suggest|off, /jev pin <luna|sol|astra> [effort], /jev unpin'
  }

  status() {
    const k = (/** @type {number} */ n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))
    const lines = [
      `mode     ${this.mode}${this.cfg.apiKey ? '' : ' (no API key: set TYPESAFE_API_KEY)'}`,
      `pin      ${this.pin ? `${this.pin.tier}${this.pin.effort ? ` · ${this.pin.effort}` : ''}` : '-'}`,
      `last     ${this.last ? `${this.last.tier} · ${this.last.effort} (${this.last.source})` : '-'}`,
      `running  ${this.current ? `${this.current.model}${this.current.effort ? ` · ${this.current.effort}` : ''}` : 'codex default'}`,
      `turns    luna ${this.tierCounts.luna} · sol ${this.tierCounts.sol} · astra ${this.tierCounts.astra}`,
    ]
    for (const [model, s] of Object.entries(this.stats)) {
      lines.push(`  ${model}: ${s.turns} turns, in ${k(s.input)} (cached ${k(s.cached)}), out ${k(s.output)}`)
    }
    return lines.join('\n')
  }
}
