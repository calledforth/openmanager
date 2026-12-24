import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as PopoverPrimitive from '@radix-ui/react-popover'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { ArrowsClockwiseIcon } from '@phosphor-icons/react'
import { isProviderId } from '@agentpack/contract'
import type { ProviderLimits, ProviderLimitWindow } from '@openmanager/protocol'
import {
  selectProviderCatalog,
  shallowEqualArray,
  type ProviderCatalogEntry,
} from '@openmanager/environment-client'
import {
  useConnectionState,
  useEnvironmentClient,
  useEnvironmentState,
} from '../../providers/environment-client'
import { useNow } from '../../lib/relative-time'
import { cn } from '../../lib/utils'
import {
  creditsText,
  formatPercent,
  formatResetsAt,
  formatUpdated,
  limitsStatusLine,
  remainingPercent,
  type UsageLevel,
} from '../../lib/usage-limits-view'
import {
  formatRunOut,
  formatSpan,
  formatSpanWords,
  paceLevel,
  paceOf,
  shortWindowLabel,
  tightestWindow,
} from '../../lib/usage-pace'
import { ProviderIcon } from '../providers/ProviderIcon'
import { SidebarIconButton } from '../sidebar/SidebarIconButton'

export type ProviderLimitsEntry = {
  providerId: string
  displayName: string
  limits: ProviderLimits
}

/** The capability an environment advertises when it can read limits again. */
const REFRESH_CAPABILITY = 'provider.limits.refresh'

const selectLimitsEntries = (state: Parameters<typeof selectProviderCatalog>[0]) =>
  selectProviderCatalog(state).filter(
    (entry: ProviderCatalogEntry) => entry.limits?.supported === true,
  )

/**
 * Providers that can report usage limits, as the environment last knew them,
 * and a way to ask for a fresh read. Asking is cheap: the environment keeps a
 * reading for at least a minute and runs one read per provider at a time.
 */
export function useProviderLimits(): {
  entries: ProviderLimitsEntry[]
  canRefresh: boolean
  refresh: (providerId: string, maxAgeMs?: number) => void
} {
  const client = useEnvironmentClient()
  const catalog = useEnvironmentState(selectLimitsEntries, shallowEqualArray)
  const canRefresh = useConnectionState().capabilities.includes(REFRESH_CAPABILITY)
  const entries = useMemo(
    () =>
      catalog.map((entry) => ({
        providerId: entry.id,
        displayName: entry.displayName,
        limits: entry.limits,
      })),
    [catalog],
  )
  const refresh = useCallback(
    (providerId: string, maxAgeMs?: number) => {
      if (!canRefresh) return
      // The answer is a current state the event also brings; a failure only
      // means the old reading stays, which the card already says.
      void client.commands
        .refreshProviderLimits({ providerId, ...(maxAgeMs !== undefined ? { maxAgeMs } : {}) })
        .catch(() => undefined)
    },
    [client, canRefresh],
  )
  return { entries, canRefresh, refresh }
}

/** Ask for fresh limits now and every `intervalMs` while the page is visible.
 * `maxAgeMs` lets a reading that is young enough stand. */
