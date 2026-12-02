import type { ModelListing, ProviderId } from '@agentpack/contract'
import {
  UNPROBED_PROVIDER_HEALTH,
  type ProviderAuthHealth,
  type ProviderExitInfo,
  type ProviderFailureInfo,
  type ProviderHealth,
  type ProviderHealthReport,
  type ProviderInstallHealth,
  type ProviderModelSummary,
  type ProviderProbe,
  type ProviderRuntimeHealth,
  type ProviderRuntimeState,
  type ProviderUpdateAdvisory,
} from '@openmanager/shared/contracts/provider-health'
import type { ProbeResult, ProbeRuntime, ProbeRuntimeFactory } from '../session/ProbeRuntime.js'
import type { SessionRuntimeExit } from '../session/lifecycle.js'
import { withTimeout } from '../session/timeout.js'
import { AuthRequiredError, ProviderVersionUnsupportedError } from './errors.js'
import { startFailureIsProviderWide } from './start-failure.js'
import type { HostDeps } from '../host.js'

/** Re-probe cadence. Matches the reference architecture's 5 minutes: long
 * enough that the ~141 MB of a throwaway CLI process is not a standing cost,
 * short enough that a snapshot is never more than one interval behind. */
export const PROVIDER_HEALTH_REFRESH_INTERVAL_MS = 5 * 60 * 1000

/** Whole-probe budget: spawn + `initialize` + `authenticate`. Cursor's
 * measured cold path is 2.2s + 2.2s + 4.5s ≈ 9s, so 30s is roughly 3x
 * headroom. A probe that blows this is reported as `'timeout'` and its
 * process is killed; the loop is never wedged by one hung CLI. */
export const PROVIDER_HEALTH_PROBE_TIMEOUT_MS = 30_000

/** How long a model catalog is trusted before a probe asks for it again. A
 * catalog changes when the provider ships a model or the account changes
 * plan, neither of which is a five-minute event, and asking costs more than
 * the handshake does. A session stamps the catalog when it starts, so a
 * provider whose sessions come and go is rarely asked; one whose session
 * stays open is asked once the catalog that session listed has aged out. */
export const PROVIDER_CATALOG_REFRESH_INTERVAL_MS = 30 * 60 * 1000

/** Budget for reading the catalog, separate from the handshake's: the probe
 * has already answered the health question by the time this starts, and a
 * provider slow to list its models is still a healthy one. */
export const PROVIDER_CATALOG_TIMEOUT_MS = 30_000

/** What the monitor needs to know about live session runtimes. Counted from
 * the registry at read time, never cached: the registry drops an entry in the
 * same tick its process dies, so these numbers cannot describe a dead
 * process. This is the read side of the latch bug's fix. */
export type ProviderRuntimeCensus = {
  /** Child processes alive right now, in any phase before `'exited'`. */
  liveProcesses: number
  /** Of those, ones that completed `start()` and hold an ACP session. */
  readyProcesses: number
  /** Runtimes with a prompt in flight. */
  activeTurns: number
  /** Provider-level helper processes alive right now (Codex's service
   * process). Never a session: not in `liveProcesses`, not under the session
   * cap, and no evidence that a session works. */
  serviceProcesses?: number
}

export type ProviderHealthMonitorDeps = {
  providerIds: readonly ProviderId[]
  probes: ProbeRuntimeFactory
  /** Live-runtime rollup for one provider, read fresh on every use. */
  census: (providerId: ProviderId) => ProviderRuntimeCensus
  /** Where a throwaway probe should be spawned. `undefined` means we have no
   * real directory yet, and the monitor declines to probe rather than guess —
   * the axes stay `'unknown'`, which is the honest reading. */
  probeCwd: (providerId: ProviderId) => string | undefined
  host: Pick<HostDeps, 'log'>
  refreshIntervalMs?: number
  probeTimeoutMs?: number
  catalogRefreshIntervalMs?: number
  catalogTimeoutMs?: number
  /** Injected in tests so probe timestamps and staleness are deterministic. */
  now?: () => number
  /** Injected in tests to avoid a real interval timer. */
  schedule?: (run: () => void, ms: number) => { cancel: () => void }
  /** Providers whose probe may run beside others instead of waiting for the
   * one-slot queue, asked at the moment of each refresh. The queue exists so
   * two CLIs never spawn at once; a probe that asks a process already running
   * (Codex's service process, while it is up) costs no such spawn, so it
   * need not wait behind one. */
  probeInParallel?: (providerId: ProviderId) => boolean
}

/** Handle for a probe the monitor did not run itself. Exactly one of the two
 * methods must be called; the second call is ignored. */
