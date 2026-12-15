// @ts-check
// Routing logic for Codex: the same approach as hooks/router.ts (the Claude Code plugin), with
// Codex model tiers. Pure functions only, so they are easy to test.

export const JEV_URL = 'https://api.typesafe.ai/v1/systemone'

/** @typedef {'luna' | 'sol' | 'astra'} Tier */
/** @typedef {'low' | 'medium' | 'high' | 'xhigh' | 'max'} Effort */
/**
 * @typedef {object} Decision
 * @property {Tier} tier
 * @property {Effort} effort
 * @property {number} confidence Jev's confidence in the tier answer, 0-1.
 * @property {'jev' | 'pin' | 'carry'} source Where the decision came from.
 * @property {string} [note] Set when the cache guard kept a stronger model.
 */
/**
 * @typedef {object} JevAnswers
 * @property {{ choice: string, probabilities: Record<string, number>, confidence: number }} [tier]
 * @property {{ score: number, confidence?: number }} [effort]
 * @property {{ noul: number }} [continuation]
 */
/**
 * @typedef {object} RouteConfig
 * @property {readonly Tier[]} tiers Cheapest first.
 * @property {number} riskTolerance
 * @property {Effort} minEffort
 * @property {Effort} maxEffort
 */

/** @type {readonly Tier[]} */
export const TIERS = ['luna', 'sol', 'astra']
/** @type {readonly Effort[]} */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

// The questions Jev answers for every prompt. Edit the wording here to tune routing.
/** @type {Record<Tier, string>} */
const TIER_CRITERIA = {
  luna:
    'Trivial: greetings, a short factual question, a one-line edit, renaming, formatting, ' +
    'running a known command, or summarizing a small file.',
  sol:
    'Standard development work: implement or change a feature across a few files, write tests, ' +
    'explain code, fix an ordinary bug, write docs or scripts.',
  astra:
    'Hard work: multi-file refactors, architecture or design decisions, subtle or hard-to-reproduce ' +
    'bugs, security or performance analysis, ambiguous requirements, long autonomous tasks.',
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

/** @param {string} text @param {number} max */
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text)

// Words that, alone, only acknowledge or continue: such a prompt keeps the previous decision
// without asking Jev (Indonesian and English).
const ACK_WORDS = new Set([
  'ok', 'oke', 'okee', 'okey', 'okeh', 'okay', 'k', 'sip', 'sipp', 'siap', 'gas', 'gass', 'gaskan', 'ya', 'yaa', 'iya',
  'iyaa', 'yes', 'y', 'yup', 'yep', 'lanjut', 'lanjutkan', 'teruskan', 'terus', 'continue', 'go', 'on', 'ahead',
  'push', 'lagi', 'aja', 'saja', 'deh', 'dong', 'mantap', 'mantab', 'good', 'nice', 'thanks', 'thx', 'makasih',
  'trims', 'boleh', 'setuju', 'betul', 'benar', 'bener', 'silakan', 'silahkan', 'do', 'it', 'please', 'pls',
])

/** True for a short prompt made only of acknowledgement words, like "okey push" or "lanjut aja". */
export function isAcknowledgement(/** @type {string} */ text) {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean)
  return words.length > 0 && words.length <= 4 && words.every(word => ACK_WORDS.has(word))
}

