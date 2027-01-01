import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { fitRow, fullAt, measureContext, nextAlert, paceText, resetLabel, resetText } from './model'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const NOW = Date.parse('2027-01-04T12:00:00Z')
const limit = (percentUsed: number, leftMs: number) => ({ percentUsed, resetsAt: new Date(NOW + leftMs).toISOString() })

test('a limit that runs out before its reset has a time for it', () => {
  // Three of five hours gone at 90%: 30% an hour, so 20 minutes are left.
  expect(fullAt('fiveHour', limit(90, 2 * HOUR), NOW)).toBe(NOW + 20 * MINUTE)
  // 40% in three hours lasts.
  expect(fullAt('fiveHour', limit(40, 2 * HOUR), NOW)).toBe(null)
})

test('no forecast early on, at the limit, or without a reset time', () => {
  expect(fullAt('fiveHour', limit(30, 4.8 * HOUR), NOW)).toBe(null)
  expect(fullAt('fiveHour', limit(6, 2 * HOUR), NOW)).toBe(null)
  expect(fullAt('fiveHour', { percentUsed: 90, resetsAt: null }, NOW)).toBe(null)
  expect(fullAt('fiveHour', limit(100, HOUR), NOW)).toBe(null)
})

test('each mark is said once a window, and a jump says only the higher', () => {
  const first = nextAlert('fiveHour', null, limit(82, HOUR), NOW)
  const said = first?.said ?? null

  expect(first?.text?.startsWith('82% of your 5-hour limit')).toBe(true)
  expect(nextAlert('fiveHour', said, limit(90, HOUR + 40_000), NOW)).toBe(null)
  expect(nextAlert('fiveHour', said, limit(96, HOUR), NOW)?.said.mark).toBe(95)
  expect(nextAlert('fiveHour', null, limit(96, HOUR), NOW)?.said.mark).toBe(95)
  expect(nextAlert('fiveHour', null, limit(79, HOUR), NOW)).toBe(null)
  // A new window starts over.
  expect(nextAlert('fiveHour', said, limit(81, 5 * HOUR), NOW)?.said.mark).toBe(80)
})

test('a reset is said only after a warning, and not long after the fact', () => {
  expect(nextAlert('fiveHour', { reset: NOW - 2 * MINUTE, mark: 80 }, null, NOW)?.text).toBe('Your 5-hour limit has reset.')
  expect(nextAlert('fiveHour', { reset: NOW - 2 * MINUTE, mark: 0 }, null, NOW)).toBe(null)
  expect(nextAlert('fiveHour', { reset: NOW - 9 * HOUR, mark: 95 }, null, NOW)).toEqual({ said: { reset: NOW - 9 * HOUR, mark: 0 }, text: null })
})

test('a narrowing row drops the least needed first, and wraps only at the end', () => {
  const widths = { tokens: 15, turn: 6, times: 15, bars: 14, rest: 30 }

  expect(fitRow(widths, 80)).toEqual({ dropped: [], isTight: false })
  expect(fitRow(widths, 79)).toEqual({ dropped: ['tokens'], isTight: false })
  expect(fitRow(widths, 50)).toEqual({ dropped: ['tokens', 'turn', 'times'], isTight: false })
  expect(fitRow(widths, 29)).toEqual({ dropped: ['tokens', 'turn', 'times', 'bars'], isTight: true })
})

test('a reset is told both ways', () => {
  expect(/^Resets in 2h 0m, at \S/.test(resetText(limit(40, 2 * HOUR), NOW) ?? '')).toBe(true)
  expect(resetText({ percentUsed: 1, resetsAt: null }, NOW)).toBe(null)
  expect(/^\d{1,2}:\d\d[ap]m$/.test(resetLabel(limit(90, 2 * HOUR), NOW) ?? '')).toBe(true)
  expect([resetLabel(limit(90, -MINUTE), NOW), resetLabel({ percentUsed: 1, resetsAt: null }, NOW)]).toEqual(['resetting', null])
  expect(/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d{1,2}[ap]m$/.test(resetLabel(limit(90, 72 * HOUR), NOW) ?? '')).toBe(true)
  expect(paceText('fiveHour', limit(90, 2 * HOUR), NOW)?.startsWith('At this pace, full around ')).toBe(true)
  expect(paceText('fiveHour', limit(40, 2 * HOUR), NOW)).toBe(null)
})