export function useLimitsRefresh(
  entries: readonly ProviderLimitsEntry[],
  refresh: (providerId: string, maxAgeMs?: number) => void,
  { maxAgeMs, intervalMs }: { maxAgeMs: number; intervalMs?: number },
): void {
  const ids = entries.map((entry) => entry.providerId).join('\n')
  useEffect(() => {
    if (!ids) return
    const ask = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      for (const providerId of ids.split('\n')) refresh(providerId, maxAgeMs)
    }
    ask()
    if (!intervalMs) return
    const timer = setInterval(ask, intervalMs)
    const onVisible = () => {
      if (document.visibilityState === 'visible') ask()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [ids, refresh, maxAgeMs, intervalMs])
}

const LEVEL: Record<UsageLevel, string> = {
  unknown: 'var(--basis-text-faint)',
  normal: 'color-mix(in srgb, var(--basis-text) 82%, transparent)',
  warning: 'var(--basis-status-needs)',
  critical: 'var(--basis-status-error)',
}
/** For type: a coloured level pulled toward the text colour, so it keeps its contrast. */
const inkOf = (level: UsageLevel) =>
  level === 'warning' || level === 'critical'
    ? `color-mix(in srgb, ${LEVEL[level]} 78%, var(--basis-text))`
    : 'var(--basis-text)'

const TRACK = 'color-mix(in srgb, var(--basis-text) 13%, transparent)'
const MUTED = 'text-[var(--basis-text-muted)]'
const FAINT = 'text-[var(--basis-text-faint)]'

/** The sidebar's Usage icon: a pie of what is left of whatever runs out first. */
export function UsagePie({
  window,
  now,
  size = 24,
}: {
  window: ProviderLimitWindow | null
  now: number
  size?: number
}) {
  const left = remainingPercent(window)
  const level = window ? paceLevel(window, now) : 'unknown'
  const share = Math.min(0.999, (left ?? 100) / 100)
  const turn = share * 2 * Math.PI - Math.PI / 2
  const [x, y] = [12 + 6 * Math.cos(turn), 12 + 6 * Math.sin(turn)]
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      {/* Edges on whole pixels. */}
      <circle cx="12" cy="12" r="9.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
      {share > 0 ? (
        <path
          d={`M12 12V6A6 6 0 ${share > 0.5 ? 1 : 0} 1 ${x} ${y}Z`}
          fill={level === 'warning' || level === 'critical' ? LEVEL[level] : 'currentColor'}
        />
      ) : null}
    </svg>
  )
}