export type ProviderProbeRecorder = {
  ok: (result: ProbeResult) => void
  failed: (error: unknown) => void
}

export type ProviderHealthRefreshReason =
  | 'boot'
  | 'interval'
  /** The user pressed Retry, or `agent:ensure` ran. Always probes. */
  | 'user'

type ProviderRecord = {
  install: ProviderInstallHealth
  auth: ProviderAuthHealth
  models: { models: readonly ProviderModelSummary[]; refreshedAt: string | null }
  /** When a probe last tried to read the catalog, whether or not it could.
   * Not part of the snapshot: it only decides whether a provider with a live
   * session is worth a probe of its own. */
  catalogAskedAt: number | null
  lastProbe: ProviderProbe | null
  update: ProviderUpdateAdvisory
  /** Sequence number of the newest observation saying this provider works: a
   * successful probe, or a session runtime that reached `ready`. Deliberately
   * a counter and not a timestamp — `Date.now()` has millisecond resolution,
   * and a process that crashes in the same millisecond it started would
   * otherwise compare as "no failure since the last success". */
  healthySeq: number
  /** Sequence number of the newest observation saying it does not: an
   * unexpected process exit, a start failure, or a failed probe. */
  unhealthySeq: number
  lastUnexpectedExit: ProviderExitInfo | undefined
  /** The observation behind the newest `unhealthySeq`: what to tell somebody
   * who was refused because of it. */
  lastFailure: ProviderFailureInfo | undefined
  runtimeMessage: string | undefined
  startedEver: boolean
  /** Sequence number of the newest direct word on the sign-in
   * (`observeAuthenticated`, `observeAuthRequired`). A probe that started
   * before it leaves `auth` alone: its answer is older than the sign-in or
   * sign-out that just happened. */
  authSeq: number
}

function emptyRecord(): ProviderRecord {
  return {
    install: { ...UNPROBED_PROVIDER_HEALTH.install },
    auth: { ...UNPROBED_PROVIDER_HEALTH.auth },
    models: { models: [], refreshedAt: null },
    catalogAskedAt: null,
    lastProbe: null,
    update: { state: 'unknown' },
    healthySeq: 0,
    unhealthySeq: 0,
    lastUnexpectedExit: undefined,
    lastFailure: undefined,
    runtimeMessage: undefined,
    startedEver: false,
    authSeq: 0,
  }
}

/** Provider health as a continuously-refreshed snapshot with an age.
 *
 * Three sources feed it, in decreasing order of cost:
 *
 *  1. **Live runtimes, for free.** Every wire response a session runtime gets
 *     is an observation of the same CLI a probe would spawn. A runtime that
 *     reached `ready` proves the binary exists, runs, and authenticated; its
 *     `session/new` response carries the model catalog. `observeInitialized`,
 *     `observeAuthenticated` and friends record those.
 *  2. **The registry census, for free.** Live process and active turn counts,
 *     read at snapshot time.
 *  3. **A throwaway probe, at ~141 MB and several seconds.** Only when 1 and 2
 *     cannot answer, or when the user explicitly asked. While it is up, and
 *     only when the catalog is missing or old, the same process is asked for
 *     the provider's models: a provider nobody has run a session on has no
 *     other way to say what it offers.
 *
 * Probes are serialised globally by a one-slot queue: two providers never
 * spawn CLIs at the same time, and a second request for a provider already
 * being probed joins the in-flight probe instead of stacking another. A
 * provider whose probe asks a process that is already running
 * (`probeInParallel`) runs beside the queue, so it neither waits behind a
 * slow CLI nor holds one up. */
