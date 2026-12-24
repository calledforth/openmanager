import { describe, expect, it } from 'vitest'
import type { ProviderLimitWindow } from '@openmanager/protocol'
import {
  formatSpan,
  formatSpanWords,
  paceLevel,
  paceOf,
  shortWindowLabel,
  tightestWindow,
  windowLength,
} from '../src/lib/usage-pace'

const NOW = Date.parse('2026-11-03T10:00:00.000Z')
const HOUR = 3_600_000
const window = (patch: Partial<ProviderLimitWindow> = {}): ProviderLimitWindow => ({
  id: 'five_hour',
  label: '5-hour',
  group: 'session',
  usedPercent: 50,
  resetsAt: new Date(NOW + 2.5 * HOUR).toISOString(),
  status: null,
  ...patch,
})

describe('the pace of a usage limit', () => {
  it('knows how long a window is from its id, name or group, and not otherwise', () => {
    const length = (patch: Partial<ProviderLimitWindow>) => windowLength(window(patch))
    expect(length({})).toBe(5 * HOUR)
    expect(length({ id: 'model:opus', label: 'Weekly · Opus', group: 'weekly' })).toBe(168 * HOUR)
    expect(length({ id: 'window:1440', label: '1-day', group: 'other' })).toBe(24 * HOUR)
    expect(length({ id: 'window:43200', label: 'Monthly', group: 'other' })).toBe(720 * HOUR)
    expect(length({ id: 'primary', label: 'Usage', group: 'other' })).toBeNull()
  })

  it('warns when it runs out before the reset, however much is left', () => {
    const fast = window({ usedPercent: 60 })
    const pace = paceOf(fast, NOW)!
    // 60% in 2.5 hours: the other 40% goes in 1h40.
    expect(pace.timeLeft).toBeCloseTo(0.5)
    expect(pace.early).toBe(true)
    expect(Math.round((pace.runsOutAt - NOW) / 60_000)).toBe(100)
    expect(formatSpanWords(pace.earlyBy)).toBe('50 minutes')
    expect(paceLevel(fast, NOW)).toBe('warning')
    expect(paceLevel(window({ usedPercent: 40 }), NOW)).toBe('normal')
    expect(paceOf(window({ usedPercent: 40 }), NOW)).toMatchObject({ early: false, spare: 20 })
  })

  it('says nothing from the first minutes, or without a number or a reset', () => {
    const fresh = window({
      usedPercent: 5,
      resetsAt: new Date(NOW + 4.9 * HOUR).toISOString(),
    })
    expect(paceOf(fresh, NOW)).toMatchObject({ early: false, spare: null })
    expect(paceOf(window({ usedPercent: null }), NOW)).toBeNull()
    expect(paceOf(window({ resetsAt: null }), NOW)).toBeNull()
    expect(paceOf(window({ resetsAt: new Date(NOW - 1).toISOString() }), NOW)).toBeNull()
  })

  it('finds what runs out first across providers', () => {
    const entry = (name: string, windows: ProviderLimitWindow[]) => ({
      name,
      limits: {
        supported: true,
        refreshing: false,
        lastRefresh: null,
        reading: { windows, extraUsage: null, at: new Date(NOW).toISOString() },
      },
    })
    const tightest = tightestWindow([
      entry('claude', [window({ usedPercent: 30 }), window({ usedPercent: null })]),
      entry('codex', [window({ id: 'seven_day', usedPercent: 80 })]),
    ])
    expect(tightest?.entry.name).toBe('codex')
    expect(tightestWindow([entry('claude', [])])).toBeNull()
  })

  it('names and dates them shortly', () => {
    expect(shortWindowLabel('Weekly · all models')).toBe('Weekly')
    expect(shortWindowLabel('Weekly · Opus')).toBe('Opus')
    expect(shortWindowLabel('5-hour')).toBe('5-hour')
    expect(formatSpan(new Date(NOW + 65 * HOUR).toISOString(), NOW)).toBe('3d')
    expect(formatSpan(new Date(NOW + 2.2 * HOUR).toISOString(), NOW)).toBe('2h')
    expect(formatSpan(null, NOW)).toBe('')
    expect(formatSpanWords(HOUR)).toBe('1 hour')
  })
})