/** What is left of one window, and a notch where the time left until its reset falls. */
export function UsageBar({ window, now }: { window: ProviderLimitWindow; now: number }) {
  const left = remainingPercent(window)
  const pace = paceOf(window, now)
  const time = pace ? pace.timeLeft * 100 : null
  return (
    <span
      role="meter"
      aria-label={window.label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={left === null ? undefined : Math.round(left)}
      aria-valuetext={left === null ? 'Unknown' : `${Math.round(left)}% left`}
      className="relative block min-w-0 flex-1"
    >
      <span
        className={cn(
          'block h-1.5 overflow-hidden rounded-[3px]',
          // No number from the provider is not an empty allowance: outlined, not spent.
          left === null && 'border border-dashed border-[var(--basis-border-strong)]',
        )}
        style={left === null ? undefined : { background: TRACK }}
      >
        <span
          className="block h-full transition-[width] duration-300 ease-out motion-reduce:transition-none"
          style={{ width: `${left ?? 0}%`, background: LEVEL[paceLevel(window, now)] }}
        />
      </span>
      {time !== null && left !== null ? (
        // A slit where the bar covers it, a mark where the bar falls short.
        <span
          aria-hidden
          data-usage-notch
          className="absolute -inset-y-px w-0.5"
          style={{
            left: `min(${time}%, calc(100% - 2px))`,
            background: time < left ? 'var(--basis-surface)' : 'var(--basis-text-strong)',
          }}
        />
      ) : null}
    </span>
  )
}

/**
 * What the bars add up to, in one sentence: the limit that stops you first.
 * The others show in the color of their own bars.
 */
export function UsageVerdict({
  entries,
  now,
}: {
  entries: readonly ProviderLimitsEntry[]
  now: number
}) {
  const windows = entries.flatMap((entry) =>
    (entry.limits.reading?.windows ?? []).map((window) => ({
      entry,
      window,
      pace: paceOf(window, now),
    })),
  )
  const line = 'text-ui-sm leading-[18px]'
  const out = windows.find(({ window }) => remainingPercent(window) === 0)
  if (out) {
    const resets = formatResetsAt(out.window.resetsAt, now)
    return (
      <p className={cn(line, 'text-[var(--basis-text)]')}>
        {out.entry.displayName}’s {shortWindowLabel(out.window.label)} limit is{' '}
        <span style={{ color: inkOf('critical') }}>used up</span>
        {resets ? `. ${resets}.` : '.'}
      </p>
    )
  }
  const first = windows
    .filter(({ pace }) => pace?.early)
    .sort((a, b) => a.pace!.runsOutAt - b.pace!.runsOutAt)[0]
  if (first) {
    return (
      <p className={cn(line, 'text-[var(--basis-text)]')}>
        At this pace {first.entry.displayName}’s {shortWindowLabel(first.window.label)} limit{' '}
        <span style={{ color: inkOf(paceLevel(first.window, now)) }}>
          runs out {formatRunOut(first.pace!.runsOutAt, now)}
        </span>
        , {formatSpanWords(first.pace!.earlyBy)} before it resets.
      </p>
    )
  }
  // Only where every one of them can be told: one that cannot may be the first to go.
  return windows.length > 0 && windows.every(({ pace }) => pace !== null && pace.spare !== null) ? (
    <p className={cn(line, MUTED)}>At this pace every limit lasts until it resets.</p>
  ) : null
}

/** Model by model quotas can be dozens; the card keeps to the ones closest to running out. */
const CARD_WINDOWS = 4

const cardWindows = (windows: readonly ProviderLimitWindow[]) =>
  windows.length <= CARD_WINDOWS
    ? windows
    : [...windows]
        .sort((a, b) => (remainingPercent(a) ?? 101) - (remainingPercent(b) ?? 101))
        .slice(0, CARD_WINDOWS)

/** Every account's limits at a glance, a bar each. */
export function UsageCard({
  entries,
  now,
}: {
  entries: readonly ProviderLimitsEntry[]
  now: number
}) {
  const notched = entries.some((entry) =>
    entry.limits.reading?.windows.some((window) => paceOf(window, now)),
  )
  return (
    // One grid for every provider, so their bars start at the same place.
    <div className="grid w-[376px] max-w-full grid-cols-[fit-content(7.5rem)_minmax(0,1fr)_auto_auto] gap-x-3 gap-y-3.5 p-4">
      {entries.map((entry) => {
        const windows = entry.limits.reading?.windows ?? []
        const shown = cardWindows(windows)
        const status = limitsStatusLine(entry.limits)
        return (
          <section
            key={entry.providerId}
            aria-label={entry.displayName}
            className="col-span-full grid grid-cols-subgrid items-center text-ui-sm leading-5 *:col-span-full"
          >
            <h3 className="flex items-center gap-2 pb-1 text-ui-sm font-medium text-[var(--basis-text)]">
              {isProviderId(entry.providerId) ? (
                <ProviderIcon providerId={entry.providerId} className="size-3.5" />
              ) : null}
              {entry.displayName}
            </h3>
            {shown.length > 0 ? (
              <div className="grid grid-cols-subgrid items-center">
                {shown.map((window) => (
                  <div key={window.id} className="contents">
                    <span className={cn('truncate', MUTED)} title={window.label}>
                      {shortWindowLabel(window.label)}
                    </span>
                    <UsageBar window={window} now={now} />
                    <span
                      className="text-right font-medium tabular-nums"
                      style={{ color: inkOf(paceLevel(window, now)) }}
                    >
                      {formatPercent(remainingPercent(window))}
                    </span>
                    <span className={cn('text-right tabular-nums', FAINT)}>
                      {formatSpan(window.resetsAt, now)}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
            {windows.length > shown.length ? (
              <p className={cn('text-ui-xs', FAINT)}>
                {windows.length - shown.length} more on the Usage page
              </p>
            ) : null}
            {status ? <p className={cn('text-ui-sm', MUTED)}>{status}</p> : null}
          </section>
        )
      })}
      <div className="col-span-full flex flex-col gap-1 empty:hidden">
        <UsageVerdict entries={entries} now={now} />
        {notched ? (
          <p className={cn('flex items-center gap-1.5 text-ui-xs', FAINT)}>
            <span aria-hidden className="h-2.5 w-0.5 bg-[var(--basis-text-strong)]" />
            Notch: time left until the reset
          </p>
        ) : null}
      </div>
    </div>
  )
}

/** The page: the same bars, with room for the words beside them. */
export function UsageOverview() {
  const { entries, canRefresh, refresh } = useProviderLimits()
  // Opening the page is asking to see current numbers; the environment keeps
  // anything younger than a minute rather than reading again.
  useLimitsRefresh(entries, refresh, { maxAgeMs: 60_000, intervalMs: 5 * 60_000 })
  const now = useNow(15_000)
  return (
    <UsageSections
      entries={entries}
      now={now}
      onRefresh={
        canRefresh
          ? () => {
              for (const entry of entries) refresh(entry.providerId, 0)
            }
          : undefined
      }
    />
  )
}

export function UsageSections({
  entries,
  now,
  onRefresh,
}: {
  entries: readonly ProviderLimitsEntry[]
  now: number
  onRefresh?: () => void
}) {
  const refreshing = entries.some((entry) => entry.limits.refreshing)
  return (
    <div className="mx-auto flex w-full max-w-[720px] flex-col px-6 pt-8 pb-16 max-sm:px-4">
      <header className="flex items-center gap-2 pb-3">
        <h1 className="flex-1 text-[20px] leading-7 font-medium text-[var(--basis-text-strong)]">
          Usage
        </h1>
        {onRefresh && entries.length > 0 ? (
          <button
            type="button"
            aria-label={refreshing ? 'Reading usage' : 'Read usage again'}
            title={refreshing ? 'Reading usage, up to a minute' : 'Read usage again'}
            disabled={refreshing}
            onClick={onRefresh}
            className={cn(
              'grid size-7 cursor-pointer place-items-center rounded-md outline-none hover:bg-hover hover:text-[var(--basis-text)] focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default',
              MUTED,
            )}
          >
            <ArrowsClockwiseIcon
              size={14}
              aria-hidden
              className={refreshing ? 'motion-safe:animate-spin' : undefined}
            />
          </button>
        ) : null}
      </header>
      {entries.length === 0 ? (
        <p className={cn('text-ui-md', MUTED)}>
          No provider on this environment reports usage limits.
        </p>
      ) : null}
      <div className="flex flex-col gap-9 pt-2">
        {entries.map((entry) => (
          <Account key={entry.providerId} entry={entry} now={now} />
        ))}
      </div>
    </div>
  )
}

function Account({ entry, now }: { entry: ProviderLimitsEntry; now: number }) {
  const { reading } = entry.limits
  const status = limitsStatusLine(entry.limits)
  const credits = creditsText(reading?.credits)
  const extra = reading?.extraUsage
  return (
    <section aria-label={`${entry.displayName} usage`} className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center gap-2">
        {isProviderId(entry.providerId) ? (
          <ProviderIcon providerId={entry.providerId} className="size-4" />
        ) : null}
        <h2 className="text-[15px] leading-5 font-medium text-[var(--basis-text)]">
          {entry.displayName}
        </h2>
        {reading?.plan ? <span className={cn('text-ui-md', FAINT)}>{reading.plan}</span> : null}
        <span className={cn('ml-auto text-ui-xs', FAINT)}>{formatUpdated(reading?.at, now)}</span>
      </div>
      {status ? <p className={cn('text-ui-sm', MUTED)}>{status}</p> : null}
      {reading?.windows.map((window) => {
        const left = remainingPercent(window)
        const pace = paceOf(window, now)
        const ink = { color: inkOf(paceLevel(window, now)) }
        return (
          <div key={window.id} className="flex flex-col gap-1 text-ui-sm">
            <span className="flex min-w-0 items-baseline gap-2">
              <span className={cn('min-w-0 truncate', MUTED)}>{window.label}</span>
              <span className="shrink-0 text-ui-md font-medium tabular-nums" style={ink}>
                {left === null ? 'Unknown' : left === 0 ? 'Used up' : `${formatPercent(left)} left`}
              </span>
              <span className={cn('ml-auto shrink-0', FAINT)}>
                {formatResetsAt(window.resetsAt, now)}
              </span>
            </span>
            <span className="flex py-1">
              <UsageBar window={window} now={now} />
            </span>
            {pace && left !== 0 ? (
              pace.early ? (
                <span style={ink}>
                  Runs out {formatRunOut(pace.runsOutAt, now)}, {formatSpanWords(pace.earlyBy)}{' '}
                  early
                </span>
              ) : pace.spare !== null ? (
                <span className={MUTED}>Lasts, with about {pace.spare}% to spare</span>
              ) : null
            ) : null}
          </div>
        )
      })}
      {extra ? (
        <Line label="Extra usage">
          {extra.enabled
            ? extra.usedPercent !== null
              ? `${formatPercent(Math.max(0, 100 - extra.usedPercent))} of monthly limit left`
              : 'On'
            : 'Off'}
        </Line>
      ) : null}
      {credits ? <Line label="Credits">{credits}</Line> : null}
    </section>
  )
}

function Line({ label, children }: { label: string; children: string }) {
  return (
    <p className={cn('flex justify-between gap-2 text-ui-sm', MUTED)}>
      <span>{label}</span>
      <span className="tabular-nums">{children}</span>
    </p>
  )
}

const OPEN_DELAY_MS = 80
const CLOSE_DELAY_MS = 140

/**
 * The sidebar's Usage control. Hovering (or focusing) it shows every
 * account's limits in a card; clicking opens the Usage page.
 */
export function UsageDockButton({
  onOpenPage,
  active = false,
}: {
  onOpenPage: () => void
  active?: boolean
}) {
  const { entries, refresh } = useProviderLimits()
  // A reading that is ten minutes old is fine for a glance; the Usage page
  // asks for fresher numbers itself.
  useLimitsRefresh(entries, refresh, { maxAgeMs: 10 * 60_000, intervalMs: 10 * 60_000 })
  const now = useNow(30_000)
  const tightest = tightestWindow(entries)
  const [open, setOpen] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const reduceMotion = useReducedMotion()

  const schedule = (next: boolean, delay: number) => {
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setOpen(next), delay)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  const ids = entries.map((entry) => entry.providerId).join('\n')
  useEffect(() => {
    // Opening the card is a good moment to catch up if a reading is old.
    if (open && ids) for (const id of ids.split('\n')) refresh(id, 2 * 60_000)
  }, [open, ids, refresh])

  const left = tightest ? remainingPercent(tightest.window) : null
  const label =
    tightest && left !== null
      ? `Usage: ${tightest.entry.displayName} ${tightest.window.label} ${Math.round(left)}% left`
      : 'Usage'
  const showing = open && entries.length > 0
  return (
    <PopoverPrimitive.Root open={showing} onOpenChange={setOpen} modal={false}>
      <PopoverPrimitive.Anchor asChild>
        <SidebarIconButton
          label={label}
          tip={entries.length > 0 ? null : 'Usage'}
          active={active}
          onClick={() => {
            clearTimeout(timer.current)
            setOpen(false)
            onOpenPage()
          }}
          onPointerEnter={(event) => {
            if (event.pointerType === 'mouse') schedule(true, OPEN_DELAY_MS)
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === 'mouse') schedule(false, CLOSE_DELAY_MS)
          }}
          onFocus={(event) => {
            if (event.currentTarget.matches(':focus-visible')) schedule(true, 0)
          }}
          onBlur={() => schedule(false, CLOSE_DELAY_MS)}
        >
          <UsagePie window={tightest?.window ?? null} now={now} />
        </SidebarIconButton>
      </PopoverPrimitive.Anchor>
      <AnimatePresence>
        {showing ? (
          <PopoverPrimitive.Portal forceMount>
            <PopoverPrimitive.Content
              forceMount
              asChild
              side="top"
              align="start"
              alignOffset={-42}
              sideOffset={8}
              collisionPadding={8}
              onOpenAutoFocus={(event) => event.preventDefault()}
              onCloseAutoFocus={(event) => event.preventDefault()}
              onPointerEnter={() => clearTimeout(timer.current)}
              onPointerLeave={() => schedule(false, CLOSE_DELAY_MS)}
            >
              <motion.div
                initial={reduceMotion ? false : { opacity: 0, scale: 0.98, y: 3 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={{ duration: reduceMotion ? 0 : 0.12, ease: [0.22, 1, 0.36, 1] }}
                style={{ transformOrigin: 'var(--radix-popover-content-transform-origin)' }}
                className="custom-scrollbar z-50 max-h-(--radix-popover-content-available-height) max-w-[calc(100vw-16px)] overflow-y-auto rounded-float bg-float text-left shadow-float"
              >
                <UsageCard entries={entries} now={now} />
              </motion.div>
            </PopoverPrimitive.Content>
          </PopoverPrimitive.Portal>
        ) : null}
      </AnimatePresence>
    </PopoverPrimitive.Root>
  )
}
