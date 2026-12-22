import type { JevDecision, JevEffort, JevTier, JevTurnLog } from '../types'

export const JEV_URL = 'https://api.typesafe.ai/v1/systemone'

export const TIERS: readonly JevTier[] = ['haiku', 'sonnet', 'opus', 'fable']
export const EFFORTS: readonly JevEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

// The questions Jev answers for every prompt. Edit the wording here to tune routing.
const TIER_CRITERIA: Record<JevTier, string> = {
  haiku:
    'Trivial: greetings, a short factual question, a one-line edit, renaming, formatting, ' +
    'running a known command, or summarizing a small file.',
  sonnet:
    'Standard development work: implement or change a feature across a few files, write tests, ' +
    'explain code, fix an ordinary bug, write docs or scripts.',
  opus:
    'Hard work: multi-file refactors, architecture or design decisions, subtle or hard-to-reproduce ' +
    'bugs, security or performance analysis, ambiguous requirements, long autonomous tasks.',
  fable:
    'Frontier-level: research-grade problems, very long-horizon autonomous projects, or work where ' +
    'a mistake is extremely costly and maximum capability is required.',
}

const TIER_INSTRUCTIONS =
  'An AI coding agent must handle the request in `prompt`. Which is the cheapest assistant tier ' +
  'that will very likely complete it correctly? Use `previous_prompt` and `last_reply` only as context.'

const EFFORT_INSTRUCTIONS =
  'How much careful step-by-step reasoning does the request in `prompt` need before acting?'

const EFFORT_LEVELS = [
  'Trivial: the answer is obvious or the action is mechanical; no reasoning needed.',
  'Routine: a few straightforward steps; light reasoning.',
  'Involved: several interacting steps, ordinary debugging, or design trade-offs.',
  'Hard: subtle bugs, complex algorithms, or cross-cutting changes that need careful verification.',
  'Extreme: research-level analysis or a long chain of reasoning where any mistake is costly.',
]

const CONTINUATION_INSTRUCTIONS =
  'Is `prompt` only a short acknowledgement or an instruction to continue the previous task ' +
  "(for example 'ok', 'lanjut', 'yes do it', 'continue', 'go on') without adding new requirements?"

const MAX_PROMPT_CHARS = 8000
const MAX_CONTEXT_CHARS = 600

export type RouteInput = { prompt: string; previousPrompt?: string; lastReply?: string }

export type JevRequest = {
  model: string
  state: Record<string, string>
  questions: Record<string, unknown>
}

export type JevAnswers = {
  tier?: { choice: string; probabilities: Record<string, number>; confidence: number }
  effort?: { score: number; confidence: number }
  continuation?: { noul: number }
}

