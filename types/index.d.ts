export type JevTier = 'haiku' | 'sonnet' | 'opus' | 'fable'
export type JevEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type JevMode = 'auto' | 'suggest' | 'off'

export type JevDecision = {
  tier: JevTier
  effort: JevEffort
  /** Jev's confidence in the tier answer, 0-1. */
  confidence: number
  /** Where the decision came from. */
  source: 'jev' | 'pin' | 'carry'
  /** Set when the cache guard kept a more expensive model. */
  note?: string
}

export type JevPin = { tier: JevTier; effort?: JevEffort }

export type JevModelStats = {
  steps: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
}

/** What the main loop last ran on, and how big its conversation was then. */
export type JevRun = {
  model: string
  effort?: JevEffort
  /** The session's own model as the engine named it, before the router changed it. */
  sessionModel: string
  /** Prompt plus answer tokens of the last request. */
  contextTokens: number
  /** Running average of output tokens per request. */
  output: number
  messageCount: number
  /** When the last request ended, ms since the epoch. */
  at: number
}

/** One finished turn of the main loop whose model the router set, kept across sessions. Never holds prompt or answer text. */
export type JevTurnLog = {
  id: string
  /** When the turn ended, ms since the epoch. */
  at: number
  /** The model the turn ran on. */
  model: string
  effort?: JevEffort
  /** 'keep': no fresh decision (a notification, Jev unreachable), so the last routed model stayed. */
  source: JevDecision['source'] | 'keep'
  confidence?: number
  /** The cache guard kept a more expensive model than the one decided on. */
  isKept?: true
  /** How the turn ended: 'answer', 'aborted', 'refusal' or 'error'. */
  reason: string
  tokens: JevModelStats
  /** USD at API prices. */
  cost: number
  /** The same tokens on Opus, without the cache rewrites that switching models caused. */
  opusCost: number
  rating?: JevRating
}

export type JevRating = 'good' | 'bad'

/** Where a logged turn is stored: its day (UTC, YYYY-MM-DD) and its id. */
export type JevTurnRef = { day: string; id: string }

export type JevTierCount = { haiku: number; sonnet: number; opus: number; fable: number }

declare module 'claude-code' {
  interface PluginState {
    'jev-router': {
      mode: JevMode | null
      pin: JevPin | null
      last: JevDecision | null
      run: JevRun | null
      tierCounts: JevTierCount
      lastTurn: JevTurnRef | null
      stats: { [model: string]: JevModelStats }
    }
  }
}