test('context is measured against a compaction limit below the model window', () => {
  const c = { tokens: 331_000, window: 1_000_000, percent: 33 }

  expect(measureContext(c, 400_000)).toEqual({ tokens: 331_000, window: 400_000, modelWindow: 1_000_000, percent: 83 })
  expect(measureContext({ ...c, tokens: 450_000 }, 400_000).percent).toBe(100)
  for (const limit of [null, 0, 1_000_000, 2_000_000]) {
    expect(measureContext(c, limit)).toEqual({ tokens: 331_000, window: 1_000_000, modelWindow: 1_000_000, percent: 33 })
  }
})

type On = Parameters<TestBody>[1]

function engine(on: On) {
  const held = new Map<string, { value: unknown; version: number }>()
  const log = { notes: [] as string[], toasts: [] as string[], lines: [] as string[], cost: 1, rates: [limit(82, 2 * HOUR)], compactAt: 1_000_000, isCompacting: true, isHeard: true, held, clock: mock.clock(on, { now: NOW } as never) }

  on('command.register', () => ({ value: { command: 'usage-band' } }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'one' }) as never)
  on('env.get', () => ({ value: undefined }) as never)
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '' } }) as never)
  on('session.usage', (_, e) => ({ value: { startedAt: 0, context: { tokens: 120_000, window: 1_000_000, percent: 12, ...((e as { breakdown?: string }).breakdown !== undefined && { breakdown: { rawMaxTokens: log.compactAt, isAutoCompactEnabled: log.isCompacting } }) }, rateLimits: [], cost: { usd: log.cost } } }) as never)
  on('session.measure', (_, e) => e as never)
  on('turn.start', (_, e) => ({ turnId: e.turnId }) as never)
  on('turn.complete', () => ({ text: '' }) as never)
  on('store.get', (_, e) => {
    const at = held.get(e.key) ?? { value: undefined, version: 0 }

    return ((e as { isVersioned?: boolean }).isVersioned ? at : { value: at.value }) as never
  })
  on('store.set', (_, e) => {
    const version = held.get(e.key)?.version ?? 0
    const { ifVersion } = e as { ifVersion?: number }

    if (ifVersion !== undefined && ifVersion !== version) return { value: { isSet: false, version } } as never
    held.set(e.key, { value: e.value, version: version + 1 })

    return { value: { isSet: true, version: version + 1 } } as never
  })
  on('ui.notify', (_, e) => {
    log.notes.push(e.text)

    return { value: log.isHeard ? { isSent: true, channel: 'client' } : { isSent: false, reason: 'disabled' } } as never
  })
  on('ui.log', (_, e) => {
    log.lines.push(JSON.stringify(e))

    return { value: undefined } as never
  })
  on('ui.toast', (_, e) => {
    log.toasts.push(e.text)

    return { value: undefined } as never
  })

  return log
}

const START = { cwd: '/', surface: 'desktop', isInteractive: true } as const
const measure = ($: Parameters<TestBody>[0], percentUsed: number, usd = 1) =>
  $.session.measure({ context: { tokens: 120_000, window: 1_000_000, percent: 12 }, rateLimits: [{ kind: 'five_hour', ...limit(percentUsed, 2 * HOUR) }], cost: { usd }, changed: ['rateLimits'] } as never)

test('one alert reaches the person, as a toast where notifications are off', async ($, on) => {
  const log = engine(on)

  await $.session.start(START)
  await measure($, 82)
  await measure($, 84)
  expect(log.lines).toEqual([])
  expect(log.notes.length).toBe(1)
  log.isHeard = false
  await measure($, 96)
  expect([log.notes.length, log.toasts.length]).toEqual([2, 1])
  expect(log.lines).toEqual([])
})

