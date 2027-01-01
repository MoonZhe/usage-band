import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { UsageContext, UsageLimit, UsageLimits, UsageTokens } from '../types'
import { contextPercent, fitRow, fmtCount, fmtPercent, fmtUsd, fmtWindow, level, limitView, measureContext, nextAlert, resetText } from './model'
import type { Kind, Said } from './model'

const limitsA = atom({ plugin: 'usage-band', key: 'limits' } as const, null)
const contextA = atom({ plugin: 'usage-band', key: 'context' } as const, null)
const costA = atom({ plugin: 'usage-band', key: 'costUsd' } as const, null)
const turnA = atom({ plugin: 'usage-band', key: 'turnUsd' } as const, null)
const tokensA = atom({ plugin: 'usage-band', key: 'tokens' } as const, null)
const fallbackA = atom({ plugin: 'usage-band', key: 'fallback' } as const, null)
const hiddenA = atom({ plugin: 'usage-band', key: 'isHidden' } as const, false)
const nowA = atom({ plugin: 'usage-band', key: 'now' } as const, 0)

const NODES = ['node', '/usr/local/bin/node', '/opt/homebrew/bin/node']
const ZERO: UsageTokens = { uncachedInput: 0, cacheWrite: 0, output: 0, cacheRead: 0, requests: 0, isApprox: true }

type Rate = { kind: string; percentUsed: number; resetsAt?: string }

function pickLimit(list: readonly Rate[], kind: string): UsageLimit | null {
  const r = list.find(x => x.kind === kind)
  return r ? { percentUsed: r.percentUsed, resetsAt: r.resetsAt ?? null } : null
}

function toLimits(list: readonly Rate[]): UsageLimits | null {
  const fiveHour = pickLimit(list, 'five_hour')
  const sevenDay = pickLimit(list, 'seven_day')
  return fiveHour || sevenDay ? { fiveHour, sevenDay } : null
}

// Module variables only cache work; everything drawn lives in $.state.
let lastSig = ''
let nodeBin: string | null = null
let isCounting = false
// Where this chat is compacted, in tokens, and the model window that was read
// under. Null until read, or where compaction is off.
let compaction: { window: number; limit: number | null } | null = null
// The session's cost when the last prompt was sent.
let turnStart: number | null = null

const MINUTE = 60_000

// Every write redraws the band, so callers skip writes that change nothing.
// (read/update stay at the call sites: the validator wants literal atoms there.)
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

async function putLimits($: EngineInterface, v: UsageLimits | null) {
  if (!same(await read($, limitsA), v)) await update($, limitsA, () => v)
}

async function putContext($: EngineInterface, v: UsageContext) {
  if (!same(await read($, contextA), v)) await update($, contextA, () => v)
}

async function putCost($: EngineInterface, v: number | null) {
  if (!same(await read($, costA), v)) await update($, costA, () => v)
  if (v === null || turnStart === null) return
  const grown = Math.max(0, v - turnStart)
  if (!same(await read($, turnA), grown)) await update($, turnA, () => grown)
}

async function putTokens($: EngineInterface, v: UsageTokens | null) {
  if (!same(await read($, tokensA), v)) await update($, tokensA, () => v)
}

// Rate limits arrive with this session's own API responses only, so an idle or
// resumed session would keep showing its last reading. Every session publishes
// a fresh reading to one shared file and shows whichever reading is newest.
type Reading = { at: number; limits: UsageLimits | null }
let own: Reading = { at: 0, limits: null }

async function sharedPath($: EngineInterface): Promise<string | null> {
  const config = await $.env.get('CLAUDE_CONFIG_DIR')
  if (config) return `${config}/usage-band/limits.json`
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  return home ? `${home}/.claude/usage-band/limits.json` : null
}

async function readShared($: EngineInterface): Promise<Reading | null> {
  try {
    const path = await sharedPath($)
    if (!path) return null
    const r = JSON.parse(await $.fs.read(path)) as Reading
    return typeof r?.at === 'number' ? r : null
  } catch {
    return null
  }
}

async function publish($: EngineInterface, reading: Reading) {
  try {
    const path = await sharedPath($)
    const shared = await readShared($)
    if (path && (!shared || shared.at < reading.at)) await $.fs.write(path, JSON.stringify(reading))
  } catch {
    // sharing is best effort; this session still shows its own reading
  }
}

// A window whose reset time has passed starts over, whatever the last reading said.
function expire(l: UsageLimit | null, now: number): UsageLimit | null {
  if (!l?.resetsAt) return l
  return Date.parse(l.resetsAt) <= now ? { percentUsed: 0, resetsAt: null } : l
}

async function showLimits($: EngineInterface, now: number) {
  const shared = await readShared($)
  const best = shared && shared.at > own.at ? shared : own
  const l = best.limits
  await putLimits($, l ? { fiveHour: expire(l.fiveHour, now), sevenDay: expire(l.sevenDay, now) } : null)
}

