import type { ModelListing, ProviderId, ProviderSessionInfo } from '@agentpack/contract'
import {
  deriveProviderUiStatus,
  summarizeProviderHealth,
  type ProviderHealth,
} from '@openmanager/shared/contracts/provider-health'
import { describe, expect, it, vi } from 'vitest'
import type { ProbeResult, ProbeRuntime, ProbeRuntimeFactory } from '../session/ProbeRuntime.js'
import type { SessionRuntimeExit } from '../session/lifecycle.js'
import { SpawnTimeoutError } from '../session/ChildProcessLifecycle.js'
import { CodexRpcTimeoutError } from '../session/codex/CodexRpcPeer.js'
import { RpcTimeoutError } from '../session/timeout.js'
import {
  AuthRequiredError,
  ProviderVersionUnsupportedError,
  SessionUnknownError,
} from './errors.js'
import { ProviderHealthMonitor, type ProviderRuntimeCensus } from './ProviderHealthMonitor.js'

const HEALTHY: ProbeResult = {
  agentInfo: { name: 'cursor-agent', version: '2026.07.23' },
  authMethods: [],
  authenticated: true,
  sessionListAdvertised: true,
  loadSessionAdvertised: true,
}

const CATALOG: ModelListing = {
  availableModels: [{ id: 'composer-2.5', displayName: 'Composer 2.5' }],
}

class FakeProbe implements ProbeRuntime {
  disposed = 0
  /** How many times this process was asked for the catalog. */
  listed = 0
  constructor(
    readonly providerId: ProviderId,
    readonly cwd: string,
    private readonly answer: () => Promise<ProbeResult>,
    private readonly catalog: () => Promise<ModelListing>,
  ) {}
  probe(): Promise<ProbeResult> {
    return this.answer()
  }
  listSessions(): Promise<ProviderSessionInfo[]> {
    throw new Error('a health probe never lists sessions')
  }
  listModels(): Promise<ModelListing> {
    this.listed += 1
    // As the real probe does: disposing it ends a read still in flight.
    return Promise.race([this.catalog(), this.gone])
  }
  async dispose(): Promise<void> {
    this.disposed += 1
    this.leave(new Error('the probe was disposed'))
  }
  private leave: (error: Error) => void = () => undefined
  private readonly gone = (() => {
    const gone = new Promise<never>((_resolve, reject) => {
      this.leave = reject
    })
    // Most probes are disposed with no read in flight to hear about it.
    gone.catch(() => undefined)
    return gone
  })()
}

class FakeProbeFactory implements ProbeRuntimeFactory {
  readonly created: FakeProbe[] = []
  /** Per-provider answer; defaults to a healthy Cursor handshake. */
  readonly answers = new Map<ProviderId, () => Promise<ProbeResult>>()
  /** Per-provider catalog; defaults to a provider that cannot say. */
  readonly catalogs = new Map<ProviderId, () => Promise<ModelListing>>()

  create(providerId: ProviderId, cwd: string): ProbeRuntime {
    const answer = this.answers.get(providerId) ?? (async () => HEALTHY)
    const catalog = this.catalogs.get(providerId) ?? (async () => ({}))
    const probe = new FakeProbe(providerId, cwd, answer, catalog)
    this.created.push(probe)
    return probe
  }
  countFor(providerId: ProviderId): number {
    return this.created.filter((probe) => probe.providerId === providerId).length
  }
  listedFor(providerId: ProviderId): number {
    return this.created
      .filter((probe) => probe.providerId === providerId)
      .reduce((total, probe) => total + probe.listed, 0)
  }
}

const NOTHING_RUNNING: ProviderRuntimeCensus = {
  liveProcesses: 0,
  readyProcesses: 0,
  activeTurns: 0,
}

function build(
  options: {
    census?: Partial<Record<ProviderId, ProviderRuntimeCensus>>
    probeTimeoutMs?: number
    catalogTimeoutMs?: number
    /** Present-but-undefined means "no workspace is known yet". */
    cwd?: string | undefined
    parallel?: readonly ProviderId[]
    providerIds?: readonly ProviderId[]
  } = {},
) {
  // Read on every probe, so a test can make a directory known later on.
  const directory = { value: 'cwd' in options ? options.cwd : 'C:/workspace' }
  const log = vi.fn()
  const probes = new FakeProbeFactory()
  const census: Partial<Record<ProviderId, ProviderRuntimeCensus>> = options.census ?? {}
  const scheduled: Array<{ run: () => void; ms: number }> = []
  // Advances a second per read, so ordering between observations is
  // well-defined without depending on the wall clock.
  const clock = { value: 1_000_000_000 }
  const now = (): number => (clock.value += 1_000)
  const monitor = new ProviderHealthMonitor({
    providerIds: options.providerIds ?? ['cursor', 'opencode'],
    probes,
    ...(options.parallel
      ? { probeInParallel: (providerId: ProviderId) => options.parallel!.includes(providerId) }
      : {}),
    census: (providerId) => census[providerId] ?? NOTHING_RUNNING,
    probeCwd: () => directory.value,
    host: { log },
    now,
    schedule: (run, ms) => {
      scheduled.push({ run, ms })
      return { cancel: () => undefined }
    },
    ...(options.probeTimeoutMs !== undefined ? { probeTimeoutMs: options.probeTimeoutMs } : {}),
    ...(options.catalogTimeoutMs !== undefined
      ? { catalogTimeoutMs: options.catalogTimeoutMs }
      : {}),
  })
  /** UI status read against the same clock the monitor stamps with. */
  const ui = (providerId: ProviderId): string =>
    deriveProviderUiStatus(monitor.report(providerId), clock.value)
  return { monitor, probes, census, scheduled, ui, clock, directory, log }
}

