export type UsageLimit = { percentUsed: number; resetsAt: string | null }

export type UsageLimits = { fiveHour: UsageLimit | null; sevenDay: UsageLimit | null }

/** `window` is what the chat may grow to: the compaction limit, or the model's own (`modelWindow`) where that's smaller. */
export type UsageContext = { tokens: number | null; window: number; modelWindow: number; percent: number | null }

export type UsageTokens = {
  uncachedInput: number
  cacheWrite: number
  output: number
  cacheRead: number
  requests: number
  /** True when counted from turn.complete instead of the transcript. */
  isApprox: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'usage-band': {
      limits: UsageLimits | null
      context: UsageContext | null
      costUsd: number | null
      /** What the session's cost has grown by since the last prompt. */
      turnUsd: number | null
      tokens: UsageTokens | null
      fallback: UsageTokens | null
      isHidden: boolean
      now: number
    }
  }
}