// Each window's alerts are said once, by whichever open chat gets to it first:
// they all see the same reading, and only one of them can claim it in the store.
const ALERTS_OFF = 'alertsOff'

async function alertOn($: EngineInterface, now: number) {
  if ((await $.store.get(ALERTS_OFF)) === true) return
  const limits = await read($, limitsA)
  for (const kind of ['fiveHour', 'sevenDay'] as const satisfies readonly Kind[]) {
    const key = `said:${kind}`
    const held = await $.store.get(key, { isVersioned: true })
    const next = nextAlert(kind, (held.value as Said | undefined) ?? null, limits?.[kind] ?? null, now)
    if (!next) continue
    const { isSet } = await $.store.set(key, next.said, { ifVersion: held.version })
    if (!isSet || next.text === null) continue
    const sent = await $.ui.notify(next.text, { title: 'Claude usage', key }).catch(() => null)
    if (!sent?.isSent) $.ui.toast(next.text, { timeoutMs: 10_000 })
  }
}

const toContext = (c: { tokens?: number; window: number; percent?: number }): UsageContext =>
  measureContext(c, compaction?.window === c.window ? compaction.limit : null)

// The limit may come from the settings, the account or the model's default, and only
// the breakdown has it. That costs more than a plain reading, so it's asked for when a
// chat starts, when a turn ends and when the model's window changes.
async function readCompaction($: EngineInterface) {
  const { context } = await $.session.usage({ breakdown: 'summary' })
  const b = context.breakdown
  if (b) compaction = { window: context.window, limit: b.isAutoCompactEnabled ? b.rawMaxTokens : null }
}

async function refreshUsage($: EngineInterface, isFull = false) {
  if (isFull) await readCompaction($).catch(error => $.ui.log(`compaction limit: ${String(error)}`))
  const [u, now] = await Promise.all([$.session.usage(), $.clock.now()])
  await showLimits($, now)
  await alertOn($, now).catch(error => $.ui.log(`alerts: ${String(error)}`))
  if (compaction !== null && compaction.window !== u.context.window) await readCompaction($).catch(error => $.ui.log(`compaction limit: ${String(error)}`))
  await putContext($, toContext(u.context))
  await putCost($, u.cost?.usd ?? null)
  // "time left" shows whole minutes, so the clock only needs minute steps
  const minute = Math.floor(now / MINUTE) * MINUTE
  if ((await read($, nowA)) !== minute) await update($, nowA, () => minute)
}

async function runScript($: EngineInterface, id: string): Promise<string | null> {
  const script = `${$.plugin.root}/scripts/tokens.mjs`
  for (const bin of nodeBin ? [nodeBin] : NODES) {
    try {
      const r = await $.process.run([bin, script, id, lastSig], { timeoutMs: 20_000 })
      if (r.exitCode === 0) {
        nodeBin = bin
        return r.stdout
      }
      if (nodeBin) return null
    } catch {
      // this node could not start; try the next one
    }
  }
  return null
}

async function refreshTokens($: EngineInterface) {
  if (isCounting) return
  isCounting = true
  try {
    const out = await runScript($, await $.session.id())
    const parsed = out ? (JSON.parse(out) as Partial<UsageTokens> & { sig?: string; unchanged?: boolean; error?: string }) : null
    if (parsed && !parsed.error && parsed.sig) {
      lastSig = parsed.sig
      if (parsed.unchanged) return
      const t: UsageTokens = {
        uncachedInput: parsed.uncachedInput ?? 0,
        cacheWrite: parsed.cacheWrite ?? 0,
        output: parsed.output ?? 0,
        cacheRead: parsed.cacheRead ?? 0,
        requests: parsed.requests ?? 0,
        isApprox: false,
      }
      await putTokens($, t)
      return
    }
    lastSig = ''
    await putTokens($, await read($, fallbackA))
  } catch {
    lastSig = ''
    await putTokens($, await read($, fallbackA))
  } finally {
    isCounting = false
  }
}

async function refreshAll($: EngineInterface) {
  await Promise.allSettled([refreshUsage($, true), refreshTokens($)])
}

// The width of a limit's bar and the space between parts, in text cells.
const BAR = 6
const GAP = 2