export type RouteConfig = {
  tiers: readonly JevTier[]
  riskTolerance: number
  minEffort: JevEffort
  maxEffort: JevEffort
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

// Words that, alone, only acknowledge or continue: such a prompt keeps the previous decision
// without asking Jev (Indonesian and English, as typed in this team's sessions).
const ACK_WORDS = new Set([
  'ok', 'oke', 'okee', 'okey', 'okeh', 'okay', 'k', 'sip', 'sipp', 'siap', 'gas', 'gass', 'gaskan', 'ya', 'yaa', 'iya',
  'iyaa', 'yes', 'y', 'yup', 'yep', 'lanjut', 'lanjutkan', 'teruskan', 'terus', 'continue', 'go', 'on', 'ahead',
  'push', 'lagi', 'aja', 'saja', 'deh', 'dong', 'mantap', 'mantab', 'good', 'nice', 'thanks', 'thx', 'makasih',
  'trims', 'boleh', 'setuju', 'betul', 'benar', 'bener', 'silakan', 'silahkan', 'do', 'it', 'please', 'pls',
])

/** True for a short prompt made only of acknowledgement words, like "okey push" or "lanjut aja". */
export function isAcknowledgement(text: string): boolean {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean)
  return words.length > 0 && words.length <= 4 && words.every(word => ACK_WORDS.has(word))
}

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/<pasted_content[^>]*>[\s\S]*?<\/pasted_content>/g, '[pasted content]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private key]'],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '[secret]'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|xox[abpr]-[\w-]{10,}|AKIA[0-9A-Z]{16})\b/g, '[secret]'],
  [/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}/g, '[secret]'],
  [/(bearer\s+)[\w.~+\/=-]{12,}/gi, '$1[secret]'],
  [/((?:api[_-]?key|apikey|token|secret|password|passwd|pwd)["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, '$1[secret]'],
  // A long run of letters mixed with digits (keys in URLs, hex tokens).
  [/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g, '[secret]'],
]

/** Strips pasted blocks and anything that looks like a credential before text leaves the machine. */
export function redact(text: string): string {
  return SECRET_PATTERNS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text)
}

export function buildRequest(input: RouteInput, jevModel: string, tiers: readonly JevTier[]): JevRequest {
  const state: Record<string, string> = { prompt: clip(redact(input.prompt), MAX_PROMPT_CHARS) }
  if (input.previousPrompt) state.previous_prompt = clip(redact(input.previousPrompt), MAX_CONTEXT_CHARS)
  if (input.lastReply) state.last_reply = clip(redact(input.lastReply), MAX_CONTEXT_CHARS)

  const criteria: Record<string, string> = {}
  for (const tier of tiers) criteria[tier] = TIER_CRITERIA[tier]

  return {
    model: jevModel,
    state,
    questions: {
      tier: { type: 'choice', instructions: TIER_INSTRUCTIONS, criteria },
      effort: { type: 'score', instructions: EFFORT_INSTRUCTIONS, criteria: EFFORT_LEVELS },
      continuation: { type: 'noul', instructions: CONTINUATION_INSTRUCTIONS },
    },
  }
}

/**
 * Picks the cheapest tier whose chance of being too weak (the probability mass on
 * stronger tiers) stays within the risk tolerance, so an uncertain answer leans up.
 */
export function pickTier(probabilities: Record<string, number>, tiers: readonly JevTier[], risk: number): JevTier {
  for (let i = 0; i < tiers.length; i++) {
    const strongerMass = tiers.slice(i + 1).reduce((sum, tier) => sum + (probabilities[tier] ?? 0), 0)
    if (strongerMass <= risk) return tiers[i] ?? 'sonnet'
  }
  return tiers.at(-1) ?? 'sonnet'
}

export function pickEffort(score: number, min: JevEffort, max: JevEffort): JevEffort {
  const lo = EFFORTS.indexOf(min)
  const hi = Math.max(lo, EFFORTS.indexOf(max))
  const index = Math.min(hi, Math.max(lo, Math.round(score)))
  return EFFORTS[index] ?? max
}

export function decide(answers: JevAnswers, cfg: RouteConfig, previous: JevDecision | null): JevDecision {
  if (previous && (answers.continuation?.noul ?? 0) >= 0.7) return { ...previous, source: 'carry' }

  const tier = answers.tier
    ? pickTier(answers.tier.probabilities, cfg.tiers, cfg.riskTolerance)
    : (cfg.tiers[1] ?? 'sonnet')
  const effort = pickEffort(answers.effort?.score ?? 1, cfg.minEffort, cfg.maxEffort)

  return { tier, effort, confidence: answers.tier?.confidence ?? 0, source: 'jev' }
}

/** A model id's rank among the tiers, -1 when it names none of them. */
export function tierRank(model: string): number {
  return TIERS.findIndex(tier => model.toLowerCase().includes(tier))
}

// USD per million tokens (platform.claude.com pricing, December 2026). Only the ratios matter:
// on a subscription they stand for usage-limit share.
type TierPrice = { input: number; cacheRead: number; output: number }
const PRICES: Record<JevTier, TierPrice> = {
  haiku: { input: 0.1, cacheRead: 0.01, output: 0.5 },
  sonnet: { input: 2, cacheRead: 0.1, output: 10 },
  opus: { input: 4, cacheRead: 0.2, output: 20 },
  fable: { input: 8, cacheRead: 0.2, output: 40 },
}
// Haiku 5.5 bills a request whose prompt is over 100k tokens at five times the rate.
const HAIKU_LONG_PROMPT = 100_000

function priceOf(model: string, contextTokens: number): TierPrice | null {
  const tier = TIERS[tierRank(model)]
  if (!tier) return null
  const price = PRICES[tier]
  if (tier === 'haiku' && contextTokens > HAIKU_LONG_PROMPT) {
    return { input: price.input * 5, cacheRead: price.cacheRead * 5, output: price.output * 5 }
  }
  return price
}

export type SwitchInput = {
  /** The model the conversation's cache was written by. */
  from: string
  to: string
  /** The size of the last request's prompt plus its answer: what the next request will carry. */
  contextTokens: number
  /** Time since the last request. */
  idleMs: number
  /** Typical output tokens per request in this session. */
  outputPerRequest: number
  /** How many requests the cheaper model must serve to be worth the cache rewrite. */
  horizon: number
  cacheTtlMs: number
}

/**
 * Whether moving the conversation to a cheaper model pays for itself within `horizon`
 * requests. The new model has to write the whole prefix to its own cache (1.25x input on a
 * 5-minute cache, 2x on a 1-hour one), where staying reads it (or rewrites it, once the cache
 * has expired). Moving up or sideways is never blocked: that is a quality call, not a cost one.
 */
export function switchPaysOff(input: SwitchInput): boolean {
  if (tierRank(input.to) >= tierRank(input.from)) return true
  const from = priceOf(input.from, input.contextTokens)
  const to = priceOf(input.to, input.contextTokens)
  if (!from || !to) return true

  const writeFactor = input.cacheTtlMs > 5 * 60_000 ? 2 : 1.25
  const context = input.contextTokens / 1_000_000
  const isCold = input.idleMs > input.cacheTtlMs
  const stayFirst = (isCold ? from.input * writeFactor : from.cacheRead) * context
  const extra = to.input * writeFactor * context - stayFirst
  const savedPerRequest =
    (from.cacheRead - to.cacheRead) * context + ((from.output - to.output) * input.outputPerRequest) / 1_000_000
  return extra <= savedPerRequest * input.horizon
}

export function describe(decision: JevDecision): string {
  const why = decision.source === 'jev' ? `${Math.round(decision.confidence * 100)}%` : decision.source
  return `jev → ${decision.tier} · ${decision.effort} (${why})${decision.note ? ` ${decision.note}` : ''}`
}

export type RequestCostInput = {
  model: string
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  /** Tokens the previous request left in the cache of another model; 0 when the model did not change. */
  switchedContext: number
  cacheTtlMs: number
}

/**
 * What one request cost, and what it would have cost had the conversation always run on Opus:
 * there, the context a model switch had to write again is a cache read. Null for a model
 * without a known price.
 */
export function requestCost(input: RequestCostInput): { cost: number; opusCost: number } | null {
  const context = input.input + input.cacheRead + input.cacheWrite
  const price = priceOf(input.model, context)
  if (!price) return null
  const writeFactor = input.cacheTtlMs > 5 * 60_000 ? 2 : 1.25
  const total = (p: TierPrice, cacheRead: number, cacheWrite: number) =>
    (p.input * input.input +
      p.cacheRead * cacheRead +
      p.input * writeFactor * cacheWrite +
      p.output * input.output) /
    1_000_000
  const rewritten = Math.min(input.cacheWrite, Math.max(0, input.switchedContext - input.cacheRead))
  return {
    cost: total(price, input.cacheRead, input.cacheWrite),
    opusCost: total(PRICES.opus, input.cacheRead + rewritten, input.cacheWrite - rewritten),
  }
}

/** Days the turn log is kept. */
export const LOG_DAYS = 90
const DAY_MS = 86_400_000
const LOG_PREFIX = 'turns:'

export const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10)
export const logKey = (day: string) => `${LOG_PREFIX}${day}`

