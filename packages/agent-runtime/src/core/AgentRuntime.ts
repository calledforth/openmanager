import type {
  AgentEvent,
  AgentInfo,
  AvailableCommand,
  CapabilityKey,
  ModeListing,
  ModelListing,
  PermissionOutcome,
  PlanReviewOutcome,
  PromptCapabilities,
  PromptInput,
  ProviderId,
  ProviderPolicy,
  ProviderSessionInfo,
  QuestionOutcome,
  SubtaskStatus,
  SubtaskUpdate,
  TurnOperation,
  UsageLimitsResult,
} from '@agentpack/contract'
import { isRecoverableError } from '@agentpack/contract'
import type { BackendEvent, SessionResult } from '../backends/Backend.js'
import type { HostDeps } from '../host.js'
import {
  acpCommandBin,
  providers,
  type ModelImageInputLookup,
  type ProviderConfig,
} from '../providers/index.js'
import type { ExecFile } from '../providers/opencode-models.js'
import type { AcpConnectionFactory } from '../session/AcpConnection.js'
import type { ClaudeSdk } from '../session/claude/sdk.js'
import {
  CODEX_LOGIN_HINT,
  CODEX_SIGNED_OUT_MESSAGE,
  codexAccountLabel,
  codexSignInState,
  type CodexProviderState,
} from '../session/codex/codex-account.js'
import { CodexConnectionClosedError } from '../session/codex/CodexRpcPeer.js'
import { CodexService, type CodexServiceDeps } from '../session/codex/CodexService.js'
import type { CodexStarter } from '../session/codex/start.js'
import type { ProbeResult, ProbeRuntime, ProbeRuntimeFactory } from '../session/ProbeRuntime.js'
import {
  ProviderProbeRuntimeFactory,
  ProviderSessionRuntimeFactory,
} from '../session/ProviderRuntimeFactory.js'
import { ChildProcessConnectionFactory } from '../session/ChildProcessConnection.js'
import {
  MAX_CODEX_SESSION_RUNTIMES,
  SHUTDOWN_BUDGET_MS,
  type RuntimeTimeouts,
} from '../session/constants.js'
import type { DesiredSessionConfig, SessionResumeRecord } from '../session/lifecycle.js'
import { withTimeout } from '../session/timeout.js'
import { SessionRuntimeRegistryImpl } from '../session/SessionRuntimeRegistryImpl.js'
import type { SessionRuntimeEntry } from '../session/SessionRuntimeRegistry.js'
import { isRuntimeAlive } from '../session/lifecycle.js'
import { InteractionBroker, type InteractionSettlement } from './InteractionBroker.js'
import { PermissionBroker } from './PermissionBroker.js'
import { CapabilityMissingError, ProviderHeldError } from './errors.js'
import {
  ProviderHealthMonitor,
  type ProviderHealthMonitorDeps,
  type ProviderRuntimeCensus,
} from './ProviderHealthMonitor.js'
import { SessionReaper, type SessionReaperDeps } from './SessionReaper.js'

export type RuntimeRoute = {
  providerId: ProviderId
  threadId: string
  workspaceId?: string
  cwd: string
}
/** What a provider bootstrap learned, from one throwaway process. */
export type ProviderBootstrap = {
  result: ProbeResult
  /** The provider's sessions for this directory, or `undefined` when the agent
   * does not advertise `session/list` at all — which is not the same as `[]`,
   * "it listed and there are none". */
  sessions: ProviderSessionInfo[] | undefined
  /** Slash commands the probe could answer without a session, hoisted out of
   * `result` alongside `sessions` because it is the same kind of fact: what
   * the bootstrap process learned about the provider before any thread exists.
   * `undefined` over ACP, where the catalog only arrives on a live session. */
  commands: AvailableCommand[] | undefined
  /** Model catalog the probe could answer without a session, hoisted for the
   * same reason as `commands`. `undefined` over ACP. */
  models: ModelListing | undefined
  /** Mode catalog the probe could answer without a session, hoisted for the
   * same reason as `commands` and `models`. `undefined` over ACP. */
  modes: ModeListing | undefined
}

/** What a throwaway process learned about a provider outside any session.
 *
 * Every field is optional because the two questions are asked separately: a
 * handshake answers who the agent is and what a prompt may carry, and only
 * some providers can name their models in the same breath. The rest are asked
 * afterwards, and that answer arrives on its own. */
export type ProviderCatalog = {
  agentInfo?: AgentInfo
  promptCapabilities?: PromptCapabilities
  models?: ModelListing
  modes?: ModeListing
  /** What the provider's own configuration rules out, when the probe could
   * ask (Codex). */
  policy?: ProviderPolicy
}

/** What a turn sends: a prompt, or an operation the provider runs in its
 * place (`TurnOperation`, gated by `capabilities.operations`). The prompt is
 * then the command as typed, kept for the host's own record. */
export type PromptArgs = {
  prompt: PromptInput
  userMessageId?: string
  operation?: TurnOperation
}

export type RuntimeSessionArgs = RuntimeRoute & {
  sessionId?: string
  /** Load only, never create (`SessionRuntimeSpec.load`); every respawn uses it too. */
  load?: 'require'
  resumeCursor?: string
  /** Durable user intent (the workspace's remembered model/mode/config values
   * plus any per-job override). Reconciled against the runtime's applied-state
   * cache on every `ensureSession`, which costs zero RPCs when nothing has
   * changed — that is what replaces the per-message preamble. */
  desiredConfig?: DesiredSessionConfig
  /** The session's title when the user or the title model wrote it
   * (`SessionRuntimeSpec.title`). Read when a runtime starts; a change after
   * that goes through `setSessionTitle`. */
  title?: string
}

/** `SessionResumeRecord` minus the fields the map key and the caller's args
 * already carry, and minus `desiredConfig`.
 *
 * `desiredConfig` is absent on purpose. It is durable user intent, owned and
 * persisted by the host per workspace + provider; a per-thread copy here was a
 * second source of truth that went stale the moment `setModel` changed the
 * selection without telling this map, and a respawn then re-applied the model
 * the user had just moved away from. `HostDeps.desiredSessionConfig` is asked
 * instead, at the moment a runtime is opened. Everything that remains here is
 * an optimisation over the durable session id, not a requirement of resuming. */
type ThreadResume = Omit<SessionResumeRecord, 'threadId' | 'sessionId' | 'desiredConfig'> & {
  sessionId: string | undefined
}

/** Thread ids the desktop uses for provider-level work that has no session:
 * `desktop-bootstrap:*` for the launch handshake, `session-metadata:*` for
 * title refreshes. Invariant 13 — they must never create a session runtime,
 * because a runtime means a ~230 MB CLI bound to an ACP session that nobody
 * will ever prompt or reap on purpose. Those callers use probe runtimes. */
/** Statuses a subagent's run ends in. A revival reports `running` again. */
const SETTLED_SUBTASK: ReadonlySet<SubtaskStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
])

const PSEUDO_THREAD_PREFIXES = ['desktop-bootstrap:', 'session-metadata:'] as const

export function isPseudoThreadId(threadId: string): boolean {
  return PSEUDO_THREAD_PREFIXES.some((prefix) => threadId.startsWith(prefix))
}

function withoutMode(desired: DesiredSessionConfig | undefined): DesiredSessionConfig | undefined {
  if (desired?.modeId === undefined) return desired
  const { modeId: _modeId, ...rest } = desired
  return Object.keys(rest).length > 0 ? rest : undefined
}

/** `override` laid over `base`: each field the caller names wins, the rest
 * keep the durable value. Config values merge per key for the same reason. */
function mergeDesired(
  base: DesiredSessionConfig | undefined,
  override: DesiredSessionConfig | undefined,
): DesiredSessionConfig | undefined {
  if (!base) return override
  if (!override) return base
  const modelId = override.modelId ?? base.modelId
  const modeId = override.modeId ?? base.modeId
  const values = base.values || override.values ? { ...base.values, ...override.values } : undefined
  return {
    ...(modelId !== undefined ? { modelId } : {}),
    ...(modeId !== undefined ? { modeId } : {}),
    ...(values ? { values } : {}),
  }
}

/** Each Codex provider is capped at `MAX_CODEX_SESSION_RUNTIMES`; the
 * caller's overrides win. */
function providerRuntimeLimits(
  configs: Readonly<Record<ProviderId, ProviderConfig>>,
  overrides: Partial<Record<ProviderId, number>> | undefined,
): Partial<Record<ProviderId, number>> {
  const limits: Partial<Record<ProviderId, number>> = {}
  for (const [providerId, config] of Object.entries(configs) as Array<[ProviderId, ProviderConfig]>)
    if (config.kind === 'codex') limits[providerId] = MAX_CODEX_SESSION_RUNTIMES
  return { ...limits, ...overrides }
}