export class ProviderHealthMonitor {
  private readonly records = new Map<ProviderId, ProviderRecord>()
  private readonly inFlight = new Map<ProviderId, Promise<ProviderHealth>>()
  /** Adopted probes still open, per provider (see `beginProbe`).
   *
   * A set of *providers* was not enough: with two adopted probes open at once
   * — concurrent startup and a Retry, which is not rare — the first to settle
   * removed the provider's marker and the second found nothing to remove and
   * discarded its own result. A failure arriving after a success therefore
   * vanished and health went on reporting the older, better answer. Identity
   * per recorder makes every observation count exactly once. */
  private readonly external = new Map<ProviderId, Set<object>>()
  private readonly listeners = new Set<
    (providerId: ProviderId, report: ProviderHealthReport) => void
  >()
  private readonly refreshIntervalMs: number
  private readonly probeTimeoutMs: number
  private readonly catalogRefreshIntervalMs: number
  private readonly catalogTimeoutMs: number
  private readonly now: () => number
  private readonly schedule: (run: () => void, ms: number) => { cancel: () => void }
  private timer: { cancel: () => void } | undefined
  /** The one-slot probe queue. Never two CLI processes at once. */
  private queue: Promise<void> = Promise.resolve()
  /** Strictly increasing, so two observations are always ordered. */
  private sequence = 0
  private stopped = false
  /** The probes this monitor is holding right now. The queue has one slot,
   * so there is at most one queued probe here, beside any that run in
   * parallel (`probeInParallel`). */
  private readonly active = new Set<ProbeRuntime>()
  /** Probes running outside the queue, so `drain()` can wait for them. */
  private readonly unqueued = new Set<Promise<unknown>>()
  /** Providers whose last refresh was declined for want of a directory. A
   * host that learns its first workspace after boot would otherwise leave
   * them unprobed until the next interval, and a host that never feeds the
   * runtime a directory per provider would leave them unprobed for good. */
  private readonly awaitingCwd = new Set<ProviderId>()

  constructor(private readonly deps: ProviderHealthMonitorDeps) {
    this.refreshIntervalMs = deps.refreshIntervalMs ?? PROVIDER_HEALTH_REFRESH_INTERVAL_MS
    this.probeTimeoutMs = deps.probeTimeoutMs ?? PROVIDER_HEALTH_PROBE_TIMEOUT_MS
    this.catalogRefreshIntervalMs =
      deps.catalogRefreshIntervalMs ?? PROVIDER_CATALOG_REFRESH_INTERVAL_MS
    this.catalogTimeoutMs = deps.catalogTimeoutMs ?? PROVIDER_CATALOG_TIMEOUT_MS
    this.now = deps.now ?? (() => Date.now())
    this.schedule =
      deps.schedule ??
      ((run, ms) => {
        const timer = setInterval(run, ms)
        timer.unref?.()
        return { cancel: () => clearInterval(timer) }
      })
    for (const providerId of deps.providerIds) this.records.set(providerId, emptyRecord())
  }

  // ------------------------------------------------------------------ reading

  health(providerId: ProviderId): ProviderHealth {
    const record = this.records.get(providerId)
    if (!record) return UNPROBED_PROVIDER_HEALTH
    return {
      install: record.install,
      auth: record.auth,
      runtime: this.runtimeHealth(providerId, record),
      models: record.models,
      lastProbe: record.lastProbe,
      // Only a probe that can read its CLI's version against what this app
      // supports fills this in (Codex). For the rest no version registry is
      // consulted, so `'unknown'` is the only honest value.
      update: record.update,
    }
  }

  report(providerId: ProviderId): ProviderHealthReport {
    return {
      health: this.health(providerId),
      refreshing: this.inFlight.has(providerId) || this.external.has(providerId),
    }
  }

  reports(): Partial<Record<ProviderId, ProviderHealthReport>> {
    const all: Partial<Record<ProviderId, ProviderHealthReport>> = {}
    for (const providerId of this.records.keys()) all[providerId] = this.report(providerId)
    return all
  }

