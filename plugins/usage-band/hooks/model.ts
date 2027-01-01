// What the band says, worked out from the readings. Nothing here draws or calls the engine.

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
export const WINDOW_MS = { fiveHour: 5 * HOUR, sevenDay: 7 * DAY }

export type Limit = { percentUsed: number; resetsAt: string | null }
export type Kind = keyof typeof WINDOW_MS

export function fmtCount(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1_000_000).toFixed(2)}M`
}

/** A window size: "1M", "200k", "1.5M". */
export function fmtWindow(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(2)}M`
  if (n >= 1000) return `${+(n / 1000).toFixed(1)}k`
  return String(n)
}

export const fmtUsd = (n: number): string => `$${n.toFixed(2)}`
export const fmtPercent = (n: number): string => `${Math.round(n)}%`

/** "2h 40m" under a day, "1d 7h" from a day up, "12m" under an hour. */
export function fmtLeft(ms: number): string {
  const m = Math.max(0, Math.floor(ms / MINUTE))
  const d = Math.floor(m / 1440)
  const h = Math.floor((m % 1440) / 60)
  if (d > 0) return `${d}d ${h}h`
  return h > 0 ? `${h}h ${m % 60}m` : `${m % 60}m`
}

/** "3:40pm" today, "Tue 3pm" on another day; local time. */
export function fmtClock(ms: number, now: number): string {
  const d = new Date(ms)
  const hour = d.getHours()
  const half = hour < 12 ? 'am' : 'pm'
  const minutes = String(d.getMinutes()).padStart(2, '0')
  // Within a day the time alone is clear, past midnight too.
  if (Math.abs(ms - now) < 20 * HOUR) return `${hour % 12 || 12}:${minutes}${half}`
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${hour % 12 || 12}${half}`
}

/** The reading against the compaction limit, where one below the model's window is known. */
export function measureContext(c: { tokens?: number; window: number; percent?: number }, limit: number | null) {
  const tokens = c.tokens ?? null
  if (limit === null || limit <= 0 || limit >= c.window) return { tokens, window: c.window, modelWindow: c.window, percent: c.percent ?? null }
  return { tokens, window: limit, modelWindow: c.window, percent: tokens === null ? null : Math.min(100, Math.round((tokens / limit) * 100)) }
}

/** The context fill as whole percent: the reading's own, else tokens / window. */
export function contextPercent(c: { tokens: number | null; window: number; percent: number | null }): number | null {
  if (c.percent != null) return c.percent
  if (c.tokens == null || c.window <= 0) return null
  return Math.round((c.tokens / c.window) * 100)
}

export const level = (percent: number): 'ok' | 'warn' | 'high' => (percent >= 90 ? 'high' : percent >= 70 ? 'warn' : 'ok')

const resetOf = (l: Limit): number | null => {
  const at = l.resetsAt ? Date.parse(l.resetsAt) : NaN
  return Number.isFinite(at) ? at : null
}

/**
 * When the limit runs out, if use goes on at its average pace since the window
 * began. Null where it lasts to the reset, or it's too early to tell.
 */
export function fullAt(kind: Kind, l: Limit, now: number): number | null {
  const reset = resetOf(l)
  if (reset === null || l.percentUsed < 10 || l.percentUsed >= 100) return null
  const since = now - (reset - WINDOW_MS[kind])
  if (since < WINDOW_MS[kind] * 0.1) return null
  // In steps of five minutes: it's an estimate, and the band redraws on each change.
  const at = Math.round((now + (since / l.percentUsed) * (100 - l.percentUsed)) / (5 * MINUTE)) * 5 * MINUTE
  return at < reset - 5 * MINUTE ? Math.max(at, now) : null
}

/** When a window resets, for the row: "5:20pm", or "Fri 9am" past a day. Null where that isn't known. */
export function resetLabel(l: Limit, now: number): string | null {
  const reset = resetOf(l)
  return reset === null ? null : reset <= now ? 'resetting' : fmtClock(reset, now)
}

/** When a window resets, in words: "Resets in 2h 40m, at 5:20pm". Null where that isn't known. */
export function resetText(l: Limit, now: number): string | null {
  const reset = resetOf(l)
  return reset === null ? null : reset <= now ? 'Resetting now' : `Resets in ${fmtLeft(reset - now)}, at ${fmtClock(reset, now)}`
}

/** When the limit runs out at this pace, in words. Null where it lasts to the reset. */
export function paceText(kind: Kind, l: Limit, now: number): string | null {
  const at = fullAt(kind, l, now)
  return at === null ? null : `At this pace, full around ${fmtClock(at, now)}`
}

// ---- one row ----

/** What the band leaves out as it narrows, first to last; the hover cards still hold it. */
const DROPS = ['tokens', 'turn', 'times', 'bars'] as const
export type Part = (typeof DROPS)[number]

/** The parts to leave out for the rest to fit `room`; `isTight` where even that is too wide for one row. */
export function fitRow(widths: Record<Part, number> & { rest: number }, room: number): { dropped: readonly Part[]; isTight: boolean } {
  let total = widths.rest + DROPS.reduce((sum, part) => sum + widths[part], 0)
  const dropped: Part[] = []
  for (const part of DROPS) {
    if (total <= room) break
    total -= widths[part]
    dropped.push(part)
  }
  return { dropped, isTight: total > room }
}

// ---- alerts ----

/** What was last said about one window: its reset time, and the highest mark passed. */
export type Said = { reset: number; mark: number }

const MARKS = [95, 80]
const NAMES: Record<Kind, string> = { fiveHour: '5-hour', sevenDay: '7-day' }

/** What to say now, and what to remember having said; null for nothing new. */
export function nextAlert(kind: Kind, said: Said | null, l: Limit | null, now: number): { said: Said; text: string | null } | null {
  // A minute's grace, since the reset time can shift a little between responses.
  if (said && said.mark > 0 && now >= said.reset + MINUTE) {
    const isFresh = now - said.reset < HOUR
    return { said: { reset: said.reset, mark: 0 }, text: isFresh ? `Your ${NAMES[kind]} limit has reset.` : null }
  }
  const reset = l ? resetOf(l) : null
  if (!l || reset === null || reset <= now) return null
  const mark = MARKS.find(m => l.percentUsed >= m) ?? 0
  const isSameWindow = said !== null && Math.abs(said.reset - reset) < HOUR / 2
  if (mark <= (isSameWindow ? said.mark : 0)) return null
  const at = fullAt(kind, l, now)
  const pace = at === null ? '' : ` At this pace it's full around ${fmtClock(at, now)}.`
  return { said: { reset, mark }, text: `${fmtPercent(l.percentUsed)} of your ${NAMES[kind]} limit is used.${pace} It resets in ${fmtLeft(reset - now)}.` }
}