function unexpectedExit(): SessionRuntimeExit {
  return {
    expected: false,
    exitCode: 1,
    signal: null,
    forced: false,
    at: new Date().toISOString(),
  }
}

describe('ProviderHealthMonitor axes', () => {
  it('starts with nothing known rather than nothing wrong', () => {
    const { monitor, ui } = build()
    const health = monitor.health('cursor')
    expect(health.install.state).toBe('unknown')
    expect(health.auth.state).toBe('unknown')
    expect(health.runtime.state).toBe('never_started')
    expect(health.lastProbe).toBeNull()
    expect(ui('cursor')).toBe('unknown')
  })

  it('records install, auth and probe axes from one successful probe', async () => {
    const { monitor, ui } = build()
    await monitor.refresh('cursor', 'user')
    const health = monitor.health('cursor')
    expect(health.install).toMatchObject({ state: 'installed', version: '2026.07.23' })
    expect(health.auth.state).toBe('authenticated')
    expect(health.lastProbe?.outcome).toBe('ok')
    // Installed and signed in with no session open is ready, not "stopped" —
    // this is the launch-time case that used to render as "Unavailable".
    expect(health.runtime.state).toBe('never_started')
    expect(summarizeProviderHealth(health)).toBe('ready')
    expect(ui('cursor')).toBe('ready')
  })

  it('reports a missing binary without claiming anything about auth', async () => {
    const { monitor, probes, ui } = build()
    probes.answers.set('cursor', async () => {
      throw Object.assign(new Error('spawn cursor-agent ENOENT'), { code: 'ENOENT' })
    })
    await monitor.refresh('cursor', 'user')
    const health = monitor.health('cursor')
    expect(health.install.state).toBe('missing')
    // A binary that never ran cannot have told us anything about credentials.
    expect(health.auth.state).toBe('unknown')
    expect(ui('cursor')).toBe('binary_missing')
  })

  it('separates "the CLI is broken" from "the CLI is not installed"', async () => {
    const { monitor, probes, ui } = build()
    probes.answers.set('cursor', async () => {
      throw new Error('cursor exited during startup (code 1, signal none)')
    })
    await monitor.refresh('cursor', 'user')
    expect(monitor.health('cursor').install.state).toBe('unusable')
    expect(ui('cursor')).toBe('failed')
  })

  it('reports an auth refusal as installed-but-unauthenticated, with the login hint', async () => {
    const { monitor, probes, ui } = build()
    probes.answers.set('cursor', async () => {
      throw new AuthRequiredError('cursor', 'not signed in', 'Sign in to Cursor and retry.')
    })
    await monitor.refresh('cursor', 'user')
    const health = monitor.health('cursor')
    expect(health.install.state).toBe('installed')
    expect(health.auth).toMatchObject({
      state: 'unauthenticated',
      loginHint: 'Sign in to Cursor and retry.',
    })
    expect(ui('cursor')).toBe('auth_required')
  })

  it('leaves every axis unknown when a probe times out, and kills its process', async () => {
    const { monitor, probes } = build({ probeTimeoutMs: 10 })
    probes.answers.set('cursor', () => new Promise<ProbeResult>(() => undefined))
    await monitor.refresh('cursor', 'user')
    const health = monitor.health('cursor')
    expect(health.lastProbe?.outcome).toBe('timeout')
    expect(health.install.state).toBe('unknown')
    expect(health.auth.state).toBe('unknown')
    expect(probes.created[0]?.disposed).toBe(1)
    // A hung CLI must not wedge the loop: the next provider still gets probed.
    await monitor.refresh('opencode', 'user')
    expect(monitor.health('opencode').lastProbe?.outcome).toBe('ok')
  })

  it('takes the model catalog from a session response instead of spending a probe on it', () => {
    const { monitor, probes } = build()
    monitor.observeModels('cursor', {
      availableModels: [{ id: 'composer-2.5', displayName: 'Composer 2.5' }],
    })
    expect(monitor.health('cursor').models.models).toEqual([
      { id: 'composer-2.5', displayName: 'Composer 2.5' },
    ])
    expect(monitor.health('cursor').models.refreshedAt).not.toBeNull()
    expect(probes.created).toHaveLength(0)
  })

  it('never claims a version advisory it has no registry for', async () => {
    const { monitor } = build()
    await monitor.refresh('cursor', 'user')
    expect(monitor.health('cursor').update.state).toBe('unknown')
  })
})

