import type { ProviderLimits, ProviderLimitWindow } from '@openmanager/protocol'
import { remainingPercent, usageLevel, type UsageLevel } from './usage-limits-view'

/**
 * Whether a usage limit lasts until it resets, taking what was used so far as
 * the pace for the rest of its window. Pure, so the sidebar's icon, its card
 * and the Usage page all say the same thing.
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const UNIT = { minute: MINUTE, hour: HOUR, day: DAY }

/** How long a window is, or null where neither its id nor its name says. */
export function windowLength(
  window: Pick<ProviderLimitWindow, 'id' | 'label' | 'group'>,
): number | null {
  if (window.id === 'five_hour') return 5 * HOUR
  const named = /^(\d+)-(minute|hour|day)\b/i.exec(window.label)
  if (named) return Number(named[1]) * UNIT[named[2]!.toLowerCase() as keyof typeof UNIT] || null
  if (/^monthly\b/i.test(window.label)) return 30 * DAY
  if (window.group === 'weekly') return 7 * DAY
  return null
}

export interface Pace {
  /** Share of the window's time that is left, 0 to 1. */
  timeLeft: number
  /** It runs out before it resets. */
  early: boolean
  /** When it runs out at this pace, in epoch milliseconds; Infinity when unused. */
  runsOutAt: number
  /** How long before the reset that is, in milliseconds. */
  earlyBy: number
  /** Percent left over at the reset; null too soon in the window to say. */
  spare: number | null
}

/** The first minutes of a window say nothing about the rest of it. */
const TOO_SOON = 0.05

export function paceOf(window: ProviderLimitWindow, now: number): Pace | null {
  const length = windowLength(window)
  const left = remainingPercent(window)
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN
  if (!length || left === null || Number.isNaN(resetsAt)) return null
  // Past its reset: these numbers are of a window that is over.
  if (resetsAt <= now) return null
  const elapsed = Math.min(1, Math.max(0, 1 - (resetsAt - now) / length))
  const used = 100 - left
  const runsOutAt = used > 0 ? now + (left * elapsed * length) / used : Number.POSITIVE_INFINITY
  const known = elapsed > TOO_SOON
  const early = known && runsOutAt < resetsAt
  return {
    timeLeft: 1 - elapsed,
    early,
    runsOutAt,
    earlyBy: early ? resetsAt - runsOutAt : 0,
    spare: known ? Math.max(0, Math.round(100 - used / elapsed)) : null,
  }
}

/** A window's level, where one that will run out early is a warning however much is left. */
export function paceLevel(window: ProviderLimitWindow, now: number): UsageLevel {
  const level = usageLevel(window)
  return level === 'normal' && paceOf(window, now)?.early ? 'warning' : level
}

/** Of every provider's windows, the one with the least left. */
export function tightestWindow<Entry extends { limits: ProviderLimits }>(
  entries: readonly Entry[],
): { entry: Entry; window: ProviderLimitWindow } | null {
  let best: { entry: Entry; window: ProviderLimitWindow; left: number } | null = null
  for (const entry of entries) {
    for (const window of entry.limits.reading?.windows ?? []) {
      const left = remainingPercent(window)
      if (left !== null && (!best || left < best.left)) best = { entry, window, left }
    }
  }
  return best
}

/** "Weekly", "Opus", "5-hour": the name with what every row shares left out. */
export const shortWindowLabel = (label: string): string =>
  label
    .replace(/ limit$/i, '')
    .replace(/ · all models$/i, '')
    .replace(/^(?:Weekly|Quota) · /i, '')

/** The time until a reset in its largest unit: "45m", "3h", "4d". */
export function formatSpan(iso: string | null, now: number): string {
  const left = iso ? Date.parse(iso) - now : Number.NaN
  if (Number.isNaN(left)) return ''
  if (left < MINUTE) return left <= 0 ? 'now' : '1m'
  if (left < HOUR) return `${Math.round(left / MINUTE)}m`
  if (left < DAY) return `${Math.round(left / HOUR)}h`
  return `${Math.round(left / DAY)}d`
}

/** "50 minutes", "18 hours", "2 days". */
export function formatSpanWords(ms: number): string {
  const [amount, unit] =
    ms < HOUR
      ? [Math.max(1, Math.round(ms / MINUTE)), 'minute']
      : ms < 1.5 * DAY
        ? [Math.round(ms / HOUR), 'hour']
        : [Math.round(ms / DAY), 'day']
  return `${amount} ${unit}${amount === 1 ? '' : 's'}`
}

/** "today 4 PM", "tomorrow 9 AM", "Friday", and the date from a week on. */
export function formatRunOut(at: number, now: number): string {
  const date = new Date(at)
  const midnight = (value: number) => new Date(value).setHours(0, 0, 0, 0)
  const days = Math.round((midnight(at) - midnight(now)) / DAY)
  const time = date.toLocaleTimeString(undefined, { hour: 'numeric' })
  if (days === 0) return `today ${time}`
  if (days === 1) return `tomorrow ${time}`
  return days < 7
    ? date.toLocaleDateString(undefined, { weekday: 'long' })
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}