export type AgentRuntimeOptions = {
  /** Transport seam. Defaults to spawning the provider's CLI; tests inject a
   * fake so runtimes can be exercised without one. */
  connections?: AcpConnectionFactory
  /** The same seam for the Claude arm, which spawns its CLI through the SDK
   * rather than through `connections`. Tests inject `FakeClaudeSdk`. */
  claudeSdk?: ClaudeSdk
  /** The same seam for Codex: how an app-server is started, for sessions and
   * for the service process alike. Tests hand in a starter wired to a fake. */
  codexStart?: CodexStarter
  /** Overrides for the Codex service process: its idle reap and timer, its
   * request budgets, and where it runs. */
  codexService?: Pick<
    CodexServiceDeps,
    | 'idleMs'
    | 'setTimer'
    | 'cwd'
    | 'env'
    | 'requestTimeoutMs'
    | 'optionalRequestTimeoutMs'
    | 'hungAfterMs'
  >
  /** The third seam: how a provider asked through its own CLI, rather than
   * over a connection, is run. Defaults to `node:child_process`. */
  execFile?: ExecFile
  timeouts?: Partial<RuntimeTimeouts>
  /** Overrides for the health monitor's cadence, probe budget and clock. */
  health?: Pick<
    ProviderHealthMonitorDeps,
    | 'refreshIntervalMs'
    | 'probeTimeoutMs'
    | 'catalogRefreshIntervalMs'
    | 'catalogTimeoutMs'
    | 'now'
    | 'schedule'
  >
  /** Overrides for the idle reaper's thresholds and timer. */
  reaper?: Pick<SessionReaperDeps, 'idleMs' | 'sweepMs' | 'schedule'>
  /** Soft LRU ceiling on live session runtimes. Defaults to
   * `MAX_SESSION_RUNTIMES`; `0` disables eviction. */
  maxRuntimes?: number
  /** Soft LRU ceilings per provider, laid over the defaults: Codex runtimes
   * are capped at `MAX_CODEX_SESSION_RUNTIMES`, other providers not at all. */
  maxRuntimesByProvider?: Partial<Record<ProviderId, number>>
}

/** Owns the registry of per-thread session runtimes, the two app-wide brokers,
 * and event sequencing.
 *
 * There is no longer one backend per provider: a thread gets its own child
 * process, so two threads on the same provider cannot see each other's model,
 * config or extension traffic. */
/** A prompt accepted and not yet handed to its process; a cancel marks it. */
type UndispatchedPrompt = { cancelled: boolean }

export class AgentRuntime {
  /** Continuously-refreshed provider health. Public so the desktop host can
   * read snapshots, subscribe, hydrate the boot cache and force a refresh. */
  readonly health: ProviderHealthMonitor
  /** Idle reaper. Public so a caller can drive a sweep deterministically. */
  readonly reaper: SessionReaper
  private readonly registry: SessionRuntimeRegistryImpl
  /** What it takes to rebuild a thread's runtime after its process is gone.
   *
   * In memory only, by design (§9). The durable anchor is the ACP session id,
   * which is already persisted as the Convex `sessions.externalId` and arrives
   * back on the args of every job that names a session — so a respawn works
   * across an app restart with no new persistence at all. Everything held here
   * is an optimisation on top of that: the `resumeCursor` (best effort; losing
   * it costs a transcript replay, which is what the 90s `loadSessionMs` budget
   * is for) and the last desired config, so a respawned process is configured
   * the same way a cold start would be rather than inheriting Cursor's stale
   * on-disk state. */
  private readonly resumes = new Map<string, ThreadResume>()
  /** Last directory each provider was actually used in, so a health probe can
   * be spawned somewhere real. Never defaulted to the Electron cwd. */
  private readonly lastCwdByProvider = new Map<ProviderId, string>()
  private defaultProbeCwd: string | undefined
  private readonly sequences = new Map<string, number>()
  private readonly threadProviders = new Map<string, ProviderId>()
  private readonly promptQueues = new Map<string, Promise<void>>()
  private readonly activeMessageIds = new Map<string, string>()
  /** The message each running subagent files its output under, by thread and
   * then by `subtaskId`. A subagent's work is its own turn in its own child
   * session, so it cannot share the parent turn's message, and a background
   * one outlives that turn anyway. Opened by its first event, closed when its
   * `subtask_update` settles, so a revival starts a fresh message. */
  private readonly subtaskMessageIds = new Map<string, Map<string, string>>()
  private readonly configs: Readonly<Record<ProviderId, ProviderConfig>>
  /** The ACP transport. Seeded by `options.connections` in tests and otherwise
   * built on first use — see `acpConnections`. */
  private connectionsValue: AcpConnectionFactory | undefined
  /** Every probe this runtime builds, live or throwaway, comes from here.
   * Shared with the health monitor so both go through the same dispatch. */
  private readonly probes: ProbeRuntimeFactory
  /** Last model catalog each provider reported outside a session.
   *
   * Fed by every probe, which is the point: the desktop only bootstraps the
   * provider the user is about to talk to, while the health monitor probes
   * *all* of them at boot. A catalog learned there is what lets the composer
   * list a provider nobody has selected yet. One provider answers at the
   * handshake; the others are asked by the health probe once it has finished
   * (`ProbeRuntime.listModels`), and land here the same way. */
  private readonly modelsByProvider = new Map<ProviderId, ModelListing>()
  private readonly catalogListeners = new Set<
    (providerId: ProviderId, catalog: ProviderCatalog) => void
  >()
  /** Last mode catalog each provider reported at handshake time. Same
   * lifecycle and same justification as `modelsByProvider` — a composer that
   * can offer a never-selected provider's models but not its modes renders a
   * model picker beside a missing mode picker. */
  private readonly modesByProvider = new Map<ProviderId, ModeListing>()
  /** One per provider that offers an out-of-band model lookup, built on first
   * use so a provider nobody asks about never resolves a binary or spawns. */
  private readonly modelImageInputLookups = new Map<ProviderId, ModelImageInputLookup>()
  private readonly timeouts: Partial<RuntimeTimeouts> | undefined
  private readonly execFile: ExecFile | undefined
  /** App-wide and keyed by requestId. Every pending record carries its own
   * provider/thread/workspace/session, so responding needs no lookup table and
   * a dying runtime settles only its own thread's requests. */
  private readonly permissions: PermissionBroker
  private readonly interactions: InteractionBroker
  /** One Codex service process per environment, per Codex provider, built
   * on first need (docs/decisions/codex-app-server.md, "One service process
   * for work outside sessions"). */
  private readonly codexServices = new Map<ProviderId, CodexService>()
  private readonly codexStart: CodexStarter | undefined
  private readonly codexServiceOptions: AgentRuntimeOptions['codexService']

  constructor(
    private readonly host: HostDeps,
    configs: Readonly<Record<ProviderId, ProviderConfig>> = providers,
    options: AgentRuntimeOptions = {},
  ) {
    this.configs = configs
    this.connectionsValue = options.connections
    this.timeouts = options.timeouts
    this.execFile = options.execFile
    this.codexStart = options.codexStart
    this.codexServiceOptions = options.codexService
    this.permissions = new PermissionBroker((settlement) =>
      this.forward(settlement.providerId, {
        threadId: settlement.threadId,
        workspaceId: settlement.workspaceId,
        sessionId: settlement.sessionId,
        ...(settlement.subtaskId !== undefined ? { subtaskId: settlement.subtaskId } : {}),
        category: 'permission',
        event: 'permission_resolved',
        data: { requestId: settlement.requestId, outcome: settlement.outcome },
      } as BackendEvent),
    )
    this.interactions = new InteractionBroker((settlement) =>
      this.forward(settlement.providerId, this.interactionResolved(settlement)),
    )
    this.registry = new SessionRuntimeRegistryImpl({
      runtimes: new ProviderSessionRuntimeFactory({
        configs,
        host,
        permissions: this.permissions,
        interactions: this.interactions,
        connections: () => this.acpConnections(),
        ...(options.claudeSdk ? { claudeSdk: options.claudeSdk } : {}),
        ...(options.codexStart ? { codexStart: options.codexStart } : {}),
        codexService: (providerId) => this.requireCodexService(providerId),
        ...(options.timeouts ? { timeouts: options.timeouts } : {}),
      }),
      onEvent: (providerId, event) => this.forward(providerId, event),
      log: host.log,
      ...(options.maxRuntimes !== undefined ? { limit: options.maxRuntimes } : {}),
      providerLimits: providerRuntimeLimits(configs, options.maxRuntimesByProvider),
    })
    this.reaper = new SessionReaper({
      registry: this.registry,
      log: host.log,
      ...(options.reaper ?? {}),
    })
    // Decorated, not subclassed, so *every* probe result is observed exactly
    // once no matter who asked for it — the bootstrap, the health loop, or a
    // metadata refresh. Recording the catalog anywhere further downstream
    // would miss the health monitor's probes, which are the only ones a
    // provider the user has never selected ever gets.
    const probes = new ProviderProbeRuntimeFactory({
      configs,
      host,
      connections: () => this.acpConnections(),
      ...(options.claudeSdk ? { claudeSdk: options.claudeSdk } : {}),
      codexService: (providerId) => this.requireCodexService(providerId),
      ...(options.timeouts ? { timeouts: options.timeouts } : {}),
      ...(options.execFile ? { execFile: options.execFile } : {}),
    })
    this.probes = {
      create: (providerId, cwd, probeOptions) => {
        const probe = probes.create(providerId, cwd, probeOptions)
        const learn = (result: ProbeResult): ProbeResult => {
          if (result.models) this.modelsByProvider.set(providerId, result.models)
          if (result.modes) this.modesByProvider.set(providerId, result.modes)
          this.announceCatalog(providerId, {
            ...(result.agentInfo ? { agentInfo: result.agentInfo } : {}),
            ...(result.promptCapabilities
              ? { promptCapabilities: result.promptCapabilities }
              : {}),
            ...(result.models ? { models: result.models } : {}),
            ...(result.modes ? { modes: result.modes } : {}),
            ...(result.policy ? { policy: result.policy } : {}),
          })
          return result
        }
        return {
          providerId: probe.providerId,
          probe: async () => learn(await probe.probe()),
          // The health monitor's check: the cheaper one where the provider
          // has one, learned from the same way.
          check: async () => learn(await (probe.check ? probe.check() : probe.probe())),
          listSessions: (dir) => probe.listSessions(dir),
          listModels: async (dir) => {
            const { modes, ...models } = await probe.listModels(dir)
            // An empty answer is "could not say", never "offers nothing": it
            // must not erase a catalog an earlier probe did read.
            if (models.availableModels?.length) this.modelsByProvider.set(providerId, models)
            if (modes?.availableModes?.length) this.modesByProvider.set(providerId, modes)
            if (models.availableModels?.length || modes?.availableModes?.length) {
              this.announceCatalog(providerId, {
                ...(models.availableModels?.length ? { models } : {}),
                ...(modes?.availableModes?.length ? { modes } : {}),
              })
            }
            return models
          },
          // Optional on the interface: pass it through only where it exists,
          // or every provider would read as able to report limits.
          ...(probe.readUsageLimits ? { readUsageLimits: () => probe.readUsageLimits!() } : {}),
          ...(probe.archiveSession
            ? { archiveSession: (sessionId: string) => probe.archiveSession!(sessionId) }
            : {}),
          dispose: () => probe.dispose(),
        }
      },
      archives: (providerId) => probes.archives(providerId),
    }
    this.health = new ProviderHealthMonitor({
      providerIds: Object.keys(configs) as ProviderId[],
      probes: this.probes,
      census: (providerId) => this.census(providerId),
      probeCwd: (providerId) => this.lastCwdByProvider.get(providerId) ?? this.defaultProbeCwd,
      // Codex's probe asks the service process. While that process is up it
      // costs no spawn, so it need not wait behind another provider's CLI;
      // when it is not (it is reaped between health ticks) the probe would
      // start one, so it takes its turn in the queue like any other.
      probeInParallel: (providerId) =>
        this.configs[providerId]?.kind === 'codex' &&
        this.codexServices.get(providerId)?.status.state === 'running',
      host,
      ...(options.health ?? {}),
    })
    // Provider health is a rollup over *all* this provider's runtimes plus its
    // probes. One session's process exiting is one input to that rollup, never
    // the whole answer — three healthy sessions are not "stopped" because a
    // fourth died.
    this.registry.onRuntimeExit((entry, exit) => {
      this.health.observeRuntimeExit(entry.providerId, entry.threadId, exit)
      // The dying runtime's last cursor is the only place it survives, and it
      // is exactly what a respawn wants. Recorded whether the death was a
      // reap, an eviction or a crash.
      const resume = this.resumes.get(entry.threadId)
      if (resume && exit.resumeCursor) resume.resumeCursor = exit.resumeCursor
    })
    this.reaper.start()
  }