describe('ProviderHealthMonitor versions and accounts', () => {
  it('takes the version advisory and account label a probe could read', async () => {
    const { monitor, probes } = build({ providerIds: ['cursor', 'opencode', 'codex'] })
    probes.answers.set('codex', async () => ({
      ...HEALTHY,
      accountLabel: 'user@example.com',
      update: { state: 'behind', latestVersion: '0.170.0', minimumVersion: '0.160.0' },
    }))
    await monitor.refresh('codex', 'user')
    const health = monitor.health('codex')
    expect(health.auth).toEqual({ state: 'authenticated', accountLabel: 'user@example.com' })
    expect(health.update).toMatchObject({ state: 'behind', latestVersion: '0.170.0' })
    // Runs, with a notice: a warning still lets a session start.
    expect(summarizeProviderHealth(health)).toBe('warning')
  })

  it('reports a CLI too old to run as unusable, with an unsupported advisory', async () => {
    const { monitor, probes } = build({ providerIds: ['cursor', 'opencode', 'codex'] })
    probes.answers.set('codex', async () => {
      throw new ProviderVersionUnsupportedError('Codex 0.150.0 is too old.', '0.150.0', '0.160.0')
    })
    await monitor.refresh('codex', 'user')
    const health = monitor.health('codex')
    expect(health.install).toMatchObject({ state: 'unusable', version: '0.150.0' })
    expect(health.update).toMatchObject({ state: 'unsupported', minimumVersion: '0.160.0' })
    expect(health.lastProbe?.outcome).toBe('failed')
  })

  // Review: an advisory about a version outlived the binary it described.
  it('drops the version advisory once the CLI is gone', async () => {
    const { monitor, probes } = build({ providerIds: ['cursor', 'opencode', 'codex'] })
    probes.answers.set('codex', async () => {
      throw new ProviderVersionUnsupportedError('Codex 0.150.0 is too old.', '0.150.0', '0.160.0')
    })
    await monitor.refresh('codex', 'user')
    expect(monitor.health('codex').update.state).toBe('unsupported')
    probes.answers.set('codex', async () => {
      throw Object.assign(new Error('codex not found'), { code: 'ENOENT' })
    })
    await monitor.refresh('codex', 'user')
    expect(monitor.health('codex').install.state).toBe('missing')
    expect(monitor.health('codex').update).toEqual({ state: 'unknown' })
  })

  it('shows a service process beside the sessions, never as one', () => {
    const { monitor, census } = build({ providerIds: ['cursor', 'opencode', 'codex'] })
    census.codex = { liveProcesses: 0, readyProcesses: 0, activeTurns: 0, serviceProcesses: 1 }
    const runtime = monitor.health('codex').runtime
    expect(runtime).toMatchObject({ state: 'never_started', liveProcesses: 0, serviceProcesses: 1 })
  })
})