/** The store keys of the last `days` days, today included, oldest first. */
export function logKeys(now: number, days: number): string[] {
  return Array.from({ length: days }, (_, i) => logKey(dayOf(now - (days - 1 - i) * DAY_MS)))
}

/** The turn-log keys older than LOG_DAYS. */
export function expiredKeys(keys: readonly string[], now: number): string[] {
  const oldest = logKeys(now, LOG_DAYS)[0] ?? ''
  return keys.filter(key => key.startsWith(LOG_PREFIX) && key < oldest)
}

const usd = (n: number) => `$${n < 1 ? n.toFixed(3) : n.toFixed(2)}`

function ratingText(turns: readonly JevTurnLog[]): string {
  const good = turns.filter(t => t.rating === 'good').length
  const bad = turns.filter(t => t.rating === 'bad').length
  if (good + bad === 0) return 'not rated'
  return `good ${good}, bad ${bad} (${Math.round((bad / (good + bad)) * 100)}% bad)`
}

// Fewer ratings than this say too little to advise on.
const MIN_RATED = 5

function advice(turns: readonly JevTurnLog[], riskTolerance: number): string {
  // Only what the router chose: a pinned turn says nothing about its settings.
  const routed = turns.filter(t => t.rating && (t.source === 'jev' || t.source === 'carry'))
  if (routed.length < MIN_RATED) {
    return `advice: rate more answers with /jev good or /jev bad (${routed.length} of ${MIN_RATED} needed)`
  }
  const cheap = routed.filter(t => tierRank(t.model) < tierRank('opus'))
  const bad = cheap.filter(t => t.rating === 'bad').length
  if (cheap.length >= MIN_RATED && bad / cheap.length >= 0.3) {
    return `advice: the cheaper models disappoint often; lower riskTolerance (now ${riskTolerance})`
  }
  return 'advice: ratings show no reason to change the settings'
}

