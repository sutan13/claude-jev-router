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

export type JevTierCount = { haiku: number; sonnet: number; opus: number; fable: number }

declare module 'claude-code' {
  interface PluginState {
    'jev-router': {
      mode: JevMode | null
      pin: JevPin | null
      last: JevDecision | null
      tierCounts: JevTierCount
      stats: { [model: string]: JevModelStats }
    }
  }
}