describe('ProviderHealthMonitor runtime rollup', () => {
  it('stops reading healthy once the process is gone', async () => {
    const { monitor, census, ui } = build()
    census.cursor = { liveProcesses: 1, readyProcesses: 1, activeTurns: 0 }
    await monitor.refresh('cursor', 'user')
    monitor.observeRuntimeStarted('cursor')
    expect(monitor.health('cursor').runtime.state).toBe('running')
    expect(ui('cursor')).toBe('ready')

    // The registry drops the entry in the same tick the child dies.
    census.cursor = NOTHING_RUNNING
    monitor.observeRuntimeExit('cursor', 'thread-1', unexpectedExit())

    const health = monitor.health('cursor')
    expect(health.runtime.state).toBe('failed')
    expect(health.runtime.liveProcesses).toBe(0)
    expect(health.runtime.lastUnexpectedExit).toMatchObject({ threadId: 'thread-1', exitCode: 1 })
    expect(summarizeProviderHealth(health)).toBe('error')
    expect(ui('cursor')).toBe('failed')
  })

  it('keeps a sign-in observed while an older probe was running', async () => {
    const { monitor, probes } = build()
    let answer!: (result: ProbeResult) => void
    probes.answers.set(
      'cursor',
      () =>
        new Promise<ProbeResult>((resolve) => {
          answer = resolve
        }),
    )
    const before = monitor.refresh('cursor', 'interval')
    await new Promise((resolve) => setTimeout(resolve, 5))
    monitor.observeAuthenticated('cursor', 'oauth-personal')
    // The user's refresh joins the probe already running.
    const joined = monitor.refresh('cursor', 'user')
    expect(probes.countFor('cursor')).toBe(1)
    answer({ ...HEALTHY, authenticated: false, authError: 'not signed in' })
    await before
    await joined
    const health = monitor.health('cursor')
    expect(health.auth.state).toBe('authenticated')
    expect(health.runtime.state).not.toBe('failed')
    expect(health.install.state).toBe('installed')

    // A probe that starts after the sign-in is believed again.
    probes.answers.set('cursor', async () => ({
      ...HEALTHY,
      authenticated: false,
      authError: 'revoked',
    }))
    await monitor.refresh('cursor', 'user')
    expect(monitor.health('cursor').auth.state).toBe('unauthenticated')
  })

  it('keeps a sign-out observed while an older probe was running', async () => {
    const { monitor, probes } = build()
    let answer!: (result: ProbeResult) => void
    probes.answers.set(
      'cursor',
      () =>
        new Promise<ProbeResult>((resolve) => {
          answer = resolve
        }),
    )
    const before = monitor.refresh('cursor', 'interval')
    await new Promise((resolve) => setTimeout(resolve, 5))
    monitor.observeAuthRequired('cursor', 'signed out')
    answer(HEALTHY)
    await before
    expect(monitor.health('cursor').auth.state).toBe('unauthenticated')
  })

  it('clears a "not signed in" failure when a sign-in is observed, and only that', () => {
    const { monitor } = build()
    // A session ran, then the next one found the sign-in gone (or it was
    // signed out on purpose).
    monitor.observeRuntimeExit('cursor', 'thread-0', { ...unexpectedExit(), expected: true })
    monitor.observeAuthRequired('cursor', 'not signed in')
    expect(monitor.health('cursor').runtime.state).toBe('failed')

    monitor.observeAuthenticated('cursor', 'oauth-personal')
    const health = monitor.health('cursor')
    expect(health.auth.state).toBe('authenticated')
    expect(health.runtime.state).not.toBe('failed')
    expect(health.runtime.failure).toBeUndefined()

    // A crash is not answered by a sign-in.
    monitor.observeRuntimeExit('cursor', 'thread-1', unexpectedExit())
    monitor.observeAuthenticated('cursor', 'oauth-personal')
    expect(monitor.health('cursor').runtime.state).toBe('failed')
  })

  it('does not mark the whole provider dead when one of several sessions exits', async () => {
    const { monitor, census, ui } = build()
    census.cursor = { liveProcesses: 3, readyProcesses: 3, activeTurns: 1 }
    await monitor.refresh('cursor', 'user')
    monitor.observeRuntimeStarted('cursor')

    census.cursor = { liveProcesses: 2, readyProcesses: 2, activeTurns: 1 }
    monitor.observeRuntimeExit('cursor', 'thread-3', unexpectedExit())

    const health = monitor.health('cursor')
    expect(health.runtime.state).toBe('degraded')
    expect(health.runtime.liveProcesses).toBe(2)
    expect(health.runtime.activeTurns).toBe(1)
    expect(ui('cursor')).toBe('degraded')
  })

  it('tells "never started" apart from "failed to start"', () => {
    const { monitor } = build()
    expect(monitor.health('cursor').runtime.state).toBe('never_started')
    monitor.observeRuntimeStartFailed('cursor', 'spawn cursor-agent ENOENT')
    expect(monitor.health('cursor').runtime.state).toBe('failed')
  })

  it.each([
    ['a spawn that ran out of time', new SpawnTimeoutError('cursor', 15_000)],
    ['an initialize that ran out of time', new RpcTimeoutError('cursor', 'initialize', 20_000)],
    ['a Codex request that ran out of time', new CodexRpcTimeoutError('thread/start', 30_000)],
    ['a thread whose stored session is gone', new SessionUnknownError('cursor', 'session-1')],
  ])('does not count %s against the provider', async (_label, error) => {
    const { monitor, census, log } = build()
    census.cursor = { liveProcesses: 1, readyProcesses: 1, activeTurns: 0 }
    await monitor.refresh('cursor', 'user')
    monitor.observeRuntimeStarted('cursor')

    monitor.observeRuntimeStartFailed('cursor', error)

    const health = monitor.health('cursor')
    expect(health.runtime.state).toBe('running')
    expect(health.runtime.failure).toBeUndefined()
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        message: 'Session start failed; not counted against provider health',
      }),
    )
  })

  it('still counts a start that failed for a reason other than time', () => {
    const { monitor } = build()
    monitor.observeRuntimeStartFailed('cursor', new Error('cursor exited during startup (code 1, signal none)'))
    const health = monitor.health('cursor')
    expect(health.runtime.state).toBe('failed')
    expect(health.runtime.failure).toMatchObject({
      kind: 'start_failed',
      message: 'cursor exited during startup (code 1, signal none)',
    })
  })

  it('says why it is failing, and stops saying so once it is not', () => {
    const { monitor, census, log } = build()
    monitor.observeRuntimeStarted('cursor')
    monitor.observeRuntimeExit('cursor', 'thread-1', {
      ...unexpectedExit(),
      exitCode: null,
      signal: 'SIGKILL',
    })

    expect(monitor.health('cursor').runtime.failure).toMatchObject({
      kind: 'crash',
      exitCode: null,
      signal: 'SIGKILL',
      threadId: 'thread-1',
    })
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        message: 'Provider marked unhealthy',
        data: expect.objectContaining({ providerId: 'cursor', kind: 'crash', signal: 'SIGKILL' }),
      }),
    )

    census.cursor = { liveProcesses: 1, readyProcesses: 1, activeTurns: 0 }
    monitor.observeRuntimeStarted('cursor')
    expect(monitor.health('cursor').runtime.failure).toBeUndefined()
  })

  it('names a probe that timed out, and reports the newest failure', async () => {
    const { monitor, probes } = build({ probeTimeoutMs: 5 })
    probes.answers.set('cursor', () => new Promise<ProbeResult>(() => undefined))
    await monitor.refresh('cursor', 'user')
    expect(monitor.health('cursor').runtime.failure).toMatchObject({ kind: 'probe_timeout' })

    monitor.observeRuntimeStartFailed('cursor', new Error('boom'))
    expect(monitor.health('cursor').runtime.failure).toMatchObject({
      kind: 'start_failed',
      message: 'boom',
    })
  })

  it('treats an exit somebody asked for as stopped, not failed', () => {
    const { monitor } = build()
    monitor.observeRuntimeStarted('cursor')
    monitor.observeRuntimeExit('cursor', 'thread-1', {
      expected: true,
      reason: 'disposed',
      exitCode: 0,
      signal: 'SIGTERM',
      forced: false,
      at: new Date().toISOString(),
    })
    expect(monitor.health('cursor').runtime.state).toBe('stopped')
  })

  it('lets a later successful start clear an earlier crash', () => {
    const { monitor, census } = build()
    monitor.observeRuntimeStarted('cursor')
    monitor.observeRuntimeExit('cursor', 'thread-1', unexpectedExit())
    expect(monitor.health('cursor').runtime.state).toBe('failed')

    census.cursor = { liveProcesses: 1, readyProcesses: 1, activeTurns: 0 }
    monitor.observeRuntimeStarted('cursor')
    expect(monitor.health('cursor').runtime.state).toBe('running')
  })
})

