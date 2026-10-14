import type { JevDecision, JevEffort, JevTier } from '../types'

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

export function buildRequest(input: RouteInput, jevModel: string, tiers: readonly JevTier[]): JevRequest {
  const state: Record<string, string> = { prompt: clip(input.prompt, MAX_PROMPT_CHARS) }
  if (input.previousPrompt) state.previous_prompt = clip(input.previousPrompt, MAX_CONTEXT_CHARS)
  if (input.lastReply) state.last_reply = clip(input.lastReply, MAX_CONTEXT_CHARS)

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

export function describe(decision: JevDecision): string {
  const why = decision.source === 'jev' ? `${Math.round(decision.confidence * 100)}%` : decision.source
  return `jev → ${decision.tier} · ${decision.effort} (${why})${decision.note ? ` ${decision.note}` : ''}`
}
