import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  environmentSocketUrl,
  routeSearchOrder,
  type StoredEnvironment,
} from '@openmanager/environment-client/connection'
import { useConnection } from '../providers/connection-provider'
import { combineYears, type WrappedYear } from './combine'
import type { WrappedAnswer } from './types'

export type MachineStatus = 'ready' | 'loading' | 'offline' | 'outdated' | 'denied' | 'failed'

const POLL_MS = 1_500
const REQUEST_TIMEOUT_MS = 20_000

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    })
  })

type Reading = { status: MachineStatus; answer?: WrappedAnswer }

/** Asks one route until the machine has read its year. Null when nothing answered there. */
async function readRoute(
  endpoint: string,
  credential: string,
  signal: AbortSignal,
): Promise<Reading | null> {
  // The socket lives at `<endpoint>/ws`, whatever path prefix a tunnel put in front of it.
  const url = new URL('wrapped', environmentSocketUrl(endpoint))
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  // A server without this route refuses the browser's preflight, which reads as silence here.
  // Its health check still answers.
  const isUp = () =>
    fetch(new URL('health', url), {
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    }).then(
      ({ ok }) => ok,
      () => false,
    )
  while (!signal.aborted) {
    let response: Response
    try {
      response = await fetch(url, {
        headers: { authorization: `Bearer ${credential}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      })
    } catch {
      return (await isUp()) ? { status: 'outdated' } : null
    }
    if (response.status === 404) return { status: 'outdated' }
    if (response.status === 401 || response.status === 403) return { status: 'denied' }
    // A gateway whose server is not running.
    if (response.status >= 502) return null
    if (!response.ok) return { status: 'failed' }
    const body = (await response.json().catch(() => null)) as
      ({ status: 'ready' } & WrappedAnswer) | { status: 'reading' } | null
    if (body?.status === 'ready') return { status: 'ready', answer: body }
    if (body?.status !== 'reading') return { status: 'failed' }
    await wait(POLL_MS, signal)
  }
  return null
}

async function readMachine(
  environment: StoredEnvironment,
  first: string | null | undefined,
  signal: AbortSignal,
): Promise<Reading> {
  const endpoints = new Set([
    ...(first ? [first] : []),
    ...routeSearchOrder(environment).map(({ endpoint }) => endpoint),
  ])
  for (const endpoint of endpoints) {
    const reading = await readRoute(endpoint, environment.credential, signal)
    if (reading) return reading
  }
  return { status: 'offline' }
}

export type WrappedView = {
  readonly machines: ReadonlyArray<{
    readonly id: string
    readonly label: string
    readonly status: MachineStatus
  }>
  /** Everything the ready machines know, as one year; null while none is ready. */
  readonly year: WrappedYear | null
  readonly isLoading: boolean
  readonly retry: () => void
}

/** Reads the year of every saved environment, once, when the page opens. */
export function useWrapped(): WrappedView {
  const { environments, selectedId, inUseEndpoint } = useConnection()
  const [readings, setReadings] = useState<Readonly<Record<string, Reading>>>({})
  const [attempt, setAttempt] = useState(0)
  const latest = useRef({ environments, selectedId, inUseEndpoint, readings })
  useEffect(() => {
    latest.current = { environments, selectedId, inUseEndpoint, readings }
  })
  const ids = environments.map(({ environmentId }) => environmentId).join('\n')

  useEffect(() => {
    const abort = new AbortController()
    const now = latest.current
    for (const environment of now.environments) {
      const { environmentId } = environment
      if (now.readings[environmentId]?.status === 'ready') continue
      const tell = (reading: Reading) => {
        if (!abort.signal.aborted) {
          setReadings((known) => ({ ...known, [environmentId]: reading }))
        }
      }
      tell({ status: 'loading' })
      const first = environmentId === now.selectedId ? now.inUseEndpoint : null
      void readMachine(environment, first, abort.signal).then(tell, () =>
        tell({ status: 'failed' }),
      )
    }
    return () => abort.abort()
  }, [ids, attempt])

  const year = useMemo(() => {
    const years = environments.flatMap(({ environmentId, label, platform }) => {
      const answer = readings[environmentId]?.answer
      if (!answer) return []
      const kind = platform === 'windows' || platform === 'macos' ? 'laptop' : 'server'
      return [{ id: environmentId, label, kind, answer } as const]
    })
    return years.length === 0
      ? null
      : combineYears(years, Intl.DateTimeFormat().resolvedOptions().timeZone)
  }, [environments, readings])

  const machines = environments.map(({ environmentId, label }) => ({
    id: environmentId,
    label,
    status: readings[environmentId]?.status ?? ('loading' as const),
  }))
  return {
    machines,
    year,
    isLoading: machines.some(({ status }) => status === 'loading'),
    retry: useCallback(() => setAttempt((count) => count + 1), []),
  }
}