describe('ProviderHealthMonitor refresh policy', () => {
  it('joins concurrent triggers instead of stacking probes', async () => {
    const { monitor, probes } = build()
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    probes.answers.set('cursor', async () => {
      await gate
      return HEALTHY
    })

    const first = monitor.refresh('cursor', 'user')
    const second = monitor.refresh('cursor', 'user')
    const third = monitor.refresh('cursor', 'interval')
    expect(monitor.report('cursor').refreshing).toBe(true)
    release?.()
    await Promise.all([first, second, third])
    expect(probes.countFor('cursor')).toBe(1)
  })

  it('never holds two CLI processes at once', async () => {
    const { monitor, probes } = build()
    let live = 0
    let peak = 0
    const slow = async (): Promise<ProbeResult> => {
      live += 1
      peak = Math.max(peak, live)
      await new Promise<void>((resolve) => setTimeout(resolve, 5))
      live -= 1
      return HEALTHY
    }
    probes.answers.set('cursor', slow)
    probes.answers.set('opencode', slow)

    await Promise.all([monitor.refresh('cursor', 'user'), monitor.refresh('opencode', 'user')])
    expect(peak).toBe(1)
    expect(probes.created).toHaveLength(2)
  })

  it('runs a provider whose probe asks a kept process beside the queue', async () => {
    const { monitor, probes } = build({ parallel: ['codex'], providerIds: ['cursor', 'opencode', 'codex'] })
    let releaseCursor: () => void = () => undefined
    probes.answers.set(
      'cursor',
      () => new Promise<ProbeResult>((resolve) => (releaseCursor = () => resolve(HEALTHY))),
    )
    const cursor = monitor.refresh('cursor', 'user')
    // Codex answers while Cursor's slow CLI still holds the queue.
    await monitor.refresh('codex', 'user')
    expect(monitor.health('codex').lastProbe?.outcome).toBe('ok')
    expect(monitor.health('cursor').lastProbe).toBeNull()
    releaseCursor()
    await cursor
    await monitor.drain()
    expect(monitor.health('cursor').lastProbe?.outcome).toBe('ok')
  })

  it('derives from a live session instead of spawning a probe on the timer', async () => {
    const { monitor, probes, census } = build()
    census.cursor = { liveProcesses: 1, readyProcesses: 1, activeTurns: 0 }
    await monitor.refresh('cursor', 'user')
    monitor.observeRuntimeStarted('cursor')
    expect(probes.countFor('cursor')).toBe(1)

    const before = monitor.health('cursor').lastProbe
    await monitor.refresh('cursor', 'interval')
    const after = monitor.health('cursor').lastProbe
    expect(probes.countFor('cursor')).toBe(1)
    expect(after?.message).toMatch(/no probe was spawned/)
    expect(after?.at).not.toBe(before?.at)
  })

  it('still probes on an explicit user retry, even with a live session', async () => {
    const { monitor, probes, census } = build()
    census.cursor = { liveProcesses: 1, readyProcesses: 1, activeTurns: 0 }
    await monitor.refresh('cursor', 'user')
    expect(probes.countFor('cursor')).toBe(1)
    await monitor.refresh('cursor', 'user')
    expect(probes.countFor('cursor')).toBe(2)
  })

  it('declines to probe rather than guess a directory', async () => {
    const { monitor, probes } = build({ cwd: undefined })
    await monitor.refresh('cursor', 'user')
    expect(probes.created).toHaveLength(0)
    expect(monitor.health('cursor').install.state).toBe('unknown')
  })

  it('probes what it had to skip as soon as a directory is known', async () => {
    const { monitor, probes, directory } = build({ cwd: undefined })
    monitor.start()
    expect(probes.created).toHaveLength(0)

    directory.value = 'C:/workspace'
    monitor.retrySkipped()
    await vi.waitFor(() => {
      expect(probes.created.map((probe) => probe.providerId)).toEqual(['cursor', 'opencode'])
      expect(monitor.report('opencode').refreshing).toBe(false)
    })
    expect(probes.created[0]?.cwd).toBe('C:/workspace')
    expect(monitor.health('cursor').lastProbe?.outcome).toBe('ok')

    // Nothing is left waiting, so a second announcement spawns nothing.
    monitor.retrySkipped()
    await monitor.drain()
    expect(probes.created).toHaveLength(2)
    monitor.stop()
  })

  it('leaves the retry to the boot sweep when it has not started yet', async () => {
    const { monitor, probes, directory } = build({ cwd: undefined })
    await monitor.refresh('cursor', 'interval')
    directory.value = 'C:/workspace'
    monitor.retrySkipped()
    await monitor.drain()
    expect(probes.created).toHaveLength(0)
  })

  it('does not retry a provider somebody else probed in the meantime', async () => {
    const { monitor, probes, directory } = build({ cwd: undefined })
    monitor.start()
    // The bootstrap found a directory of its own for Cursor and probed it.
    monitor.beginProbe('cursor').ok(HEALTHY)

    directory.value = 'C:/workspace'
    monitor.retrySkipped()
    await vi.waitFor(() => expect(monitor.report('opencode').refreshing).toBe(false))
    expect(probes.created.map((probe) => probe.providerId)).toEqual(['opencode'])
    monitor.stop()
  })

  it('lets go of the probe in hand when it is stopped', async () => {
    const { monitor, probes } = build()
    probes.answers.set('cursor', () => new Promise<ProbeResult>(() => undefined))
    void monitor.refresh('cursor', 'user')
    await vi.waitFor(() => expect(probes.created).toHaveLength(1))

    monitor.stop()
    expect(probes.created[0]?.disposed).toBeGreaterThan(0)
  })

  it('probes every provider on boot and re-probes on the interval', async () => {
    const { monitor, probes, scheduled } = build()
    monitor.start()
    await vi.waitFor(() => {
      expect(probes.created).toHaveLength(2)
      expect(monitor.report('cursor').refreshing).toBe(false)
      expect(monitor.report('opencode').refreshing).toBe(false)
    })
    expect(scheduled[0]?.ms).toBe(5 * 60 * 1000)

    scheduled[0]?.run()
    await vi.waitFor(() => expect(probes.created).toHaveLength(4))
    monitor.stop()
  })

  it('does not spawn its own probe while the bootstrap is running one', async () => {
    const { monitor, probes } = build()
    const recorder = monitor.beginProbe('cursor')
    expect(monitor.report('cursor').refreshing).toBe(true)
    await monitor.refresh('cursor', 'interval')
    expect(probes.created).toHaveLength(0)

    recorder.ok(HEALTHY)
    expect(monitor.report('cursor').refreshing).toBe(false)
    expect(monitor.health('cursor').install.state).toBe('installed')
    expect(monitor.health('cursor').lastProbe?.outcome).toBe('ok')
  })

  it('publishes every change to subscribers', async () => {
    const { monitor } = build()
    const seen: string[] = []
    monitor.onChange((providerId, report) =>
      seen.push(`${providerId}:${report.health.install.state}:${report.refreshing}`),
    )
    await monitor.refresh('cursor', 'user')
    expect(seen[0]).toBe('cursor:unknown:true')
    expect(seen.at(-1)).toBe('cursor:installed:false')
  })
})