  /** The child-process transport, built at most once and only when an ACP
   * provider actually needs it.
   *
   * It used to be constructed unconditionally in the constructor, which quietly
   * made "spawns a CLI" a property of the runtime rather than of the provider.
   * Nothing observable changes for the two ACP providers — the first runtime or
   * probe builds it, and every later one shares it. */
  private acpConnections(): AcpConnectionFactory {
    this.connectionsValue ??= new ChildProcessConnectionFactory(this.host.log)
    return this.connectionsValue
  }

  /** Fallback directory for health probes of providers the user has not used
   * yet — the last workspace they had open. Without it those providers stay
   * `'unknown'`, which is correct but uninformative.
   *
   * Providers the monitor had to skip for want of a directory are probed as
   * soon as one arrives. Deferred by a microtask so a caller that sets the
   * directory and then bootstraps a provider in the same tick has registered
   * its own probe first, and the monitor joins that one instead of racing it. */
  setDefaultProbeCwd(cwd: string | undefined): void {
    this.defaultProbeCwd = cwd && cwd.length > 0 ? cwd : undefined
    if (this.defaultProbeCwd !== undefined) queueMicrotask(() => this.health.retrySkipped())
  }

  /** Hear what any probe learns about a provider, as it learns it.
   *
   * For a host that keeps its own catalog rather than polling
   * `providerModels()`. The health monitor's probes are silent, so without
   * this a provider nobody has bootstrapped would be probed, found healthy,
   * and still be unknown to the host. */
  onProviderCatalog(
    listener: (providerId: ProviderId, catalog: ProviderCatalog) => void,
  ): () => void {
    this.catalogListeners.add(listener)
    return () => this.catalogListeners.delete(listener)
  }

  private announceCatalog(providerId: ProviderId, catalog: ProviderCatalog): void {
    if (Object.keys(catalog).length === 0) return
    for (const listener of this.catalogListeners) {
      try {
        listener(providerId, catalog)
      } catch (error) {
        // What a host does with a catalog is its own business; its failure
        // must not turn a probe that succeeded into one that threw.
        this.host.log({
          scope: 'agent-runtime',
          level: 'warn',
          message: 'A provider catalog listener failed',
          data: { providerId, error: error instanceof Error ? error.message : String(error) },
        })
      }
    }
  }

  /** The Codex service process for this provider, if it is a Codex
   * provider. Built on first ask; its process starts on its first request.
   * Where account, limits, MCP status, thread listing, skills and file search
   * ask Codex when no session exists. */
  codexService(providerId: ProviderId): CodexService | undefined {
    if (this.configs[providerId]?.kind !== 'codex') return undefined
    let service = this.codexServices.get(providerId)
    if (!service) {
      service = new CodexService({
        providerId,
        host: this.host,
        ...(this.codexStart ? { start: this.codexStart } : {}),
        ...(this.timeouts ? { timeouts: this.timeouts } : {}),
        ...(this.codexServiceOptions ?? {}),
      })
      this.watchCodexAccount(service)
      this.codexServices.set(providerId, service)
    }
    return service
  }

  private requireCodexService(providerId: ProviderId): CodexService {
    const service = this.codexService(providerId)
    if (!service) throw new Error(`${providerId} is not a Codex provider`)
    return service
  }

  /** A sign-out or sign-in Codex announces on its own (`account/updated`)
   * reaches health at once, not at the next probe, and so does a change of
   * who is signed in. Only changes are reported: the probe that read the
   * account reports it itself. A sign-in announced before the account is
   * read again counts as signed in; the re-read then names the account. */
  private watchCodexAccount(service: CodexService): void {
    const reading = (state: CodexProviderState) => {
      const signIn = codexSignInState(state)
      const label = state.account ? codexAccountLabel(state.account) : undefined
      return { signIn, label }
    }
    let last = reading(service.state)
    service.onStateChange((state) => {
      const now = reading(state)
      if (now.signIn === last.signIn && (now.label === last.label || now.label === undefined)) return
      last = now
      if (now.signIn === 'signed_out')
        this.health.observeAuthRequired(service.providerId, CODEX_SIGNED_OUT_MESSAGE, CODEX_LOGIN_HINT)
      else if (now.signIn === 'signed_in' || now.signIn === 'not_required')
        this.health.observeAuthenticated(service.providerId, undefined, now.label)
    })
  }

  private census(providerId: ProviderId): ProviderRuntimeCensus {
    let liveProcesses = 0
    let readyProcesses = 0
    let activeTurns = 0
    for (const entry of this.registry.forProvider(providerId)) {
      if (!isRuntimeAlive(entry.runtime.phase)) continue
      liveProcesses += 1
      if (entry.runtime.phase === 'ready') readyProcesses += 1
      if (entry.activeTurn !== null) activeTurns += 1
    }
    // The service process is accounted for here, beside the sessions and
    // never among them: it holds no thread, is not under the session cap,
    // and proves nothing about whether a session can start.
    const service = this.codexServices.get(providerId)
    const serviceProcesses = service && service.status.state !== 'stopped' ? 1 : 0
    return {
      liveProcesses,
      readyProcesses,
      activeTurns,
      ...(serviceProcesses ? { serviceProcesses } : {}),
    }
  }

  getProvider(providerId: ProviderId): ProviderConfig {
    return this.configs[providerId]
  }

  private bindProvider(threadId: string, providerId: ProviderId): void {
    const current = this.threadProviders.get(threadId)
    if (current && current !== providerId)
      throw new Error(`Thread ${threadId} is already bound to provider ${current}`)
    this.threadProviders.set(threadId, providerId)
  }
  /** Every wire response from any process for this provider — live session or
   * throwaway probe — is an observation of the same CLI a health probe would
   * spawn. Harvesting them here is what lets the monitor skip most probes:
   * an active session already proves install, auth and the model catalog. */
  private observeHealth(providerId: ProviderId, event: AgentEvent): void {
    switch (event.event) {
      case 'initialized':
        this.health.observeInitialized(providerId, event.data.agentInfo?.version)
        return
      case 'authenticated':
        this.health.observeAuthenticated(providerId, event.data.methodId, event.data.accountLabel)
        return
      case 'auth_required':
        this.health.observeAuthRequired(providerId, event.data.message, event.data.loginHint)
        return
      case 'session_created':
      case 'session_loaded':
        this.health.observeModels(providerId, event.data.models)
        return
      default:
        return
    }
  }