/** @type {readonly [RegExp, string][]} */
const SECRET_PATTERNS = [
  [/<pasted_content[^>]*>[\s\S]*?<\/pasted_content>/g, '[pasted content]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private key]'],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '[secret]'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|xox[abpr]-[\w-]{10,}|AKIA[0-9A-Z]{16})\b/g, '[secret]'],
  [/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}/g, '[secret]'],
  [/(bearer\s+)[\w.~+/=-]{12,}/gi, '$1[secret]'],
  [/((?:api[_-]?key|apikey|token|secret|password|passwd|pwd)["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, '$1[secret]'],
  // A long run of letters mixed with digits (keys in URLs, hex tokens).
  [/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g, '[secret]'],
]

/** Strips pasted blocks and anything that looks like a credential before text leaves the machine. */
export function redact(/** @type {string} */ text) {
  return SECRET_PATTERNS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text)
}

/**
 * The request body for Jev.
 * @param {{ prompt: string, previousPrompt?: string, lastReply?: string }} input
 * @param {string} jevModel
 * @param {readonly Tier[]} tiers
 */
export function buildRequest(input, jevModel, tiers) {
  /** @type {Record<string, string>} */
  const state = { prompt: clip(redact(input.prompt), MAX_PROMPT_CHARS) }
  if (input.previousPrompt) state.previous_prompt = clip(redact(input.previousPrompt), MAX_CONTEXT_CHARS)
  if (input.lastReply) state.last_reply = clip(redact(input.lastReply), MAX_CONTEXT_CHARS)

  /** @type {Record<string, string>} */
  const criteria = {}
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
 * @param {Record<string, number>} probabilities
 * @param {readonly Tier[]} tiers
 * @param {number} risk
 * @returns {Tier}
 */
export function pickTier(probabilities, tiers, risk) {
  for (let i = 0; i < tiers.length; i++) {
    const strongerMass = tiers.slice(i + 1).reduce((sum, tier) => sum + (probabilities[tier] ?? 0), 0)
    if (strongerMass <= risk) return tiers[i] ?? 'sol'
  }
  return tiers.at(-1) ?? 'sol'
}

/** @param {number} score @param {Effort} min @param {Effort} max @returns {Effort} */
export function pickEffort(score, min, max) {
  const lo = EFFORTS.indexOf(min)
  const hi = Math.max(lo, EFFORTS.indexOf(max))
  const index = Math.min(hi, Math.max(lo, Math.round(score)))
  return EFFORTS[index] ?? max
}

/**
 * @param {JevAnswers} answers
 * @param {RouteConfig} cfg
 * @param {Decision | null} previous
 * @returns {Decision}
 */
export function decide(answers, cfg, previous) {
  if (previous && (answers.continuation?.noul ?? 0) >= 0.7) return { ...previous, source: 'carry' }

  const tier = answers.tier
    ? pickTier(answers.tier.probabilities, cfg.tiers, cfg.riskTolerance)
    : (cfg.tiers[1] ?? 'sol')
  const effort = pickEffort(answers.effort?.score ?? 1, cfg.minEffort, cfg.maxEffort)

  return { tier, effort, confidence: answers.tier?.confidence ?? 0, source: 'jev' }
}

/**
 * Cache guard. A different model cannot reuse the conversation's prompt cache, so moving a
 * long conversation to a cheaper tier pays the whole context again at full input price.
 * Moving up or staying is never blocked (that is a quality call, not a cost one). Moving down
 * is allowed when the cache has gone cold anyway, or the conversation is still small.
 * @param {{ fromRank: number, toRank: number, contextTokens: number, idleMs: number,
 *   guardTokens: number, cacheTtlMs: number }} input
 */
export function downgradeAllowed(input) {
  if (input.fromRank < 0 || input.toRank >= input.fromRank) return true
  if (input.idleMs > input.cacheTtlMs) return true
  return input.contextTokens <= input.guardTokens
}

/**
 * Rough size of one request in the last turn. Codex reports the turn's input summed over all
 * of its model requests; each tool call is roughly one more request.
 * @param {number} turnInputTokens @param {number} toolCalls
 */
export function estimateContext(turnInputTokens, toolCalls) {
  return Math.round(turnInputTokens / Math.max(1, toolCalls + 1))
}

/** @param {Decision} decision */
export function describe(decision) {
  const why = decision.source === 'jev' ? `${Math.round(decision.confidence * 100)}%` : decision.source
  return `jev → ${decision.tier} · ${decision.effort} (${why})${decision.note ? ` ${decision.note}` : ''}`
}