describe('ProviderHealthMonitor model catalog', () => {
  it('asks the probe in hand for the catalog of a provider nobody has used', async () => {
    const { monitor, probes } = build()
    probes.catalogs.set('cursor', async () => CATALOG)
    await monitor.refresh('cursor', 'boot')

    expect(probes.created).toHaveLength(1)
    expect(probes.created[0]?.listed).toBe(1)
    expect(probes.created[0]?.disposed).toBe(1)
    expect(monitor.health('cursor').models.models).toEqual([
      { id: 'composer-2.5', displayName: 'Composer 2.5' },
    ])
  })

  it('takes a catalog the handshake carried without asking again', async () => {
    const { monitor, probes } = build()
    probes.answers.set('cursor', async () => ({ ...HEALTHY, models: CATALOG }))
    await monitor.refresh('cursor', 'boot')

    expect(probes.listedFor('cursor')).toBe(0)
    expect(monitor.health('cursor').models.models).toHaveLength(1)
  })

  it('does not ask again until the catalog is old', async () => {
    const { monitor, probes, clock } = build()
    probes.catalogs.set('cursor', async () => CATALOG)
    await monitor.refresh('cursor', 'boot')
    await monitor.refresh('cursor', 'interval')
    expect(probes.countFor('cursor')).toBe(2)
    expect(probes.listedFor('cursor')).toBe(1)

    clock.value += 30 * 60 * 1000
    await monitor.refresh('cursor', 'interval')
    expect(probes.listedFor('cursor')).toBe(2)
  })

  it('is kept current by a session, so a provider in use is never asked', async () => {
    const { monitor, probes } = build()
    monitor.observeModels('cursor', CATALOG)
    await monitor.refresh('cursor', 'user')
    expect(probes.countFor('cursor')).toBe(1)
    expect(probes.listedFor('cursor')).toBe(0)
  })

  it('does not ask a provider that is not signed in', async () => {
    const { monitor, probes } = build()
    probes.answers.set('opencode', async () => ({
      ...HEALTHY,
      authenticated: false,
      authError: 'no credentials',
    }))
    await monitor.refresh('opencode', 'boot')
    expect(probes.listedFor('opencode')).toBe(0)
    expect(monitor.health('opencode').lastProbe?.outcome).toBe('degraded')
  })

  it('keeps the health answer when the catalog cannot be read', async () => {
    const { monitor, probes, log } = build()
    probes.catalogs.set('cursor', async () => {
      throw new Error('list_available_models is not a method')
    })
    await monitor.refresh('cursor', 'boot')

    const health = monitor.health('cursor')
    expect(health.lastProbe?.outcome).toBe('ok')
    expect(health.auth.state).toBe('authenticated')
    expect(health.models).toEqual({ models: [], refreshedAt: null })
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        message: 'Could not read the model catalog on the health probe',
      }),
    )
    // Nothing was stamped, so the next probe asks again.
    probes.catalogs.set('cursor', async () => CATALOG)
    await monitor.refresh('cursor', 'interval')
    expect(monitor.health('cursor').models.models).toHaveLength(1)
  })

  it('reads an empty answer as "could not say" and keeps what it had', async () => {
    const { monitor, probes, clock } = build()
    probes.catalogs.set('cursor', async () => CATALOG)
    await monitor.refresh('cursor', 'boot')
    const before = monitor.health('cursor').models

    clock.value += 30 * 60 * 1000
    probes.catalogs.set('cursor', async () => ({}))
    await monitor.refresh('cursor', 'interval')
    expect(monitor.health('cursor').models).toEqual(before)
  })

  it('gives up on a catalog that never answers without wedging the queue', async () => {
    const { monitor, probes } = build({ catalogTimeoutMs: 10 })
    probes.catalogs.set('cursor', () => new Promise<ModelListing>(() => undefined))
    await monitor.refresh('cursor', 'boot')
    expect(monitor.health('cursor').lastProbe?.outcome).toBe('ok')
    expect(probes.created[0]?.disposed).toBe(1)

    await monitor.refresh('opencode', 'boot')
    expect(monitor.health('opencode').lastProbe?.outcome).toBe('ok')
  })

  it('ends a catalog read still in flight when it is stopped', async () => {
    const { monitor, probes, log } = build()
    probes.catalogs.set('cursor', () => new Promise<ModelListing>(() => undefined))
    const refreshing = monitor.refresh('cursor', 'boot')
    await vi.waitFor(() => expect(probes.listedFor('cursor')).toBe(1))

    monitor.stop()
    await refreshing
    await monitor.drain()
    expect(probes.created[0]?.disposed).toBeGreaterThan(0)
    expect(monitor.health('cursor').models.models).toHaveLength(0)
    // Being stopped is not a provider failing to list its models.
    expect(log).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'warn' }))
  })

  it('re-reads the catalog of a provider whose session has stayed open', async () => {
    const { monitor, probes, census, clock } = build()
    census.cursor = { liveProcesses: 1, readyProcesses: 1, activeTurns: 0 }
    await monitor.refresh('cursor', 'user')
    monitor.observeRuntimeStarted('cursor')
    // What the session listed when it opened.
    monitor.observeModels('cursor', CATALOG)
    expect(probes.countFor('cursor')).toBe(1)

    // While that listing is current, the live session answers for everything.
    await monitor.refresh('cursor', 'interval')
    expect(probes.countFor('cursor')).toBe(1)

    // Once it has aged the session cannot say what is offered now.
    clock.value += 30 * 60 * 1000
    probes.catalogs.set('cursor', async () => ({
      availableModels: [...CATALOG.availableModels!, { id: 'gpt-5.4', displayName: 'GPT-5.4' }],
    }))
    await monitor.refresh('cursor', 'interval')
    expect(probes.countFor('cursor')).toBe(2)
    expect(monitor.health('cursor').models.models.map((model) => model.id)).toEqual([
      'composer-2.5',
      'gpt-5.4',
    ])

    await monitor.refresh('cursor', 'interval')
    expect(probes.countFor('cursor')).toBe(2)
  })

  it('does not spend a probe every interval on a catalog that cannot be read', async () => {
    const { monitor, probes, census, clock } = build()
    census.cursor = { liveProcesses: 1, readyProcesses: 1, activeTurns: 0 }
    await monitor.refresh('cursor', 'user')
    monitor.observeRuntimeStarted('cursor')
    expect(probes.listedFor('cursor')).toBe(1)

    // Nothing was listed, but it was asked a moment ago.
    await monitor.refresh('cursor', 'interval')
    await monitor.refresh('cursor', 'interval')
    expect(probes.countFor('cursor')).toBe(1)

    clock.value += 30 * 60 * 1000
    await monitor.refresh('cursor', 'interval')
    expect(probes.countFor('cursor')).toBe(2)
  })

  it('says the provider is healthy before it spends time on the catalog', async () => {
    const { monitor, probes } = build()
    const seen: string[] = []
    let release: (() => void) | undefined
    probes.catalogs.set(
      'cursor',
      () =>
        new Promise<ModelListing>((resolve) => {
          release = () => resolve(CATALOG)
        }),
    )
    monitor.onChange((_providerId, report) => seen.push(report.health.install.state))
    const refreshing = monitor.refresh('cursor', 'boot')
    await vi.waitFor(() => expect(release).toBeDefined())
    expect(seen).toContain('installed')
    expect(monitor.health('cursor').models.models).toHaveLength(0)

    release?.()
    await refreshing
    expect(monitor.health('cursor').models.models).toHaveLength(1)
  })
})

