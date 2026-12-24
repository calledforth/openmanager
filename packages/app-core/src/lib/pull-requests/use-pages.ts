import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { isEnvironmentClientError, type EnvironmentClient } from '@openmanager/environment-client'
import type {
  PullRequestAction,
  PullRequestListItem,
  PullRequestListResult,
  PullRequestProblem,
  PullRequestView,
} from '@openmanager/protocol'
import {
  useConnectionState,
  useEnvironmentClientOptional,
} from '../../providers/environment-client'
import { useNow } from '../relative-time'
import { keyOf, readEntries, type Entry } from './query'
import { situationOf } from './standing'

/**
 * The pull request list and page as read from GitHub through the
 * environment. Nothing is stored with it: a client holds the last answer
 * while it runs, shows it at once when asked again, and reads behind it.
 */

export interface Held<T> {
  value: T | null
  /** A read is under way. */
  loading: boolean
  /** Why the last read failed; `value` is then from before it. */
  error: string | null
  /** When the last read that worked came back. */
  at: number
}

const NOTHING: Held<never> = { value: null, loading: false, error: null, at: 0 }

/** One thing read over and over, shared by whatever shows it. */
class Reading<T> {
  held: Held<T> = NOTHING
  private listeners = new Set<() => void>()
  private running: Promise<void> | null = null
  /** Goes up when something newer than any read under way was put in. */
  private turn = 0

  constructor(private readonly load: () => Promise<T>) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  get = () => this.held

  private set(next: Partial<Held<T>>) {
    this.held = { ...this.held, ...next }
    for (const listener of this.listeners) listener()
  }

  /** What an action answered with: any read begun before it is out of date. */
  put(value: T) {
    this.turn += 1
    this.running = null
    this.set({ value, loading: false, error: null, at: Date.now() })
  }

  read(): Promise<void> {
    if (this.running) return this.running
    const turn = this.turn
    this.set({ loading: true })
    const running = this.load()
      .then(
        (value) => {
          if (turn === this.turn) {
            this.set({ value, loading: false, error: null, at: Date.now() })
          }
        },
        (error: unknown) => {
          if (turn !== this.turn) return
          this.set({
            loading: false,
            error: error instanceof Error ? error.message : 'It could not be read.',
          })
        },
      )
      .finally(() => {
        if (this.running === running) this.running = null
      })
    this.running = running
    return running
  }
}

interface ViewAnswer {
  view: PullRequestView | null
  problem: PullRequestProblem | null
  /** GitHub was asked and could not be reached; `view` is from before. */
  stale: boolean
}

interface Pages {
  list: Reading<PullRequestListResult>
  views: Map<string, Reading<ViewAnswer>>
}
const byClient = new WeakMap<EnvironmentClient, Pages>()
const pagesOf = (client: EnvironmentClient): Pages => {
  let pages = byClient.get(client)
  if (!pages) {
    pages = { list: new Reading(() => client.commands.listPullRequests()), views: new Map() }
    byClient.set(client, pages)
  }
  return pages
}

/** Views kept at once: enough to step through a list and back. */
const VIEWS_MAX = 40

const viewOf = (client: EnvironmentClient, target: { repository: string; number: number }) => {
  const { views } = pagesOf(client)
  const key = keyOf(target)
  let reading = views.get(key)
  if (!reading) {
    reading = new Reading<ViewAnswer>(async () => {
      const { pullRequest, problem } = await client.commands.viewPullRequest(target)
      const before = views.get(key)?.held.value?.view ?? null
      return pullRequest
        ? { view: pullRequest, problem: null, stale: false }
        : { view: problem === 'unreachable' ? before : null, problem, stale: before !== null }
    })
    views.set(key, reading)
    const oldest = views.keys().next().value
    if (views.size > VIEWS_MAX && oldest) views.delete(oldest)
  }
  return reading
}

const subscribeToNothing = () => () => undefined
const getNothing = () => NOTHING

/**
 * Read now, unless what is held is younger than `freshMs`, and again every
 * `everyMs` while the page can be seen.
 */