  /** Which resolution event a settled interaction becomes.
   *
   * Questions and plan reviews get their own events rather than riding
   * `extension_resolved`, which is what every consumer used to clear their
   * pending rows on. That only ever worked for providers whose questions and
   * plans arrive over ACP's `_ext` methods; a provider raising the same
   * interactions from an SDK callback would answer correctly and then leave the
   * row pending forever in the host map, in Convex and on mobile. The kind
   * travels on the pending record, so the transport no longer decides. */
  private interactionResolved(settlement: InteractionSettlement): BackendEvent {
    const route = {
      threadId: settlement.threadId,
      workspaceId: settlement.workspaceId,
      sessionId: settlement.sessionId,
      ...(settlement.subtaskId !== undefined ? { subtaskId: settlement.subtaskId } : {}),
    }
    const resolution = settlement.resolution
    if (resolution?.kind === 'question') {
      return {
        ...route,
        category: 'session',
        event: 'question_resolved',
        data: { requestId: settlement.requestId, outcome: resolution.outcome },
      } as BackendEvent
    }
    if (resolution?.kind === 'plan_review') {
      return {
        ...route,
        category: 'session',
        event: 'plan_review_resolved',
        data: { requestId: settlement.requestId, outcome: resolution.outcome },
      } as BackendEvent
    }
    return {
      ...route,
      category: 'extension',
      event: 'extension_resolved',
      data: {
        requestId: settlement.requestId,
        method: settlement.method,
        outcome: settlement.outcome,
      },
    } as BackendEvent
  }

  private forward(providerId: ProviderId, event: BackendEvent): void {
    const seq = (this.sequences.get(event.threadId) ?? 0) + 1
    this.sequences.set(event.threadId, seq)
    const id = crypto.randomUUID()
    // A turn the provider began by itself needs a message to file its output
    // under exactly as a prompted one does.
    if (
      event.event === 'prompt_started' ||
      event.event === 'background_turn_started' ||
      event.event === 'steer_turn_started'
    ) {
      this.activeMessageIds.set(event.threadId, `agent_asst_${id}`)
    }
    const messageId = event.subtaskId
      ? this.subtaskMessageId(event.threadId, event.subtaskId, id)
      : this.activeMessageIds.get(event.threadId)
    // `BackendEvent` is `Omit<AgentEvent, …>`, which collapses the union into
    // one merged object type, so its `data` cannot be narrowed by `event`.
    // The stamped event is the real discriminated union again.
    const stamped = {
      ...event,
      id,
      ...(messageId ? { messageId } : {}),
      timestamp: new Date().toISOString(),
      seq,
      providerId,
    } as AgentEvent
    this.observeHealth(providerId, stamped)
    this.host.emitEvent(stamped)
    if (
      event.event === 'prompt_completed' ||
      event.event === 'process_exited' ||
      // A recoverable error is a retry notice, not the end of the turn. Letting
      // it release the message id would leave every later event in the turn —
      // the assistant text that the retry then succeeds in producing, the tool
      // rows, the `prompt_completed` itself — carrying no `messageId`, and both
      // the projector and the live renderer drop those. The answer is truncated
      // in the UI and, worse, in the persisted `messages.metadata.parts`.
      ((event.event === 'rpc_error' || event.event === 'runtime_error') &&
        !isRecoverableError(event))
    ) {
      this.activeMessageIds.delete(event.threadId)
    }
    if (event.event === 'process_exited') this.subtaskMessageIds.delete(event.threadId)
    if (event.event === 'subtask_update') {
      const update = event.data as SubtaskUpdate
      // A settled run closes its message; so does a run starting (the
      // provider names the agent then), in case its last one was settled by
      // the host rather than reported, so a revival never reuses the old one.
      const starting = update.status === 'running' && update.providerTaskId !== undefined
      if (starting || (update.status && SETTLED_SUBTASK.has(update.status)))
        this.subtaskMessageIds.get(event.threadId)?.delete(update.taskId)
    }
  }
  private subtaskMessageId(threadId: string, subtaskId: string, eventId: string): string {
    let byTask = this.subtaskMessageIds.get(threadId)
    if (!byTask) {
      byTask = new Map()
      this.subtaskMessageIds.set(threadId, byTask)
    }
    let messageId = byTask.get(subtaskId)
    if (!messageId) {
      messageId = `agent_asst_${eventId}`
      byTask.set(subtaskId, messageId)
    }
    return messageId
  }
  private missing(args: RuntimeRoute, capability: CapabilityKey, operation: string): never {
    const error = new CapabilityMissingError(args.providerId, capability, operation)
    this.forward(args.providerId, {
      threadId: args.threadId,
      workspaceId: args.workspaceId,
      category: 'error',
      event: 'capability_missing',
      data: { capability, operation, message: error.message },
    })
    throw error
  }
  private require(args: RuntimeRoute, capability: CapabilityKey, operation: string): void {
    if (!this.configs[args.providerId].capabilities[capability])
      this.missing(args, capability, operation)
  }

  // ------------------------------------------------------------------- probes

  /** Model catalogs learned from handshakes, for every provider probed so far.
   *
   * Cached rather than asked for on demand: the caller is an IPC handler the
   * renderer polls, and answering it by spawning a CLI would put a ~230 MB
   * process behind a dropdown opening. Empty until the first probe answers,
   * and permanently empty for providers that only list models on a live
   * session. */
  providerModels(): Partial<Record<ProviderId, ModelListing>> {
    return Object.fromEntries(this.modelsByProvider) as Partial<Record<ProviderId, ModelListing>>
  }

  /** Mode catalogs learned from handshakes. Cached on the same terms, and for
   * the same caller, as `providerModels()`. */
  providerModes(): Partial<Record<ProviderId, ModeListing>> {
    return Object.fromEntries(this.modesByProvider) as Partial<Record<ProviderId, ModeListing>>
  }

  /** Whether each of these models can read an image in a prompt.
   *
   * Asked out of band — the ACP catalog carries no such flag — and only of
   * providers whose config offers a lookup. Every other provider answers
   * `null` for each id: "nobody can say", which the caller keeps and the
   * composer reads as let-it-through. An id left out of the map means the
   * lookup could not ask right now and the caller should try again later.
   * The answer describes the model, not a session, so the lookup caches for
   * the life of the runtime and a repeated ask spawns nothing. */
  async modelImageInputSupport(
    providerId: string,
    modelIds: readonly string[],
  ): Promise<ReadonlyMap<string, boolean | null>> {
    if (modelIds.length === 0) return new Map()
    const unknown = () => new Map(modelIds.map((modelId) => [modelId, null]))
    // Hosts key providers by the ids they were handed as strings; one this
    // runtime was not configured with is simply unknown, not an error.
    if (!Object.hasOwn(this.configs, providerId)) return unknown()
    const id = providerId as ProviderId
    const config = this.configs[id]
    if (config.kind !== 'acp' || !config.models?.imageInput) return unknown()
    let lookup = this.modelImageInputLookups.get(id)
    if (!lookup) {
      lookup = config.models.imageInput({
        command: acpCommandBin(config.command),
        log: this.host.log,
        ...(this.execFile ? { execFile: this.execFile } : {}),
      })
      this.modelImageInputLookups.set(id, lookup)
    }
    return lookup(modelIds)
  }

  /** Provider-level bootstrap in a throwaway process: spawn, `initialize`,
   * `authenticate`, then `session/list` on that same process. This replaces the
   * old `start()`, which spawned the one shared per-provider process.
   * Pseudo-threads (`desktop-bootstrap:*`, `session-metadata:*`) must come
   * through here — they never create session runtimes.
   *
   * `beginProbe` is registered *synchronously*, before the first await. The
   * health monitor's boot sweep declines to probe a provider that already has
   * an adopted probe open, so a caller that starts the bootstrap before
   * `health.start()` gets one CLI for both questions instead of two racing
   * ones. `AgentHost.startHealthMonitor` is the other half of that contract. */
  async probeProvider(args: RuntimeRoute): Promise<ProviderBootstrap> {
    this.rememberCwd(args)
    const probe = this.probeRuntime(args, true)
    // This *is* a health probe, in a throwaway process, right now. The monitor
    // adopts its outcome so the bootstrap does not spawn one CLI here and a
    // second one on the health loop moments later.
    const recorder = this.health.beginProbe(args.providerId)
    try {
      const result = await probe.probe()
      recorder.ok(result)
      return {
        result,
        sessions: await this.bootstrapSessions(args, probe, result),
        commands: result.commands,
        models: result.models,
        modes: result.modes,
      }
    } catch (error) {
      recorder.failed(error)
      throw error
    } finally {
      await probe.dispose()
    }
  }

  /** A provider's plan limits, read in a throwaway, never-prompted process.
   *
   * Silent (no handshake events) and never borrowed from a live session: a
   * read takes up to a minute and must not sit on a runtime a turn is using.
   * `unsupported` for a provider whose probe has no route to its limits. */
  async readUsageLimits(args: RuntimeRoute): Promise<UsageLimitsResult> {
    // A usage read starts the provider's CLI on the stored sign-in too.
    this.assertNotHeld(args.providerId)
    const probe = this.probeRuntime(args, false)
    const reads = this.usageReads.get(args.providerId) ?? new Set<ProbeRuntime>()
    reads.add(probe)
    this.usageReads.set(args.providerId, reads)
    try {
      if (!probe.readUsageLimits) return { outcome: 'unsupported' }
      return await probe.readUsageLimits()
    } finally {
      reads.delete(probe)
      await probe.dispose()
    }
  }

  /** `session/list` on the process that has just finished the handshake.
   *
   * A completed handshake is `session/list`'s only prerequisite, and this probe
   * has one — so asking here costs a ~55ms read, where leaving it to
   * `listSessions` costs a whole second CLI (~9s, ~230 MB) spawned purely to
   * redo a handshake this process already did. Failure is swallowed: a title
   * refresh nobody explicitly asked for must not fail the bootstrap that the
   * renderer reads as "provider ready". */
  private async bootstrapSessions(
    args: RuntimeRoute,
    probe: ProbeRuntime,
    result: ProbeResult,
  ): Promise<ProviderSessionInfo[] | undefined> {
    if (!result.sessionListAdvertised) return undefined
    if (!this.configs[args.providerId].capabilities.canListSessions) return undefined
    try {
      return await probe.listSessions(args.cwd)
    } catch (error) {
      this.host.log({
        scope: 'agent-runtime',
        level: 'warn',
        message: 'Could not list sessions on the bootstrap probe',
        data: {
          providerId: args.providerId,
          error: error instanceof Error ? error.message : String(error),
        },
      })
      return undefined
    }
  }