describe('ProviderHealthMonitor boot cache', () => {
  const CACHED: ProviderHealth = {
    install: { state: 'installed', version: '2026.07.01' },
    auth: { state: 'authenticated' },
    // The cache writer strips liveness; assert the monitor rebuilds the
    // runtime axis from the live census whatever it is handed.
    runtime: { state: 'running', liveProcesses: 4, activeTurns: 2 },
    models: { models: [{ id: 'composer-2.5', displayName: 'Composer 2.5' }], refreshedAt: null },
    lastProbe: { outcome: 'ok', at: new Date(0).toISOString(), durationMs: 800 },
    update: { state: 'unknown' },
  }

  it('renders the previous run without claiming a live process', () => {
    const { monitor } = build()
    monitor.hydrate({ cursor: CACHED })
    const health = monitor.health('cursor')
    expect(health.install.version).toBe('2026.07.01')
    expect(health.models.models).toHaveLength(1)
    expect(health.runtime.state).toBe('never_started')
    expect(health.runtime.liveProcesses).toBe(0)
  })

  it('shows a restored snapshot as being checked, not as current truth', () => {
    const { monitor, ui } = build()
    monitor.hydrate({ cursor: CACHED })
    // The 1970 probe is far outside the staleness window.
    expect(ui('cursor')).toBe('unknown')
    monitor.beginProbe('cursor')
    expect(ui('cursor')).toBe('probing')
  })

  it('is superseded by the first fresh probe', async () => {
    const { monitor, ui } = build()
    monitor.hydrate({ cursor: CACHED })
    await monitor.refresh('cursor', 'boot')
    expect(monitor.health('cursor').install.version).toBe('2026.07.23')
    expect(ui('cursor')).toBe('ready')
  })
})