test('alerts another chat has claimed, or that are off, stay quiet', async ($, on) => {
  const log = engine(on)

  await $.session.start(START)
  log.held.set('said:fiveHour', { value: { reset: NOW + 2 * HOUR, mark: 80 }, version: 4 })
  await measure($, 83)
  await $.command.run({ command: 'usage-band', args: 'alerts off' } as never)
  await measure($, 97)
  expect([log.lines, log.notes, log.toasts]).toEqual([[], [], []])
})

test('the band draws on every surface, with what the last turn cost', async ($, on) => {
  const log = engine(on)

  await $.session.start(START)
  await measure($, 90)
  await $.turn.start({ text: 'go', turnId: 'a' } as never)
  log.cost = 1.42
  await $.turn.complete({ turnId: 'a', answer: 'done', reason: 'answer', durationMs: 1 } as never)
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ plugin: 'usage-band', component: 'AbovePrompt', surface, props: { hasSurvey: false } } as never)
    const drawn = JSON.stringify(await ui.find({ key: 'cost' } as never)) + JSON.stringify(await ui.find({ key: '5h' } as never))

    for (const part of ['$1.42', '$0.42', '90%', `"${resetLabel(limit(90, 2 * HOUR), NOW)}"`]) {
      expect(drawn.includes(part)).toBe(true)
    }
    // How long that is, and the forecast, are a hover away.
    expect([drawn.includes('Resets in 2h 0m, at '), drawn.includes('full around ')]).toEqual([surface === 'desktop', surface === 'desktop'])
    await measure($, 40, 1.42)
    // Colors a look changes; never the brand color, which it can't.
    const calm = JSON.stringify(await ui.find({ key: '5h' } as never))
    const parts = JSON.stringify([await ui.find({ key: 'context' } as never), await ui.find({ key: 'cost' } as never)])

    expect([calm.includes('"success"'), (calm + parts).includes('"claude"')]).toEqual([true, false])
    expect(parts.includes('"suggestion"')).toBe(true)
    await measure($, 90, 1.42)
    await ui.unmount()
  }
})

test('one row at any ordinary width, and two only in a tiny window', async ($, on) => {
  engine(on)
  await $.session.start(START)
  await measure($, 90)
  for (const [columns, wrap, hasTime] of [[120, 'nowrap', true], [60, 'nowrap', true], [28, 'nowrap', false], [12, 'wrap', false]] as const) {
    const ui = await $.ui.mount({ plugin: 'usage-band', component: 'AbovePrompt', surface: 'terminal', props: { hasSurvey: false }, viewport: { columns, rows: 30 } } as never)
    const drawn = JSON.stringify(await ui.find({ type: 'Box' } as never))

    expect([drawn.includes(`"flexWrap":"${wrap}"`), drawn.includes(`"${resetLabel(limit(90, 2 * HOUR), NOW)}"`)]).toEqual([true, hasTime])
    await ui.unmount()
  }
})

test('the band shows how near compaction is, and follows a change after the next turn', async ($, on) => {
  const log = engine(on)
  const turn = () => $.turn.complete({ turnId: 'a', answer: 'done', reason: 'answer', durationMs: 1 } as never)
  const drawn = async () => {
    const ui = await $.ui.mount({ plugin: 'usage-band', component: 'AbovePrompt', surface: 'desktop', props: { hasSurvey: false } } as never)
    const text = JSON.stringify(await ui.find({ key: 'context' } as never))

    await ui.unmount()

    return text
  }

  log.compactAt = 400_000
  await $.session.start(START)
  await turn()
  expect([(await drawn()).includes('30%'), (await drawn()).includes('Compacts near 400k; the model holds 1M')]).toEqual([true, true])
  // A reading between turns keeps to the limit.
  await log.clock.advance(31_000)
  expect((await drawn()).includes('30%')).toBe(true)
  log.isCompacting = false
  await turn()
  expect([(await drawn()).includes('12%'), (await drawn()).includes('Compacts')]).toEqual([true, false])
})