  onChange(listener: (providerId: ProviderId, report: ProviderHealthReport) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private runtimeHealth(providerId: ProviderId, record: ProviderRecord): ProviderRuntimeHealth {
    const census = this.deps.census(providerId)
    return {
      state: runtimeState(census, record),
      liveProcesses: census.liveProcesses,
      activeTurns: census.activeTurns,
      ...(census.serviceProcesses ? { serviceProcesses: census.serviceProcesses } : {}),
      ...(record.lastUnexpectedExit ? { lastUnexpectedExit: record.lastUnexpectedExit } : {}),
      ...(record.runtimeMessage ? { message: record.runtimeMessage } : {}),
      ...(failing(record) && record.lastFailure ? { failure: record.lastFailure } : {}),
    }
  }

  // ------------------------------------------------------------- observations

  /** Restore the previous run's snapshot so boot renders known state instead
   * of "unavailable" for the ~10s the first probe takes. Everything restored
   * is past tense — the runtime axis is rebuilt from the live census, which
   * at boot is empty — so a cached snapshot can never claim a live process. */
  hydrate(cached: Partial<Record<ProviderId, ProviderHealth>>): void {
    for (const [providerId, health] of Object.entries(cached)) {
      const record = this.records.get(providerId as ProviderId)
      if (!record || !health) continue
      record.install = health.install
      record.auth = health.auth
      record.models = health.models
      record.lastProbe = health.lastProbe
      record.update = health.update
      // A restored probe does not count as a live observation: it cannot
      // clear an exit this process has not seen, and it must not suppress the
      // boot refresh. Staleness is judged from `lastProbe.at` alone.
    }
  }

  /** The `initialize` response of any process for this provider, live session
   * or probe. It proves the binary exists and speaks ACP. */
  observeInitialized(providerId: ProviderId, agentVersion: string | undefined): void {
    const record = this.records.get(providerId)
    if (!record) return
    record.install = {
      state: 'installed',
      ...(record.install.command ? { command: record.install.command } : {}),
      ...(agentVersion ? { version: agentVersion } : {}),
    }
    this.publish(providerId)
  }

  observeAuthenticated(
    providerId: ProviderId,
    methodId: string | undefined,
    accountLabel?: string,
  ): void {
    const record = this.records.get(providerId)
    if (!record) return
    record.auth = {
      state: 'authenticated',
      ...(methodId ? { methodId } : {}),
      ...(accountLabel ? { accountLabel } : {}),
    }
    record.authSeq = this.tick()
    // A sign-in answers the failure "not signed in" was: without this the
    // provider stays refused as unhealthy until a probe happens to succeed,
    // which needs a known probe directory and can be minutes away. Any other
    // failure (a crash, a start that failed) is not answered by a sign-in.
    if (failing(record) && record.lastFailure?.kind === 'auth') record.healthySeq = this.tick()
    this.publish(providerId)
  }

  observeAuthRequired(providerId: ProviderId, message: string, loginHint?: string): void {
    const record = this.records.get(providerId)
    if (!record) return
    record.auth = {
      state: 'unauthenticated',
      message,
      ...(loginHint ? { loginHint } : {}),
    }
    record.authSeq = this.tick()
    this.markFailing(providerId, record, { kind: 'auth', message })
    this.publish(providerId)
  }

  /** A `session/new` or `session/load` response carries the whole catalog for
   * free, and stamps it fresh. A probe only asks once that stamp has aged:
   * `catalogDue` finds a catalog a session has just listed current. */
  observeModels(providerId: ProviderId, models: ModelListing | undefined): void {
    const record = this.records.get(providerId)
    if (!record) return
    const available = models?.availableModels
    if (!available || available.length === 0) return
    record.models = {
      models: available.map((model) => ({
        id: model.id,
        displayName: model.displayName,
        ...(model.description ? { description: model.description } : {}),
      })),
      refreshedAt: new Date(this.now()).toISOString(),
    }
    this.publish(providerId)
  }

  /** A session runtime completed `start()`: spawn, handshake, auth and
   * `session/new` all succeeded just now. Strong enough to clear an earlier
   * crash — this is a fresh observation, not an assumption. */
  observeRuntimeStarted(providerId: ProviderId): void {
    const record = this.records.get(providerId)
    if (!record) return
    record.startedEver = true
    record.healthySeq = this.tick()
    record.runtimeMessage = undefined
    this.publish(providerId)
  }

  /** A session runtime's `start()` threw.
   *
   * Only a failure that says something about the provider counts against it.
   * A start that ran out of time (a machine swapping or throttled under many
   * worktrees takes longer than the budget to spawn a CLI) and a thread whose
   * stored session the agent no longer knows are both about *this* start, not
   * the provider: counting them refused every other thread's create, open and
   * send until the next probe, up to five minutes later. Those are logged, and
   * left out of health. */
  observeRuntimeStartFailed(providerId: ProviderId, error: unknown): void {
    const record = this.records.get(providerId)
    if (!record) return
    const detail = message(error)
    if (!startFailureIsProviderWide(error)) {
      this.deps.host.log({
        scope: 'agent-runtime',
        level: 'warn',
        message: 'Session start failed; not counted against provider health',
        data: { providerId, error: detail },
      })
      return
    }
    record.startedEver = true
    record.runtimeMessage = detail
    this.markFailing(providerId, record, { kind: 'start_failed', message: detail })
    this.publish(providerId)
  }

  /** One session's process died. It moves the *provider* to `'failed'` only
   * when no other runtime survives — the regression this replaces marked the
   * whole provider stopped whenever any single session exited. */
  observeRuntimeExit(providerId: ProviderId, threadId: string, exit: SessionRuntimeExit): void {
    const record = this.records.get(providerId)
    if (!record) return
    record.startedEver = true
    if (exit.expected) {
      record.runtimeMessage = undefined
      this.publish(providerId)
      return
    }
    record.lastUnexpectedExit = {
      at: exit.at,
      exitCode: exit.exitCode,
      signal: exit.signal,
      threadId,
    }
    record.runtimeMessage = `Session process exited unexpectedly (code ${exit.exitCode ?? 'null'}, signal ${exit.signal ?? 'none'})`
    this.markFailing(
      providerId,
      record,
      {
        kind: 'crash',
        message: record.runtimeMessage,
        exitCode: exit.exitCode,
        signal: exit.signal,
        threadId,
      },
      exit.at,
    )
    this.publish(providerId)
  }

  /** Adopt a probe somebody else is running in a throwaway process.
   *
   * `AgentHost.ensureProvider` runs one, because it also needs the lifecycle
   * events the monitor's silent probe deliberately does not emit. Without
   * this the two would spawn a CLI each, and the monitor's snapshot would
   * still read "never probed" straight after a successful bootstrap. While an
   * adopted probe is open the provider reads as `refreshing`, and the monitor
   * declines to start a second one. */
  beginProbe(providerId: ProviderId): ProviderProbeRecorder {
    const record = this.records.get(providerId)
    const startedAt = this.now()
    const startedSeq = this.sequence
    if (!record) return { ok: () => undefined, failed: () => undefined }
    // Identity, so this recorder settles once and no other recorder's
    // settlement can silence it. The provider reads as `refreshing` until the
    // last adopted probe closes.
    const token = {}
    // Whoever runs this probe found a directory to run it in.
    this.awaitingCwd.delete(providerId)
    const open = this.external.get(providerId) ?? new Set<object>()
    open.add(token)
    this.external.set(providerId, open)
    this.publish(providerId)
    const settle = (apply: () => void): void => {
      const current = this.external.get(providerId)
      // Only this recorder's own second call is ignored; a *different*
      // recorder's result is always applied, whichever order they land in.
      // Later observations win because `apply` stamps a fresh sequence number.
      if (!current?.delete(token)) return
      if (current.size === 0) this.external.delete(providerId)
      apply()
      this.publish(providerId)
    }
    return {
      ok: (result) =>
        settle(() => this.applyProbeResult(providerId, record, result, startedAt, startedSeq)),
      failed: (error) =>
        settle(() => this.applyProbeFailure(providerId, record, error, startedAt, startedSeq)),
    }
  }

  // ---------------------------------------------------------------- refreshing

  /** Start the boot refresh and the interval. Idempotent. */
  start(): void {
    if (this.timer || this.stopped) return
    this.timer = this.schedule(() => {
      for (const providerId of this.records.keys()) void this.refresh(providerId, 'interval')
    }, this.refreshIntervalMs)
    for (const providerId of this.records.keys()) void this.refresh(providerId, 'boot')
  }

  /** Stop refreshing, and let go of the probe process in hand.
   *
   * A host can stop moments after it started, with the boot sweep's first CLI
   * still mid-handshake. Left alone that process would run out its whole
   * budget behind a monitor nobody is listening to, and hold the host open
   * while it did. Disposing the probe ends everything it started, a catalog
   * read through the provider's CLI included. */
  stop(): void {
    this.stopped = true
    this.timer?.cancel()
    this.timer = undefined
    this.listeners.clear()
    this.awaitingCwd.clear()
    for (const probe of this.active) void probe.dispose().catch(() => undefined)
  }

  /** Resolves once no probe is running or queued. After `stop()` that is the
   * moment every CLI this monitor spawned is gone: a probe leaves the queue
   * only after its own `dispose()` has resolved. */
  async drain(): Promise<void> {
    await Promise.all([this.queue, ...this.unqueued])
  }

  /** Bring one provider's snapshot up to date.
   *
   * `'user'` always spends a probe: the user asked, and the answer they want
   * is a fresh one. `'boot'` and `'interval'` skip the spawn when a live
   * runtime already proves the same facts — spawning ~141 MB every 5 minutes
   * to re-learn what an active session demonstrates is pure waste.
   *
   * What a live runtime cannot prove is what the provider offers *now*: it
   * listed its models once, when its session opened. So the shortcut holds
   * only while that catalog is current, and a session that stays open costs
   * one probe per catalog interval instead of none. */
  refresh(providerId: ProviderId, reason: ProviderHealthRefreshReason): Promise<ProviderHealth> {
    const record = this.records.get(providerId)
    if (!record) return Promise.resolve(UNPROBED_PROVIDER_HEALTH)
    // Joining an in-flight probe is what stops concurrent triggers stacking.
    const active = this.inFlight.get(providerId)
    if (active) return active
    // Somebody else already has a CLI up for this provider; a second one would
    // answer the same question at another ~141 MB.
    if (this.external.has(providerId)) return Promise.resolve(this.health(providerId))

    if (
      reason !== 'user' &&
      this.derivableFromLiveRuntime(providerId, record) &&
      !this.catalogWorthAProbe(record)
    ) {
      record.lastProbe = {
        outcome: 'ok',
        at: new Date(this.now()).toISOString(),
        durationMs: 0,
        message: 'Derived from a live session process; no probe was spawned.',
      }
      record.healthySeq = this.tick()
      this.publish(providerId)
      return Promise.resolve(this.health(providerId))
    }

    const cwd = this.deps.probeCwd(providerId)
    if (cwd === undefined) {
      // No real directory to spawn in. Report nothing rather than guess.
      this.awaitingCwd.add(providerId)
      this.deps.host.log({
        scope: 'agent-runtime',
        level: 'info',
        message: 'Skipped health probe: no workspace directory is known yet',
        data: { providerId, reason },
      })
      return Promise.resolve(this.health(providerId))
    }

    this.awaitingCwd.delete(providerId)
    const work = () => this.probe(providerId, record, cwd)
    const run = (this.deps.probeInParallel?.(providerId) ? this.unqueuedRun(work) : this.enqueue(work)).finally(() => {
      if (this.inFlight.get(providerId) === run) this.inFlight.delete(providerId)
      this.publish(providerId)
    })
    this.inFlight.set(providerId, run)
    this.publish(providerId)
    return run
  }

  /** A directory has become known. Every provider whose refresh was declined
   * for want of one is refreshed now instead of at the next interval.
   *
   * A no-op before `start()`: the boot sweep has not run yet and will ask for
   * the directory itself. A provider somebody else is already probing is left
   * alone by `refresh`, so the host that announces a directory and bootstraps
   * a provider in the same breath still spawns one CLI for it, not two. */
  retrySkipped(): void {
    if (!this.timer || this.stopped) return
    for (const providerId of [...this.awaitingCwd]) void this.refresh(providerId, 'boot')
  }

  /** A runtime in `ready` has already done everything a probe would do, in
   * this same CLI, more recently than any snapshot — and it is alive right
   * now. Deriving from it is an observation, not an optimistic assumption.
   * A runtime that is merely `starting` proves nothing yet. */
  private derivableFromLiveRuntime(providerId: ProviderId, record: ProviderRecord): boolean {
    if (this.deps.census(providerId).readyProcesses === 0) return false
    return record.install.state === 'installed' && record.auth.state === 'authenticated'
  }

  /** Beside the queue, tracked so `drain()` still waits for it. */
  private unqueuedRun<T>(work: () => Promise<T>): Promise<T> {
    const run = work()
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    this.unqueued.add(settled)
    void settled.then(() => this.unqueued.delete(settled))
    return run
  }

  /** One slot, so two providers never hold CLI processes at the same time. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async probe(
    providerId: ProviderId,
    record: ProviderRecord,
    cwd: string,
  ): Promise<ProviderHealth> {
    if (this.stopped) return this.health(providerId)
    const startedAt = this.now()
    const startedSeq = this.sequence
    let runtime: ProbeRuntime | undefined
    try {
      runtime = this.deps.probes.create(providerId, cwd)
    } catch (error) {
      // No such provider config. Not a health fact about a binary.
      this.settleProbe(record, 'failed', startedAt, message(error))
      this.publish(providerId)
      return this.health(providerId)
    }

    this.active.add(runtime)
    try {
      const result = await withTimeout(
        // The provider's cheaper check where it has one (a CLI whose ACP
        // server costs too much to start every few minutes).
        runtime.check ? runtime.check() : runtime.probe(),
        this.probeTimeoutMs,
        () => new ProbeTimeoutError(providerId, this.probeTimeoutMs),
      )
      this.applyProbeResult(providerId, record, result, startedAt, startedSeq)
      // Health is answered; say so before spending more time on the catalog.
      this.publish(providerId)
      await this.refreshCatalog(providerId, record, runtime, cwd, result)
    } catch (error) {
      this.applyProbeFailure(providerId, record, error, startedAt, startedSeq)
    } finally {
      this.active.delete(runtime)
      await runtime.dispose().catch((error: unknown) => {
        this.deps.host.log({
          scope: 'agent-runtime',
          level: 'warn',
          message: 'Health probe process did not shut down cleanly',
          data: { providerId, error: message(error) },
        })
      })
    }
    this.publish(providerId)
    return this.health(providerId)
  }

  /** Ask the probe in hand for the provider's models, when nobody else has
   * said recently.
   *
   * Never allowed to change the health answer: the handshake already gave it,
   * and a provider that cannot list its models can still run a session. A
   * failure is logged and the catalog is left as it was, stamp included, so
   * the next probe asks again. */
  private async refreshCatalog(
    providerId: ProviderId,
    record: ProviderRecord,
    runtime: ProbeRuntime,
    cwd: string,
    result: ProbeResult,
  ): Promise<void> {
    if (this.stopped || !result.authenticated) return
    // Some providers answer at the handshake, at no extra cost.
    if (result.models?.availableModels?.length) {
      this.observeModels(providerId, result.models)
      return
    }
    if (!this.catalogDue(record)) return
    record.catalogAskedAt = this.now()
    try {
      const listing = await withTimeout(
        runtime.listModels(cwd),
        this.catalogTimeoutMs,
        () => new Error(`${providerId} did not list its models within ${this.catalogTimeoutMs}ms`),
      )
      if (!this.stopped) this.observeModels(providerId, listing)
    } catch (error) {
      if (this.stopped) return
      this.deps.host.log({
        scope: 'agent-runtime',
        level: 'warn',
        message: 'Could not read the model catalog on the health probe',
        data: { providerId, error: message(error) },
      })
    }
  }

  /** Whether the catalog alone justifies spawning a probe nothing else
   * calls for. Stricter than `catalogDue`: a provider that could not list its
   * models a moment ago is asked again by the next probe that runs anyway,
   * but is not given a process every five minutes to keep failing in. */
  private catalogWorthAProbe(record: ProviderRecord): boolean {
    if (!this.catalogDue(record)) return false
    if (record.catalogAskedAt === null) return true
    const sinceAsked = this.now() - record.catalogAskedAt
    return sinceAsked < 0 || sinceAsked >= this.catalogRefreshIntervalMs
  }

  private catalogDue(record: ProviderRecord): boolean {
    const { models, refreshedAt } = record.models
    if (models.length === 0 || refreshedAt === null) return true
    const age = this.now() - Date.parse(refreshedAt)
    // A stamp from the future is a clock that moved, not a fresh catalog.
    return !Number.isFinite(age) || age < 0 || age >= this.catalogRefreshIntervalMs
  }

  /** A completed handshake. `authenticated: false` only reaches here for
   * providers whose config tolerates an auth failure; it is a real answer
   * ("the CLI works, the credentials do not"), so it is `'degraded'`, not a
   * probe failure. */
  private applyProbeResult(
    providerId: ProviderId,
    record: ProviderRecord,
    result: ProbeResult,
    startedAt: number,
    startedSeq: number,
  ): void {
    record.install = { state: 'installed', ...versionFields(result.agentInfo?.version) }
    if (result.update) record.update = result.update
    if (record.authSeq > startedSeq) {
      // The sign-in changed while this probe ran: what it found about the
      // CLI stands, what it found about the sign-in does not.
      if (record.auth.state === 'authenticated') record.healthySeq = this.tick()
      this.settleProbe(record, 'ok', startedAt)
      return
    }
    record.auth = result.authenticated
      ? { state: 'authenticated', ...(result.accountLabel ? { accountLabel: result.accountLabel } : {}) }
      : {
          state: 'unauthenticated',
          ...(result.authError ? { message: result.authError } : {}),
        }
    if (result.authenticated) {
      record.healthySeq = this.tick()
      this.settleProbe(record, 'ok', startedAt)
      return
    }
    this.markFailing(providerId, record, {
      kind: 'auth',
      message: result.authError ?? 'The CLI is not signed in.',
    })
    this.settleProbe(record, 'degraded', startedAt, result.authError)
  }

  /** Every failure lands on exactly one of these, and an axis the failure does
   * not speak to stays `'unknown'`. A timeout says nothing about auth; a
   * missing binary says nothing about auth either. */
  private applyProbeFailure(
    providerId: ProviderId,
    record: ProviderRecord,
    error: unknown,
    startedAt: number,
    startedSeq: number,
  ): void {
    if (error instanceof AuthRequiredError && record.authSeq > startedSeq) {
      // A refusal from before the sign-in changed: the CLI ran and answered,
      // and the newer word on the sign-in stands.
      record.install = { state: 'installed' }
      this.settleProbe(record, 'ok', startedAt)
      return
    }
    // Any other failure says nothing about the sign-in; it leaves a newer
    // word on it alone too.
    const keepAuth = record.authSeq > startedSeq
    const priorAuth = record.auth
    this.applyProbeFailureAxes(providerId, record, error, startedAt)
    if (keepAuth) record.auth = priorAuth
  }

  private applyProbeFailureAxes(
    providerId: ProviderId,
    record: ProviderRecord,
    error: unknown,
    startedAt: number,
  ): void {
    this.markFailing(providerId, record, {
      kind:
        error instanceof ProbeTimeoutError
          ? 'probe_timeout'
          : error instanceof AuthRequiredError
            ? 'auth'
            : 'probe_failed',
      message: message(error),
    })
    if (error instanceof ProbeTimeoutError) {
      record.install = { state: 'unknown', message: error.message }
      record.auth = { state: 'unknown' }
      this.settleProbe(record, 'timeout', startedAt, error.message)
      return
    }
    if (error instanceof AuthRequiredError) {
      // The CLI ran and answered; it just refused the credentials.
      record.install = { state: 'installed' }
      record.auth = {
        state: 'unauthenticated',
        message: error.message,
        ...(error.loginHint ? { loginHint: error.loginHint } : {}),
      }
      this.settleProbe(record, 'degraded', startedAt, error.message)
      return
    }
    if (error instanceof ProviderVersionUnsupportedError) {
      // It runs, and answered its handshake, but too old to be trusted with
      // a session: unusable, with the version and the way out.
      record.install = { state: 'unusable', version: error.version, message: error.message }
      record.auth = { state: 'unknown' }
      record.update = {
        state: 'unsupported',
        minimumVersion: error.minimumVersion,
        message: error.message,
      }
      this.settleProbe(record, 'failed', startedAt, error.message)
      return
    }
    if (isSpawnFailure(error)) {
      record.install = { state: 'missing', message: message(error) }
      // Nothing is installed to be current, behind or unsupported.
      record.update = { state: 'unknown' }
      record.auth = { state: 'unknown' }
      this.settleProbe(record, 'failed', startedAt, message(error))
      return
    }
    // Spawned but could not complete the handshake: the binary is there and
    // does not work. Auth was never reached, so it stays unknown.
    record.install = { state: 'unusable', message: message(error) }
    record.auth = { state: 'unknown' }
    this.settleProbe(record, 'failed', startedAt, message(error))
  }

  private settleProbe(
    record: ProviderRecord,
    outcome: ProviderProbe['outcome'],
    startedAt: number,
    detail?: string,
  ): void {
    record.lastProbe = {
      outcome,
      at: new Date(this.now()).toISOString(),
      durationMs: Math.max(0, this.now() - startedAt),
      ...(detail ? { message: detail } : {}),
    }
  }

  private tick(): number {
    return ++this.sequence
  }

  /** Record an observation that this provider does not work, and why. Logged
   * at `warn`: each one is what makes the server refuse new work with
   * "Provider is unhealthy" until something newer says otherwise. */
  private markFailing(
    providerId: ProviderId,
    record: ProviderRecord,
    failure: Omit<ProviderFailureInfo, 'at'>,
    at: string = new Date(this.now()).toISOString(),
  ): void {
    record.unhealthySeq = this.tick()
    record.lastFailure = { ...failure, at }
    this.deps.host.log({
      scope: 'agent-runtime',
      level: 'warn',
      message: 'Provider marked unhealthy',
      data: { providerId, ...record.lastFailure },
    })
  }

  private publish(providerId: ProviderId): void {
    if (this.listeners.size === 0) return
    const report = this.report(providerId)
    for (const listener of this.listeners) listener(providerId, report)
  }
}

function failing(record: ProviderRecord): boolean {
  return record.unhealthySeq > record.healthySeq
}

function runtimeState(census: ProviderRuntimeCensus, record: ProviderRecord): ProviderRuntimeState {
  if (census.liveProcesses > 0) {
    if (failing(record)) return 'degraded'
    return census.readyProcesses > 0 ? 'running' : 'starting'
  }
  if (!record.startedEver) return 'never_started'
  return failing(record) ? 'failed' : 'stopped'
}

function versionFields(version: string | undefined): { version?: string } {
  return version ? { version } : {}
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A spawn that never produced a process, as opposed to one that produced a
 * process which then misbehaved. `ChildProcessConnectionFactory` rejects with
 * Node's own spawn error, so the code is the evidence. */
function isSpawnFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code: unknown = Reflect.get(error, 'code')
  if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') return true
  return /\bENOENT\b|did not start within/.test(error.message)
}

export class ProbeTimeoutError extends Error {
  readonly name = 'ProbeTimeoutError'
  constructor(
    readonly providerId: ProviderId,
    readonly timeoutMs: number,
  ) {
    super(`${providerId} health probe did not answer within ${timeoutMs}ms`)
  }
}