  /** `session/list` for a provider + directory.
   *
   * Prefers a live runtime already pointed at that directory. This runs after
   * every completed prompt, and after a prompt completes that thread's runtime
   * is alive by definition — so the common case costs one ~55ms read on a
   * process that is already up, instead of a full CLI spawn (~4.4s, ~141 MB)
   * that is thrown away immediately. `session/list` touches no model or config
   * state, so borrowing cannot perturb the user's session; a health probe,
   * which does write config on Cursor, never borrows (invariant 9).
   *
   * Falls back to a throwaway probe when nothing is live — the bootstrap case,
   * where there is no thread at all. */
  async listSessions(args: RuntimeRoute): Promise<ProviderSessionInfo[]> {
    this.require(args, 'canListSessions', 'list sessions')
    this.rememberCwd(args)
    const live = this.liveListSessionsRuntime(args)
    if (live) {
      // Deliberately no `touch`. This borrows *another* thread's process, and
      // the borrowed thread did nothing — a title refresh runs after every
      // completed prompt anywhere in the workspace, so touching here would
      // reset the idle clock of an untouched thread every few minutes and pin
      // its ~230 MB for as long as the workspace is in use. The reaper's
      // signal has to stay "this thread was used".
      return live.runtime.listSessions()
    }
    // Silent: this runs after every completed prompt, and re-emitting the
    // handshake events each time would spam the renderer's chrome-event feed.
    const probe = this.probeRuntime(args, false)
    try {
      return await probe.listSessions(args.cwd)
    } finally {
      await probe.dispose()
    }
  }

  /** A started runtime for this provider in this directory whose own
   * `initialize` advertised `session/list`. Idle runtimes are preferred over
   * ones mid-turn; a runtime still starting has no usable connection yet. */
  private liveListSessionsRuntime(args: RuntimeRoute): SessionRuntimeEntry | undefined {
    const candidates = this.registry
      .forProvider(args.providerId)
      .filter(
        (entry) =>
          entry.cwd === args.cwd &&
          entry.runtime.phase === 'ready' &&
          entry.runtime.listSessionsAdvertised,
      )
    return candidates.find((entry) => entry.activeTurn === null) ?? candidates[0]
  }

  private rememberCwd(args: RuntimeRoute): void {
    if (args.cwd.length > 0) this.lastCwdByProvider.set(args.providerId, args.cwd)
  }

  private probeRuntime(args: RuntimeRoute, emitEvents: boolean): ProbeRuntime {
    return this.probes.create(args.providerId, args.cwd, {
      threadId: args.threadId,
      ...(args.workspaceId ? { workspaceId: args.workspaceId } : {}),
      ...(emitEvents
        ? { onEvent: (event: BackendEvent) => this.forward(args.providerId, event) }
        : {}),
    })
  }

  // ------------------------------------------------------------------ session

  async ensureSession(args: RuntimeSessionArgs): Promise<SessionResult> {
    return this.openSession(args, true)
  }

  /** `ensureSession`, with control over whether desired config is reconciled
   * against an already-live runtime here.
   *
   * `reconcile: false` is for `prompt`, which reconciles inside the runtime
   * atomically with dispatch. Doing it here as well would be a second,
   * *earlier* apply against a process that may still be streaming somebody
   * else's turn — the write is wasted, and on Cursor it costs 1.4–3.0s. A cold
   * start still applies the spec's config during bootstrap either way. */
  private async openSession(args: RuntimeSessionArgs, reconcile: boolean): Promise<SessionResult> {
    if (isPseudoThreadId(args.threadId))
      throw new Error(
        `${args.threadId} is a pseudo-thread and cannot own a session runtime; use a probe`,
      )
    this.bindProvider(args.threadId, args.providerId)
    if (args.sessionId) this.require(args, 'canLoadSession', 'load session')
    const desired = this.desiredFor(args)
    const opening = this.startOrRebind(args, this.desiredFor(args, 'start'))
    this.opening.set(args.threadId, opening)
    void opening.then(
      () => this.forgetOpening(args.threadId, opening),
      () => this.forgetOpening(args.threadId, opening),
    )
    const result = await opening
    this.remember(args, result.sessionId)
    // A runtime applies `desiredConfig` once at start; a *reused* one never
    // saw it. Reconciling here covers both, and the applied-state cache makes
    // the reused case free whenever the agent already reports the desired
    // values. Failures propagate: a prompt must never run on a model other
    // than the one the composer shows.
    if (reconcile && desired) await this.entry(args).runtime.applyDesiredConfig(desired)
    return result
  }

  private forgetOpening(threadId: string, opening: Promise<unknown>): void {
    if (this.opening.get(threadId) === opening) this.opening.delete(threadId)
  }

  /** The desired config to open this session with: the host's durable
   * preference for this session, with the caller's opinion (a plan build's
   * mode, a job's per-message override) laid over it field by field.
   *
   * Falling back to the host is what makes every entry point — a prompt, a
   * `set_model` respawn, `acp:load-session` — configure a fresh process the
   * same way, without any of them having to remember to pass it. Merging
   * rather than replacing is what keeps a caller that only has an opinion
   * about the mode from cold-starting the process on the CLI's default model.
   *
   * The host's mode is for `'start'` only. It restores a new process to where
   * the session was; a live process is already there, because it changes mode
   * only through `setMode` and its own switches. Re-sending it before every
   * prompt would cost a blind `session/set_mode` per message on agents with no
   * mode option to read back, and could only ever reassert a stale answer. A
   * caller's mode (a plan build) still rides every call it is passed to. */
  private desiredFor(
    args: RuntimeSessionArgs,
    phase: 'start' | 'live' = 'live',
  ): DesiredSessionConfig | undefined {
    const durable = this.durableDesired(args)
    const base = phase === 'start' ? durable : withoutMode(durable)
    const desired = mergeDesired(base, args.desiredConfig)
    return desired ? this.supported(args.providerId, desired) : undefined
  }

  private durableDesired(args: RuntimeRoute): DesiredSessionConfig | undefined {
    const workspacePath = args.workspaceId ?? args.cwd
    if (!workspacePath) return undefined
    return this.host.desiredSessionConfig?.({
      providerId: args.providerId,
      workspacePath,
      threadId: args.threadId,
    })
  }

  /** What the host wants this session's agent told, asked as the process is
   * opened, like `durableDesired`: a process started later asks again, so a
   * change on the host's side reaches the next process, never a live one.
   * A host that throws here costs the agent its instructions, not its start. */
  private instructionsFor(args: RuntimeRoute): string | undefined {
    const workspacePath = args.workspaceId ?? args.cwd
    if (!workspacePath || !this.host.sessionInstructions) return undefined
    try {
      const text = this.host.sessionInstructions({
        providerId: args.providerId,
        workspacePath,
        threadId: args.threadId,
      })
      return text?.trim() ? text : undefined
    } catch (error) {
      this.host.log({
        scope: 'agent-runtime',
        level: 'warn',
        message: 'Session instructions could not be read; starting without them',
        data: { providerId: args.providerId, error: String(error) },
      })
      return undefined
    }
  }

  /** Record what a respawn of this thread would need. Called on every
   * successful `ensureSession`, which is the only place all of it is known. */
  private remember(args: RuntimeSessionArgs, sessionId: string): void {
    const previous = this.resumes.get(args.threadId)
    this.resumes.set(args.threadId, {
      providerId: args.providerId,
      workspaceId: args.workspaceId,
      cwd: args.cwd,
      sessionId,
      // A cursor only ever arrives from the wire, so an absent one on this
      // call means "nothing newer", not "reset to nothing".
      resumeCursor: args.resumeCursor ?? previous?.resumeCursor,
    })
  }

  private async startOrRebind(
    args: RuntimeSessionArgs,
    desired: DesiredSessionConfig | undefined,
  ): Promise<SessionResult> {
    this.rememberCwd(args)
    const rebound = await this.rebind(args)
    if (rebound) return rebound
    // Only a spawn is refused on a held provider: a live process in the same
    // folder is reused, and a rebind (above) starts nothing. A live process in
    // another folder would be replaced by a new one, which is a spawn.
    const live = this.registry.get(args.threadId)
    const reused =
      live !== undefined &&
      live.providerId === args.providerId &&
      live.cwd === args.cwd &&
      isRuntimeAlive(live.runtime.phase)
    if (!reused) this.assertNotHeld(args.providerId)
    const instructions = this.instructionsFor(args)
    try {
      const started = await this.registry.ensureStarted({
        threadId: args.threadId,
        providerId: args.providerId,
        workspaceId: args.workspaceId,
        cwd: args.cwd,
        sessionId: args.sessionId,
        ...(args.load ? { load: args.load } : {}),
        resumeCursor: args.resumeCursor,
        ...(desired ? { desiredConfig: desired } : {}),
        ...(instructions ? { instructions } : {}),
        ...(args.title ? { title: args.title } : {}),
      })
      // Spawn, handshake, auth and session bootstrap all just succeeded
      // against this CLI. That is a stronger and more recent observation than
      // any probe, so it clears an earlier crash.
      this.health.observeRuntimeStarted(args.providerId)
      return started.result
    } catch (error) {
      // The monitor decides whether this says anything about the provider:
      // a start that ran out of time does not.
      this.health.observeRuntimeStartFailed(args.providerId, error)
      throw error
    }
  }