/** The text of `/jev report`. */
export function report(turns: readonly JevTurnLog[], days: number, riskTolerance: number): string {
  const period = `last ${days} day${days === 1 ? '' : 's'}`
  if (turns.length === 0) return `jev report, ${period}: no turns logged yet`

  const sum = (list: readonly JevTurnLog[], pick: (t: JevTurnLog) => number) => list.reduce((n, t) => n + pick(t), 0)
  const cost = sum(turns, t => t.cost)
  const opusCost = sum(turns, t => t.opusCost)
  const saved = opusCost - cost
  const share = opusCost > 0 ? ` (${Math.round((Math.abs(saved) / opusCost) * 100)}%)` : ''
  const count = (source: JevTurnLog['source']) => turns.filter(t => t.source === source).length
  const unfinished = turns.filter(t => t.reason !== 'answer').length

  const lines = [
    `jev report, ${period}: ${turns.length} turns${unfinished ? `, ${unfinished} interrupted or failed` : ''}`,
    `cost: ~${usd(cost)}, always Opus ~${usd(opusCost)}, ${saved >= 0 ? 'saved' : 'extra'} ~${usd(Math.abs(saved))}${share}`,
    'by model:',
  ]
  for (const model of [...new Set(turns.map(t => t.model))].sort((a, b) => tierRank(a) - tierRank(b))) {
    const own = turns.filter(t => t.model === model)
    lines.push(`  ${model}: ${own.length} turns, ~${usd(sum(own, t => t.cost))}, ${ratingText(own)}`)
  }
  const kept = turns.filter(t => t.isKept).length
  lines.push(
    `decided by: jev ${count('jev')}, carry ${count('carry')}, pin ${count('pin')}, kept as is ${count('keep')}` +
      `${kept ? `; held by the cache guard ${kept}` : ''}`,
    `ratings: router's choice ${ratingText(turns.filter(t => t.source === 'jev' || t.source === 'carry'))}` +
      `; pinned ${ratingText(turns.filter(t => t.source === 'pin'))}`,
    advice(turns, riskTolerance),
    'Estimate at API prices with equal token counts; main conversation only, no subagents.',
  )
  return lines.join('\n')
}