const LIMITS = [
  ['5h', 'fiveHour', '5-hour limit'],
  ['7d', 'sevenDay', '7-day limit'],
] as const

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'usage-band',
      description: 'Usage band: refresh and summarize; hide or show it, turn limit alerts on or off',
      argumentHint: '[hide|show|alerts on|alerts off]',
    })
    $.clock.every(30_000, () => void refreshUsage($))
    void refreshAll($)

    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    const now = await $.clock.now()
    if (e.rateLimits.length > 0) {
      own = { at: now, limits: toLimits(e.rateLimits) }
      await publish($, own)
    }
    await showLimits($, now)
    await alertOn($, now).catch(error => $.ui.log(`alerts: ${String(error)}`))
    await putContext($, toContext(e.context))
    if (e.cost) await putCost($, e.cost.usd ?? null)

    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      turnStart = (await $.session.usage()).cost?.usd ?? null
      await update($, turnA, () => null)
    }

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    const u = e.usage
    if (u) {
      await update($, fallbackA, prev => {
        const b = prev ?? ZERO
        return {
          uncachedInput: b.uncachedInput + u.input_tokens,
          cacheWrite: b.cacheWrite + u.cache_creation_input_tokens,
          output: b.output + u.output_tokens,
          cacheRead: b.cacheRead + u.cache_read_input_tokens,
          requests: b.requests + 1,
          isApprox: true,
        }
      })
    }
    await refreshAll($)

    return result
  })

  on('command.run', { command: 'usage-band' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'hide') {
      await update($, hiddenA, () => true)
      return { text: 'Usage band hidden. /usage-band show brings it back.' }
    }
    if (arg === 'alerts on' || arg === 'alerts off') {
      const isOff = arg === 'alerts off'
      await $.store.set(ALERTS_OFF, isOff)
      return { text: isOff ? 'Limit alerts are off.' : 'Limit alerts are on: at 80% and 95% of a limit, and when it resets.' }
    }
    if (arg === 'show') {
      await update($, hiddenA, () => false)
    }
    lastSig = ''
    await refreshAll($)
    const limits = await read($, limitsA)
    const tokens = await read($, tokensA)
    const cost = await read($, costA)
    const turn = await read($, turnA)
    const context = await read($, contextA)
    const now = await $.clock.now()
    const parts: string[] = []
    for (const [label, kind] of LIMITS) {
      const l = limits?.[kind]
      if (!l) continue
      const v = limitView(kind, l, now)
      parts.push(`${label} ${fmtPercent(v.percent)}${v.left ? ` (${v.left} left${v.full ? `, ${v.full} at this pace` : ''})` : ''}`)
    }
    if (tokens) {
      const p = tokens.isApprox ? '~' : ''
      parts.push(
        `in ${p}${fmtCount(tokens.uncachedInput + tokens.cacheWrite)} (${fmtCount(tokens.cacheRead)} more read from cache)`,
        `out ${p}${fmtCount(tokens.output)}`,
      )
    }
    if (context?.tokens != null) {
      const pct = contextPercent(context)
      parts.push(`context ${fmtCount(context.tokens)} / ${fmtWindow(context.window)}${pct != null ? ` (${fmtPercent(pct)})` : ''}`)
    }
    if (cost != null) parts.push(`${fmtUsd(cost)} at API prices${turn ? `, ${fmtUsd(turn)} of it the last turn` : ''}`)

    return { text: parts.length ? parts.join(' · ') : 'No usage readings yet.' }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, hiddenA))) return next(e)

    const limits = await read($, limitsA)
    const context = await read($, contextA)
    const tokens = await read($, tokensA)
    const cost = await read($, costA)
    const turn = await read($, turnA)
    const now = (await read($, nowA)) || (await $.clock.now())
    if (!limits && context?.tokens == null && !tokens && cost == null) return next(e)

    // Every color is one of the theme's own names, so the band takes on whatever
    // look a theme mod has set, and Claude Code's own colors where none is. Not
    // 'claude': the desktop app keeps that one its brand orange under any look.
    const { Box, Text } = $.ui.resolve(e)
    const isTerminal = e.surface === 'terminal'
    // Green until a limit nears full. Context and cost have colors of their own, so
    // the parts tell apart even under a look whose accent is gray.
    const FILL = { ok: 'success', warn: 'warning', high: 'error' } as const
    const CONTEXT = 'autoAccept'
    const COST = 'suggestion'
    const bar = (percent: number) => {
      const width = `${Math.round(Math.min(100, Math.max(percent > 0 ? 4 : 0, percent)))}%`
      const height = isTerminal ? 1 : 0.3
      return (
        <Box width={BAR} flexShrink={0} height={height} backgroundColor={isTerminal ? 'userMessageBackground' : 'promptBorder'}>
          <Box width={width} height={height} backgroundColor={FILL[level(percent)]} />
        </Box>
      )
    }
    // Drawn over the app while the pointer is on its part of the band. Elsewhere
    // the band would clip it, and /usage-band prints the same.
    const card = (title: string, lines: (string | null | false)[]) =>
      e.surface === 'desktop' && (
        <Box position="absolute" display="none" hover={{ display: 'flex' }} flexDirection="column" gap="xs">
          <Text weight="semibold">{title}</Text>
          {lines.filter(line => typeof line === 'string').map(line => (
            <Text tabular dimColor>{line}</Text>
          ))}
        </Box>
      )
    const views = LIMITS.flatMap(([label, kind, title]) => {
      const l = limits?.[kind]
      return l ? [{ label, title, v: limitView(kind, l, now), reset: resetText(l, now) }] : []
    })
    const ctx = context?.tokens != null ? contextPercent(context) : null
    const approx = tokens?.isApprox ? '~' : ''
    const sent = tokens ? `${approx}${fmtCount(tokens.uncachedInput + tokens.cacheWrite)}` : ''
    const received = tokens ? `${approx}${fmtCount(tokens.output)}` : ''
    const turnText = cost != null && turn !== null && turn >= 0.005 ? `+${fmtUsd(turn)}` : ''

    // Everything stays on one row: what doesn't fit goes, least needed first, and
    // only a really small window wraps. Small proportional text takes about 0.8 of
    // a cell a letter.
    const scale = isTerminal ? 1 : 0.8
    const chars = (text: string) => (text === '' ? 0 : text.length + 1) * scale
    const sum = (list: number[]) => list.reduce((x, y) => x + y, 0)
    const { dropped, isTight } = fitRow(
      {
        tokens: tokens ? chars(`↑ ${sent}  ↓ ${received}`) + GAP : 0,
        turn: chars(turnText),
        times: sum(views.map(({ v }) => chars(v.full ?? v.left ?? ''))),
        bars: views.length * (BAR + 1),
        rest: sum(views.map(({ v }) => chars(`5h ${fmtPercent(v.percent)}`) + GAP)) + (ctx === null ? 0 : chars(`ctx ${fmtPercent(ctx)}`) + GAP) + (cost == null ? 0 : chars(fmtUsd(cost))),
      },
      e.viewport?.columns ?? Infinity,
    )
    const has = (part: (typeof dropped)[number]) => !dropped.includes(part)

    return (
      <Box flexDirection="row" flexWrap={isTight ? 'wrap' : 'nowrap'} alignItems="center" columnGap={isTerminal ? GAP : 'md'}>
        {views.map(({ label, title, v, reset }) => {
          const tone = level(v.percent)
          return (
            <Box key={label} flexDirection="row" flexShrink={0} alignItems="center" columnGap="xs">
              <Text size="footnote" dimColor>{label}</Text>
              {has('bars') && bar(v.percent)}
              <Text size="footnote" weight="semibold" tabular color={FILL[tone]}>{fmtPercent(v.percent)}</Text>
              {has('times') && v.full ? (
                <Text size="footnote" tabular wrap="truncate" color="warning">{v.full}</Text>
              ) : has('times') && v.left ? (
                <Text size="footnote" tabular wrap="truncate" dimColor>{v.left}</Text>
              ) : null}
              {card(`${title}: ${fmtPercent(v.percent)} used`, [reset, v.full?.startsWith('full ') === true && `At this pace it's ${v.full.replace('full ', 'full around ')}`])}
            </Box>
          )
        })}
        {ctx !== null && context && (
          <Box key="context" flexDirection="row" flexShrink={0} alignItems="center" columnGap="xs">
            <Text size="footnote" dimColor>ctx</Text>
            <Text size="footnote" weight="semibold" tabular color={CONTEXT}>{fmtPercent(ctx)}</Text>
            {card(`Context: ${fmtPercent(ctx)} full`, [
              `${fmtCount(context.tokens ?? 0)} of ${fmtWindow(context.window)} tokens`,
              context.window < context.modelWindow && `Compacts near ${fmtWindow(context.window)}; the model holds ${fmtWindow(context.modelWindow)}`,
            ])}
          </Box>
        )}
        {cost != null && (
          <Box key="cost" flexDirection="row" flexShrink={0} alignItems="center" columnGap="xs">
            <Text size="footnote" weight="semibold" tabular color={COST}>{fmtUsd(cost)}</Text>
            {has('turn') && turnText !== '' && <Text size="footnote" tabular dimColor>{turnText}</Text>}
            {card(`This chat: ${fmtUsd(cost)}`, [turn !== null && turn >= 0.005 && `The last turn: ${fmtUsd(turn)}`, 'At API prices, not what a plan bills'])}
          </Box>
        )}
        {tokens && has('tokens') && (
          <Box key="tokens" flexDirection="row" flexShrink={1} minWidth={0}>
            <Text size="footnote" tabular wrap="truncate" dimColor>
              ↑ {sent}  ↓ {received}
            </Text>
            {card('Tokens in this chat', [`In: ${sent}`, `Read from cache: ${approx}${fmtCount(tokens.cacheRead)}`, `Out: ${received}`])}
          </Box>
        )}
      </Box>
    )
  })
}