  /** Reconcile durable user intent against a live runtime's applied state.
   * Errors propagate; only writes the provider has no operation for at all are
   * dropped. */
  async applyDesiredConfig(args: RuntimeRoute, desired: DesiredSessionConfig): Promise<void> {
    const supported = this.supported(args.providerId, desired)
    if (!supported) return
    const entry = await this.liveEntry(args)
    await entry.runtime.applyDesiredConfig(supported)
  }

  /** Desired config minus what the provider advertises no operation for. A
   * provider without `canSetConfigOption` has no way to honour remembered
   * values, and failing every message over that would help nobody. */
  private supported(
    providerId: ProviderId,
    desired: DesiredSessionConfig,
  ): DesiredSessionConfig | undefined {
    const capabilities = this.configs[providerId].capabilities
    const supported: DesiredSessionConfig = {
      ...(desired.modelId !== undefined && capabilities.canSetModel
        ? { modelId: desired.modelId }
        : {}),
      ...(desired.modeId !== undefined && capabilities.canSetMode
        ? { modeId: desired.modeId }
        : {}),
      ...(desired.values && capabilities.canSetConfigOption ? { values: desired.values } : {}),
    }
    return Object.keys(supported).length > 0 ? supported : undefined
  }

  /** `create_session` creates a session under a provisional thread id and then
   * asks for it again under the created session's id. That is a rename, not a
   * second session: move the live runtime instead of spawning another process
   * and reloading the transcript. */
  private async rebind(args: RuntimeSessionArgs): Promise<SessionResult | undefined> {
    if (!args.sessionId || this.registry.get(args.threadId)) return undefined
    const owner = this.registry.findBySession(args.providerId, args.sessionId)
    if (!owner || owner.cwd !== args.cwd) return undefined
    const provisional = owner.threadId
    const moved = this.registry.rekey(owner.threadId, args.threadId, args.workspaceId)
    if (!moved) {
      // The rename lost a race — something took the permanent thread id while
      // this was deciding. Falling through would start a *second* process and
      // point it at the ACP session the provisional runtime is already
      // holding: two children, one session, both convinced they own it. Stop
      // the provisional one first so whatever runs under the permanent id
      // loads the session as its sole owner.
      this.host.log({
        scope: 'agent-runtime',
        level: 'warn',
        message: 'Could not rekey a provisional session runtime; stopping it instead',
        data: { providerId: args.providerId, from: provisional, to: args.threadId },
      })
      await this.registry.remove(provisional, { reason: 'superseded' })
      this.forgetThread(provisional)
      return undefined
    }
    // The provisional thread id is dead the moment the runtime moves off it;
    // its bookkeeping would otherwise sit in these maps for the whole run, one
    // leaked uuid per session the user creates.
    this.forgetThread(provisional)
    return {
      sessionId: args.sessionId,
      state: 'reused',
      resumeCursor: moved.runtime.resumeCursor,
    }
  }

  /** Drop every trace of a thread id that can never be used again. */
  private forgetThread(threadId: string): void {
    this.resumes.delete(threadId)
    this.threadProviders.delete(threadId)
    this.sequences.delete(threadId)
    this.activeMessageIds.delete(threadId)
    this.subtaskMessageIds.delete(threadId)
    this.promptQueues.delete(threadId)
  }

  ensureThreadSession(args: RuntimeSessionArgs): Promise<SessionResult> {
    return this.ensureSession(args)
  }

  /** Queue one turn for a thread.
   *
   * The desired config travels *with* the prompt into the runtime, where it is
   * applied inside the same critical section that dispatches `session/prompt`.
   * It is deliberately not applied here: this method returns as soon as the
   * prompt is queued, and a turn already in flight can hold the queue for
   * minutes. Applying config here and dispatching later means a second prompt
   * arriving in between decides what model the first one runs on. */
  async prompt(
    args: RuntimeSessionArgs & PromptArgs,
  ): Promise<SessionResult> {
    // An operation runs only on a provider that offers it: anywhere else the
    // command would reach the agent as a prompt it was never meant to be.
    const operation = args.operation
    if (operation && !this.configs[args.providerId].capabilities.operations?.includes(operation.kind))
      this.missing(args, 'operations', `run ${operation.kind}`)
    // Counted before anything is awaited: a Stop pressed while the session is
    // still opening (a cold start or resume can take a minute) finds it, and
    // it is never sent (`cancel`).
    const pending: UndispatchedPrompt = { cancelled: false }
    const key = args.threadId
    const waiting = this.undispatched.get(key) ?? new Set<UndispatchedPrompt>()
    waiting.add(pending)
    this.undispatched.set(key, waiting)
    let session: SessionResult
    try {
      session = await this.openSession(args, false)
    } catch (error) {
      this.dispatchedPrompt(key, pending)
      throw error
    }
    const previous = this.promptQueues.get(key) ?? Promise.resolve()
    const run = previous
      .catch(() => undefined)
      .then(() => this.runPrompt(args, pending))
      .finally(() => this.dispatchedPrompt(key, pending))
    const queued = run.finally(() => {
      if (this.promptQueues.get(key) === queued) this.promptQueues.delete(key)
    })
    this.promptQueues.set(key, queued)
    // `await run` is the caller's failure path. `queued` is a second branch
    // (the finally wrapper) that would otherwise reject unhandled when a
    // provider turn fails — vitest reports that as an error after the test
    // has already caught `prompt()`.
    void queued.catch(() => undefined)
    await run
    return session
  }

  private async runPrompt(
    args: RuntimeSessionArgs & PromptArgs,
    pending: UndispatchedPrompt,
  ): Promise<void> {
    const userMessageId = args.userMessageId ?? `agent_usr_${crypto.randomUUID()}`
    if (pending.cancelled) return this.endUndispatched(args, userMessageId)
    // The process this prompt was queued behind may be gone by now (a
    // cancelled turn whose process was replaced, a crash): reopen the
    // session the way any other use of a dead thread does.
    const existing = this.registry.get(args.threadId)
    const entry =
      existing && isRuntimeAlive(existing.runtime.phase)
        ? this.entry(args)
        : await this.liveEntry(args)
    if (pending.cancelled)
      return this.endUndispatched(args, userMessageId, entry.runtime.sessionId)
    // Re-resolved here rather than reused from `openSession`: this runs when
    // the turn ahead of it has finished, which may be minutes later, and the
    // answer that matters is the one that is current at dispatch.
    const desired = this.desiredFor(args)
    this.registry.beginTurn(args.threadId, { userMessageId, startedAt: Date.now() })
    // Handed to the process from here: a cancel now goes to it, which stops
    // the prompt itself where the provider can (`config.cancel`).
    this.dispatchedPrompt(args.threadId, pending)
    try {
      await entry.runtime.prompt({
        prompt: args.prompt,
        userMessageId,
        ...(desired ? { desiredConfig: desired } : {}),
        ...(args.operation ? { operation: args.operation } : {}),
      })
    } finally {
      this.registry.endTurn(args.threadId)
    }
  }

  /** Prompts accepted for each thread and not yet handed to its process, in
   * the order they were accepted. */
  private readonly undispatched = new Map<string, Set<UndispatchedPrompt>>()

  private dispatchedPrompt(threadId: string, pending: UndispatchedPrompt): void {
    const waiting = this.undispatched.get(threadId)
    if (!waiting) return
    waiting.delete(pending)
    if (waiting.size === 0) this.undispatched.delete(threadId)
  }

  /** A prompt cancelled before it reached the agent: its turn opens and ends
   * here, as cancelled, so whoever waits on it sees it end; nothing is sent. */
  private endUndispatched(
    args: RuntimeSessionArgs & PromptArgs,
    userMessageId: string,
    sessionId: string | undefined = args.sessionId,
  ): void {
    const route = { threadId: args.threadId, workspaceId: args.workspaceId, sessionId }
    this.forward(args.providerId, {
      ...route,
      category: 'lifecycle',
      event: 'prompt_started',
      data: { prompt: args.prompt.text, userMessageId, attachments: args.prompt.attachments },
    } as BackendEvent)
    this.forward(args.providerId, {
      ...route,
      category: 'lifecycle',
      event: 'prompt_completed',
      data: { stopReason: 'cancelled' },
    } as BackendEvent)
  }

  sendPrompt(args: RuntimeSessionArgs & PromptArgs): Promise<SessionResult> {
    return this.prompt(args)
  }
  /** Wait until the current prompt for a thread has fully settled. Interactive
   * review responses use this before changing mode and starting a follow-up. */
  async waitForPromptIdle(threadId: string): Promise<void> {
    const pending = this.promptQueues.get(threadId)
    if (pending) await pending.catch(() => undefined)
  }
  /** Cancel the turn in flight on a thread.
   *
   * Unlike the config setters this deliberately does **not** respawn a missing
   * runtime. No in-flight prompt can exist without a registry entry: the
   * registry drops an entry in the same tick its process dies (invariant 5) —
   * which rejects the outstanding `session/prompt` — the reaper never touches
   * a runtime with an active turn (invariant 10), and neither does LRU
   * eviction. So a cancel with no entry has provably nothing to cancel, and
   * spawning a ~141 MB process for ~10.2s to send `session/cancel` into an
   * idle session would leave the user with a CLI they never asked for as the
   * result of pressing Stop. It resolves instead of throwing, which is the
   * part Phase 1 flagged as the gap. */
  async cancel(args: RuntimeRoute & { sessionId: string }): Promise<void> {
    this.require(args, 'canCancelPrompt', 'cancel prompt')
    const entry = this.registry.get(args.threadId)
    // No turn on the process: the turn being stopped is the first prompt not
    // yet handed to it (its session still opening, a cold start or resume,
    // or its process being reopened). It is stopped here, for every
    // provider, and ends as cancelled without being sent. Prompts queued
    // behind it are not this turn and still run, as they do behind a turn
    // the agent cancels.
    const first = this.undispatched.get(args.threadId)?.values().next().value
    if (first && (!entry || entry.activeTurn === null)) {
      first.cancelled = true
      // An idle agent has nothing more to cancel.
      if (!entry || entry.runtime.busy !== true) return
    }
    if (!entry || !isRuntimeAlive(entry.runtime.phase)) {
      this.host.log({
        scope: 'agent-runtime',
        level: 'info',
        message: 'Ignoring a cancel for a thread with no live process',
        data: { providerId: args.providerId, threadId: args.threadId },
      })
      return
    }
    await entry.runtime.cancel()
  }
  cancelPrompt(args: RuntimeRoute & { sessionId: string }): Promise<void> {
    return this.cancel(args)
  }