function useReading<T>(
  reading: Reading<T> | null,
  watch: boolean,
  { everyMs, freshMs }: { everyMs: number; freshMs: number },
): Held<T> {
  const held = useSyncExternalStore<Held<T>>(
    reading?.subscribe ?? subscribeToNothing,
    reading?.get ?? getNothing,
    reading?.get ?? getNothing,
  )
  const { phase } = useConnectionState()
  const connected = phase === 'connected'
  useEffect(() => {
    if (!reading || !watch || !connected) return
    const seen = () => document.visibilityState !== 'hidden'
    const ask = (olderThan: number) => {
      if (seen() && Date.now() - reading.held.at >= olderThan) void reading.read()
    }
    ask(freshMs)
    const timer = setInterval(() => ask(0), everyMs)
    const onVisible = () => ask(freshMs)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [reading, watch, connected, everyMs, freshMs])
  return held
}

const NO_ITEMS: readonly PullRequestListItem[] = []

/**
 * The list costs GitHub a few points of an hourly allowance per repository,
 * which the person's own tools share, so it is not read by the second.
 */
const LIST_EVERY_MS = 2 * 60_000

export interface PullRequestList extends Held<PullRequestListResult> {
  /** False on an environment too old to list them. */
  supported: boolean
  entries: readonly Entry[]
  refresh: () => void
}

/** `watch` false shows what is held and reads nothing. */
export function usePullRequestList({ watch = true }: { watch?: boolean } = {}): PullRequestList {
  const client = useEnvironmentClientOptional()
  // Capabilities arrive with the connection.
  useConnectionState()
  const supported = client?.supports('listPullRequests') ?? false
  const reading = client && supported ? pagesOf(client).list : null
  const held = useReading(reading, watch, { everyMs: LIST_EVERY_MS, freshMs: 20_000 })
  const now = useNow(60_000)
  const items = held.value?.pullRequests ?? NO_ITEMS
  const viewer = held.value?.viewer ?? null
  const entries = useMemo(() => readEntries(items, viewer, now), [items, viewer, now])
  const refresh = useCallback(() => void reading?.read(), [reading])
  return { ...held, supported, entries, refresh }
}

/** One of the list's rows, if the list has been read and has it. */
export function useListedPullRequest(
  target: { repository: string; number: number } | null,
): PullRequestListItem | null {
  const { entries } = usePullRequestList({ watch: false })
  const key = target ? keyOf(target) : null
  return entries.find((entry) => entry.key === key)?.pr ?? null
}

const SOON_MS = 12_000
const SETTLED_MS = 45_000
/** Checks that run, a queue that moves, a merge GitHub is still working out. */
const MOVING = new Set(['running', 'queued', 'auto', 'checking'])

export interface PullRequestViewState {
  supported: boolean
  view: PullRequestView | null
  problem: PullRequestProblem | null
  loading: boolean
  error: string | null
  /** `view` is older than the last try to read it. */
  stale: boolean
  refresh: () => void
  /** Do it on GitHub. Rejects with why it was not done. */
  act: (action: PullRequestAction) => Promise<void>
}

export function usePullRequestView(
  target: { repository: string; number: number } | null,
): PullRequestViewState {
  const client = useEnvironmentClientOptional()
  useConnectionState()
  const supported = client?.supports('viewPullRequest') ?? false
  const repository = target?.repository
  const number = target?.number
  const reading = useMemo(
    () =>
      client && supported && repository && number ? viewOf(client, { repository, number }) : null,
    [client, supported, repository, number],
  )
  const view = useSyncExternalStore(
    reading?.subscribe ?? subscribeToNothing,
    () => reading?.held.value?.view ?? null,
    () => null,
  )
  const moving = view !== null && MOVING.has(situationOf(view))
  const held = useReading(reading, true, {
    everyMs: moving ? SOON_MS : SETTLED_MS,
    freshMs: 5_000,
  })
  const refresh = useCallback(() => void reading?.read(), [reading])
  const act = useCallback(
    async (action: PullRequestAction) => {
      if (!client || !reading || !repository || !number) return
      const after = await client.commands.actOnPullRequest({ repository, number, action })
      if (after) reading.put({ view: after, problem: null, stale: false })
      void reading.read()
      void pagesOf(client).list.read()
    },
    [client, reading, repository, number],
  )
  return {
    supported,
    view,
    problem: held.value?.problem ?? null,
    loading: held.loading,
    error: held.error,
    stale: (held.value?.stale ?? false) || (held.error !== null && view !== null),
    refresh,
    act,
  }
}

/** Why an action was not done, in GitHub's words where it said. */
export const actionError = (error: unknown): string =>
  isEnvironmentClientError(error) || error instanceof Error
    ? error.message
    : 'GitHub did not do it.'