  /** Add a message to the turn in flight on a thread (`canSteer`).
   *
   * Bypasses the prompt queue on purpose: that queue holds prompts back until
   * the turn ahead of them ends, and a steer exists to reach the turn that is
   * running. Like `cancel`, it never respawns: a thread with no live process
   * has no turn to steer. Resolves once the provider holds the message; the
   * runtime's `steer_*` events say what became of it. */
  async steer(
    args: RuntimeRoute & { sessionId: string; prompt: PromptInput; steerId: string },
  ): Promise<void> {
    // Refused quietly, not through `require`: its `capability_missing` event
    // ends the turn in flight, and a steer that cannot be made must leave
    // that turn running (the host queues the message instead).
    if (!this.configs[args.providerId].capabilities.canSteer)
      throw new CapabilityMissingError(args.providerId, 'canSteer', 'steer a turn')
    const entry = this.registry.get(args.threadId)
    const steer = entry?.runtime.steer?.bind(entry.runtime)
    if (!entry || !isRuntimeAlive(entry.runtime.phase) || !steer)
      throw new Error(`No turn to steer on thread ${args.threadId}`)
    await steer({ prompt: args.prompt, steerId: args.steerId })
  }

  /** Take a steered message back from the provider, if it still holds it.
   *
   * True when it was dropped unread (its `steer_withdrawn` event has gone
   * out); false when the provider already started it, or there is no live
   * process holding it. Never respawns, like `steer`. */
  async withdrawSteer(
    args: RuntimeRoute & { sessionId: string; steerId: string },
  ): Promise<boolean> {
    const entry = this.registry.get(args.threadId)
    if (!entry || entry.providerId !== args.providerId || !isRuntimeAlive(entry.runtime.phase))
      return false
    return (await entry.runtime.withdrawSteer?.(args.steerId)) ?? false
  }

  /** Stop background tasks on a thread: the ones named, or every live one.
   *
   * Like `cancel`, this never respawns a missing runtime. Background tasks are
   * children of the provider process, so a thread with no live process has
   * none left to stop. A provider without `supportsBackgroundTasks` has none
   * to stop either. */
  async stopBackgroundTasks(args: RuntimeRoute & { taskIds?: readonly string[] }): Promise<void> {
    if (!this.configs[args.providerId].capabilities.supportsBackgroundTasks) return
    const entry = this.registry.get(args.threadId)
    if (!entry || entry.providerId !== args.providerId || !isRuntimeAlive(entry.runtime.phase))
      return
    await entry.runtime.stopBackgroundTasks?.(args.taskIds)
  }

  /** Stop one subagent on a thread, by the `taskId` its `subtask_update` named.
   *
   * Never respawns: a subagent runs inside the provider process, so a thread
   * with no live process has none left to stop. Throws when the provider
   * cannot stop one subagent alone. */
  async stopSubtask(args: RuntimeRoute & { taskId: string }): Promise<void> {
    const entry = this.registry.get(args.threadId)
    if (!entry || entry.providerId !== args.providerId || !isRuntimeAlive(entry.runtime.phase))
      return
    if (!entry.runtime.stopSubtask)
      throw new Error(`Provider ${args.providerId} cannot stop one subagent`)
    await entry.runtime.stopSubtask(args.taskId)
  }

  /** Stop every live session process of a provider, for a change that
   * pulls the ground from under them (a sign-in or sign-out replacing the
   * credential they started with). A turn in flight is stopped with it.
   * Threads stay: each respawns and resumes on its next use. Starts still
   * opening are waited for and stopped too. Resolves with how many were
   * stopped. Pair with `holdProvider`, or a client can start a session again
   * before the change is done. */
  async stopProviderRuntimes(providerId: ProviderId): Promise<number> {
    // Only this provider's starts: another provider's slow start is none of
    // a sign-in's business, and waiting on it would hold the sign-in up.
    const openings = [...this.opening].flatMap(([threadId, opening]) =>
      this.threadProviders.get(threadId) === providerId ? [opening] : [],
    )
    await Promise.all(openings.map((opening) => opening.catch(() => undefined)))
    // A usage read already running (Antigravity's `/usage` print) runs the
    // CLI on the stored sign-in too: end it, and wait until its process is
    // gone, so a sign-out never runs beside it.
    await Promise.all(
      [...(this.usageReads.get(providerId) ?? [])].map((probe) =>
        probe.dispose().catch(() => undefined),
      ),
    )
    const entries = this.registry.forProvider(providerId)
    await Promise.all(
      entries.map((entry) =>
        this.registry.remove(entry.threadId, { reason: 'credential_changed' }),
      ),
    )
    return entries.length
  }

  /** Refuse every new session (and usage read) on a provider until the
   * returned release is called: `ProviderHeldError` with `message`, which a
   * retry after the change gets past. Holds nest; the provider opens again
   * once every hold is released. Release is idempotent. Live processes are
   * not touched; stop them with `stopProviderRuntimes` once held. */
  holdProvider(providerId: ProviderId, message: string): () => void {
    const holds = this.holds.get(providerId) ?? []
    const hold = { message }
    this.holds.set(providerId, [...holds, hold])
    let released = false
    return () => {
      if (released) return
      released = true
      const rest = (this.holds.get(providerId) ?? []).filter((item) => item !== hold)
      if (rest.length > 0) this.holds.set(providerId, rest)
      else this.holds.delete(providerId)
    }
  }

  /** Whether `holdProvider` holds the provider now. */
  isProviderHeld(providerId: ProviderId): boolean {
    return this.holds.has(providerId)
  }

  private assertNotHeld(providerId: ProviderId): void {
    const hold = this.holds.get(providerId)?.at(-1)
    if (hold) throw new ProviderHeldError(providerId, hold.message)
  }

  /** The thread is gone for good — the user deleted the session.
   *
   * Stops its process now rather than leaving a CLI holding a session nobody
   * can reach until the idle reaper notices half an hour later, and forgets
   * every map entry keyed by the dead thread id. Resolves once the child is
   * actually gone; a thread with no runtime is a no-op, not an error. */
  async closeThread(args: { providerId: ProviderId; threadId: string }): Promise<void> {
    const entry = this.registry.get(args.threadId)
    if (entry && entry.providerId === args.providerId)
      await this.registry.remove(args.threadId, { reason: 'session_deleted' })
    this.forgetThread(args.threadId)
  }

  /** The title openmanager now shows for a thread's session, to a provider
   * that keeps names of its own (Codex: `thread/name/set`).
   *
   * Never respawns, like `cancel`: a thread with no live process gets the
   * title when one next starts (`RuntimeSessionArgs.title`), so a rename
   * never costs a process. Best-effort; a provider that refuses is logged
   * by its runtime. */
  async setSessionTitle(args: {
    providerId: ProviderId
    threadId: string
    title: string
  }): Promise<void> {
    const entry = this.registry.get(args.threadId)
    if (!entry || entry.providerId !== args.providerId || !isRuntimeAlive(entry.runtime.phase))
      return
    await entry.runtime.setTitle?.(args.title)
  }

  /** The user deleted the session: put its provider session away where the
   * provider keeps ones nobody uses (Codex archives its thread, never
   * deleting it), then stop the thread's process as `closeThread` does.
   *
   * A start or stop already under way for the thread is waited for first, so
   * the choice below is made against what will stay. A live runtime archives
   * on its own connection (its turn interrupted first), since Codex refuses
   * the thread to any other process while one holds it; with none, the
   * environment's Codex service process archives `sessionId`, which is work
   * outside sessions: one process serves every such archive, so deleting a
   * project's worth of sessions starts at most one app-server. With neither
   * a live runtime nor a `sessionId` (the provider never got the session),
   * or for a provider with no archive, the thread is only closed and nothing
   * is built. A failed archive is logged and the thread is closed anyway:
   * the session is gone from openmanager whatever the provider says. */
  async retireSession(args: RuntimeRoute & { sessionId?: string }): Promise<void> {
    // An open that has not reached the registry yet is a start all the same.
    await this.opening.get(args.threadId)?.catch(() => undefined)
    await this.registry.settled(args.threadId)
    const entry = this.registry.get(args.threadId)
    const live =
      entry && entry.providerId === args.providerId && isRuntimeAlive(entry.runtime.phase)
        ? entry.runtime
        : undefined
    const viaService = (sessionId: string | undefined) =>
      sessionId ? this.codexService(args.providerId)?.archiveThread(sessionId) : undefined
    try {
      if (live) {
        try {
          await live.archive?.()
        } catch (error) {
          // The runtime went away between the look and the archive (it was
          // replaced after an interrupt, or its process died). Once it is
          // gone no process holds the thread, so the service process can.
          if (live.phase === 'stopping' || error instanceof CodexConnectionClosedError)
            await live.exited
          if (isRuntimeAlive(live.phase)) throw error
          await viaService(live.sessionId ?? args.sessionId)
        }
      } else await viaService(args.sessionId)
    } catch (error) {
      this.host.log({
        scope: 'agent-runtime',
        level: 'warn',
        message: 'Could not archive the deleted session with its provider',
        data: {
          providerId: args.providerId,
          error: error instanceof Error ? error.message : String(error),
        },
      })
    }
    await this.closeThread(args)
  }

  /** Opens in flight per thread, from before they reach the registry. */
  private readonly opening = new Map<string, Promise<unknown>>()
  /** Usage reads in progress, by provider: `stopProviderRuntimes` ends them. */
  private readonly usageReads = new Map<ProviderId, Set<ProbeRuntime>>()
  /** `holdProvider`'s holds, by provider, newest last. */
  private readonly holds = new Map<ProviderId, Array<{ message: string }>>()

  // Permissions and raw extension requests live entirely in the app-wide
  // brokers, keyed by requestId; only questions and plans need the runtime that
  // holds the provider-specific adapter for the request.
  respondPermission(args: {
    providerId: ProviderId
    requestId: string
    outcome: PermissionOutcome
  }): boolean {
    if (!this.permissions.respond(args.requestId, args.outcome))
      throw new Error('Permission request not found or already resolved')
    return true
  }
  respondExtension(args: {
    providerId: ProviderId
    requestId: string
    response: unknown
  }): boolean {
    if (!this.interactions.respond(args.requestId, args.response))
      throw new Error('Extension request not found or already resolved')
    return true
  }
  respondQuestion(args: {
    providerId: ProviderId
    requestId: string
    outcome: QuestionOutcome
  }): boolean {
    const found = this.anyRuntime(args.providerId, (runtime) =>
      runtime.respondQuestion(args.requestId, args.outcome),
    )
    if (!found) throw new Error('Question not found or already resolved')
    return true
  }
  respondPlan(args: {
    providerId: ProviderId
    requestId: string
    outcome: PlanReviewOutcome
  }): boolean {
    const found = this.anyRuntime(args.providerId, (runtime) =>
      runtime.respondPlan(args.requestId, args.outcome),
    )
    if (!found) throw new Error('Plan review not found or already resolved')
    return true
  }

  async setModel(args: RuntimeRoute & { sessionId: string; modelId: string }): Promise<void> {
    this.require(args, 'canSetModel', 'set model')
    const entry = await this.liveEntry(args)
    await entry.runtime.setModel(args.modelId)
  }
  setSessionModel(args: RuntimeRoute & { sessionId: string; modelId: string }): Promise<void> {
    return this.setModel(args)
  }
  async setMode(args: RuntimeRoute & { sessionId: string; modeId: string }): Promise<void> {
    this.require(args, 'canSetMode', 'set mode')
    const entry = await this.liveEntry(args)
    await entry.runtime.setMode(args.modeId)
  }
  setSessionMode(args: RuntimeRoute & { sessionId: string; modeId: string }): Promise<void> {
    return this.setMode(args)
  }
  async setConfigOption(
    args: RuntimeRoute & { sessionId: string; configId: string; value: string | boolean },
  ): Promise<void> {
    this.require(args, 'canSetConfigOption', 'set config option')
    const entry = await this.liveEntry(args)
    await entry.runtime.setConfigOption(args.configId, args.value)
  }
  setSessionConfigOption(
    args: RuntimeRoute & { sessionId: string; configId: string; value: string | boolean },
  ): Promise<void> {
    return this.setConfigOption(args)
  }

  /** Orderly app shutdown: stop the timers, settle everything pending, then
   * terminate every child and **wait for it to actually be gone**.
   *
   * The waiting is the point. `dispose()` delivers SIGTERM and returns, which
   * is fine for a test but not for app quit: if Electron exits before the
   * grace window, the SIGKILL escalation never fires and a CLI that ignored
   * SIGTERM is orphaned with no parent left to reap it. Runtimes mid-turn are
   * terminated too — a quit is a quit.
   *
   * Bounded by `SHUTDOWN_BUDGET_MS` so a child the OS will not kill cannot
   * hold the quit open indefinitely; blowing the budget is logged, not
   * thrown, because the app is on its way out and there is nobody to tell. */
  async shutdown(): Promise<void> {
    this.stopBackground()
    this.permissions.settleAll()
    this.interactions.settleAll()
    try {
      await withTimeout(
        // The probe the monitor was holding is a child like any other.
        Promise.all([
          this.registry.shutdown({ reason: 'disposed' }),
          this.health.drain(),
          ...[...this.codexServices.values()].map((service) => service.shutdown()),
        ]),
        SHUTDOWN_BUDGET_MS,
        () => new Error(`Session runtimes did not all exit within ${SHUTDOWN_BUDGET_MS}ms`),
      )
    } catch (error) {
      this.host.log({
        scope: 'agent-runtime',
        level: 'error',
        message: 'Shutdown budget elapsed with session runtimes still alive',
        data: { error: error instanceof Error ? error.message : String(error) },
      })
    }
    this.clearBookkeeping()
  }

  /** Synchronous best-effort teardown. Signals every child but does not wait;
   * app quit should use `shutdown()`. */
  dispose(): void {
    // App shutdown reports `runtime_disposed`; an individual runtime dying
    // reports `session_closed`, which is why the brokers settle first.
    this.stopBackground()
    this.permissions.settleAll()
    this.interactions.settleAll()
    this.registry.disposeAll()
    for (const service of this.codexServices.values()) service.dispose()
    this.clearBookkeeping()
  }
  disposeAll(): void {
    this.dispose()
  }

  private stopBackground(): void {
    this.reaper.stop()
    this.health.stop()
  }
  private clearBookkeeping(): void {
    this.catalogListeners.clear()
    this.promptQueues.clear()
    this.threadProviders.clear()
    this.activeMessageIds.clear()
    this.subtaskMessageIds.clear()
    this.resumes.clear()
  }

  /** The live runtime for a thread. Callers reach this only after
   * `ensureSession`, so a missing entry means the process died in between.
   *
   * The identity check is not decoration. `ensureSession` resolves to *an*
   * entry for the thread; only comparing provider and cwd proves it is the one
   * this caller asked for. Without it a caller that lost a race to a
   * concurrent ensure for another directory would happily prompt a process
   * rooted somewhere else, which is the same class of failure as sharing an
   * in-flight start. */
  private entry(args: RuntimeRoute): SessionRuntimeEntry {
    const entry = this.registry.get(args.threadId)
    if (!entry) throw new Error(`No live ${args.providerId} session for thread ${args.threadId}`)
    if (entry.providerId !== args.providerId || entry.cwd !== args.cwd)
      throw new Error(
        `Thread ${args.threadId} is running ${entry.providerId} in ${entry.cwd}, not ${args.providerId} in ${args.cwd}`,
      )
    return entry
  }

  /** The live runtime for a thread, respawning and resuming if its process is
   * gone.
   *
   * This is the recovery path for everything the reaper, the LRU cap or a
   * crash can take away. Lazy, like the reference architecture: nothing
   * supervises or auto-restarts, and a thread nobody touches again stays dead
   * and costs nothing. There is no retry limit and no backoff, because there
   * is no loop — one user action produces at most one respawn attempt, and a
   * failure surfaces as that action failing.
   *
   * `session/load` fails with "Session not found" for a session that was
   * created but never prompted; `AcpSessionRuntimeImpl.openSession` catches
   * that and falls back to `session/new`, so a never-prompted thread resumes
   * as an empty session instead of failing. */
  private async liveEntry(
    args: RuntimeRoute & { sessionId?: string },
  ): Promise<SessionRuntimeEntry> {
    const existing = this.registry.get(args.threadId)
    if (existing && isRuntimeAlive(existing.runtime.phase)) return existing

    const remembered = this.resumes.get(args.threadId)
    // Prefer the caller's session id: it comes from Convex `sessions.
    // externalId`, which survives an app restart that this map does not.
    const sessionId = args.sessionId ?? remembered?.sessionId
    const canLoad = this.configs[args.providerId].capabilities.canLoadSession
    this.host.log({
      scope: 'agent-runtime',
      level: 'info',
      message: 'Respawning a session runtime for a thread whose process is gone',
      data: {
        providerId: args.providerId,
        threadId: args.threadId,
        sessionId,
        resuming: Boolean(sessionId && canLoad),
      },
    })
    // Straight back through `ensureSession` so a respawn goes down exactly the
    // same path a cold start does — including re-applying desired config
    // against this process's own read-back state, which is what stops a
    // respawned Cursor inheriting the model left on disk by a dead process.
    // No desired config is carried here: `openSession` asks the host for the
    // current one, which is the only version that cannot be stale.
    await this.ensureSession({
      ...args,
      ...(sessionId && canLoad ? { sessionId } : {}),
      ...(remembered?.resumeCursor ? { resumeCursor: remembered.resumeCursor } : {}),
    })
    return this.entry(args)
  }
  /** requestIds are uuids, so the first runtime that recognises one owns it. */
  private anyRuntime(
    providerId: ProviderId,
    respond: (runtime: SessionRuntimeEntry['runtime']) => boolean,
  ): boolean {
    for (const entry of this.registry.forProvider(providerId)) {
      if (respond(entry.runtime)) return true
    }
    return false
  }
}
