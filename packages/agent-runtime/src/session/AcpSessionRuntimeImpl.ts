import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as acp from '@agentclientprotocol/sdk'
import { RequestError } from '@agentclientprotocol/sdk'
import {
  DEFAULT_ACCESS_MODE,
  PLAN_MODE_ID,
  isAccessModeId,
  normalizeModeId,
  type AccessModeId,
} from '@agentpack/contract'
import type {
  AuthMethod,
  ExtensionOutcome,
  ModeListing,
  PermissionOption,
  PermissionOutcome,
  PlanEntry,
  PlanReviewOutcome,
  PlanTodo,
  PromptInput,
  ProviderId,
  ProviderSessionInfo,
  QuestionOutcome,
  SessionConfigOption,
  SubtaskUpdate,
  ToolCall,
  ToolCallUpdate,
} from '@agentpack/contract'
import type {
  BackendEvent,
  BackendEventListener,
  BackendRoute,
  SessionResult,
} from '../backends/Backend.js'
import {
  parseAcpFormElicitation,
  type AcpFormQuestionAdapter,
} from '../backends/acp/elicitation.js'
import {
  ExtensionRegistry,
  subtaskStatusFromTool,
  type PlanAdapter,
  type PlanSnapshot,
  type QuestionAdapter,
} from '../backends/acp/extensions.js'
import { AuthRequiredError, SessionUnknownError } from '../core/errors.js'
import type {
  InteractionBroker,
  InteractionKind,
  InteractionOutcome,
} from '../core/InteractionBroker.js'
import type { PermissionBroker } from '../core/PermissionBroker.js'
import type { HostDeps } from '../host.js'
import type { RemoteAgentTools } from '../tools/agent-tools.js'
import { OpenCodeQuestions, type OpenCodeQuestionRequest } from '../providers/opencode-questions.js'
import {
  requireAcpConfig,
  type AcpHandshakeMethod,
  type AcpPermissionQuestion,
  type AcpProviderConfig,
  type AcpSessionAdapter,
  type AcpSubtaskReport,
  type AcpTurn,
  type AcpTurnOutcome,
  type ProviderConfig,
} from '../providers/index.js'
import {
  resolveAcpLaunch,
  resolveStateDir,
  type ResolvedAcpLaunch,
} from '../providers/acp-launch.js'
import type { AcpConnection, AcpConnectionFactory } from './AcpConnection.js'
import {
  accessApproves,
  accessLevelOf,
  agentModeForAccess,
  initialAccessLevel,
  presentAccessModes,
  presentedAccessMode,
  type AcpAccessLevel,
} from './access-modes.js'
import type { SessionRuntime, SessionRuntimeFactory, SessionRuntimeSpec } from './SessionRuntime.js'
import {
  AppliedConfigCache,
  configValueAdvertised,
  configValueMatches,
  type AppliedSessionState,
  type ConfigApplyDecision,
} from './AppliedConfigCache.js'
import { DEFAULT_RUNTIME_TIMEOUTS, type RuntimeTimeouts } from './constants.js'
import { RpcTimeoutError, withTimeout } from './timeout.js'
import { problemFromMessage } from './problems.js'
import type { SessionInitialState } from './wire.js'
import type {
  DesiredSessionConfig,
  ProcessExit,
  SessionRuntimeExit,
  SessionRuntimePhase,
  TerminationRequest,
  ThreadId,
} from './lifecycle.js'
import {
  ACP_ELICITATION_METHOD,
  PLAN_REVIEW_TIMEOUT_MS,
  agentInfo,
  authMethods,
  authRequiredBy,
  contentBlock,
  errorCode,
  errorMessage,
  initialState,
  initializeRequest,
  isSessionNotFound,
  listSessionsPaged,
  modeListingFromConfig,
  modelListingFromConfig,
  normalizeModeListing,
  normalizeModelListing,
  normalizePromptCapabilities,
  number,
  object,
  routeEvent,
  sessionIdOf,
  sessionListAdvertised,
  sessionResumeAdvertised,
  string,
  toolContent,
} from './wire.js'

/** How long a turn waits, after its prompt answered, for the adapter's
 * `turnOutcome` (a read of the agent's own files). Past this the turn is
 * reported as the agent answered it. */
export const TURN_OUTCOME_TIMEOUT_MS = 2_000
/** How long a prompt waits for the adapter's `turnStarting` before it is sent. */
export const TURN_START_TIMEOUT_MS = 1_000

/** What an ACP session runtime needs from the outside world.
 *
 * The two brokers are deliberately app-wide, not per-runtime: they are already
 * keyed by requestId and every pending record carries its own
 * providerId/threadId/workspaceId/sessionId, so `respondPermission(requestId,
 * …)` keeps working without a requestId -> thread lookup table. A runtime
 * settles only its own thread's requests when it exits. */
export type SessionRuntimeDeps = {
  config: AcpProviderConfig
  host: Pick<HostDeps, 'log' | 'onSessionTitle' | 'agentTools' | 'stateDir' | 'clientVersion'>
  permissions: PermissionBroker
  interactions: InteractionBroker
  /** Overrides for DEFAULT_RUNTIME_TIMEOUTS. */
  timeouts?: Partial<RuntimeTimeouts>
  /** Transport seam. Defaults to spawning `config.command`; tests inject a
   * fake so the runtime can be exercised without a CLI, instead of reaching
   * into private fields the way the current AcpBackend tests do. */
  connections?: AcpConnectionFactory
}

/** `SessionRuntime` plus the one mutation the registry needs.
 *
 * Invariant 4 keys the registry on the *thread* id, but `create_session`
 * genuinely renames a thread: the job worker creates a session under a
 * provisional uuid and then rebinds it to the ACP session id. The runtime
 * stamps every event with its thread id, so the rename has to reach it. */
export interface ManagedSessionRuntime extends SessionRuntime {
  rebindThread(threadId: ThreadId, workspaceId: string | undefined): void
}

export interface ManagedSessionRuntimeFactory extends SessionRuntimeFactory {
  create(spec: SessionRuntimeSpec): ManagedSessionRuntime
}

type QuestionContext =
  | { adapter: QuestionAdapter; params: unknown }
  | { elicitation: AcpFormQuestionAdapter }
  | { native: string }
  | { plan: PlanAdapter; params: unknown }
  | { permission: AcpPermissionQuestion }

/** A `tool_call` update as the contract's tool call. `toolName` only from
 * a provider's adapter (see `sessionUpdate`). */
function toolCallOf(update: Record<string, unknown>, toolName?: string): ToolCall {
  return {
    toolCallId: string(update.toolCallId) ?? '',
    title: string(update.title) ?? '',
    kind: update.kind as ToolCall['kind'],
    status: update.status as ToolCall['status'],
    rawInput: update.rawInput,
    rawOutput: update.rawOutput,
    content: Array.isArray(update.content) ? update.content.map(toolContent) : undefined,
    locations: update.locations as ToolCall['locations'],
    metadata: update._meta as ToolCall['metadata'],
    ...(toolName ? { toolName } : {}),
  }
}

/** A `tool_call_update` update as the contract's tool call update. */
function toolCallUpdateOf(update: Record<string, unknown>, toolName?: string): ToolCallUpdate {
  return {
    toolCallId: string(update.toolCallId) ?? '',
    title: string(update.title),
    kind: update.kind as ToolCallUpdate['kind'],
    status: update.status as ToolCallUpdate['status'],
    rawInput: update.rawInput,
    rawOutput: update.rawOutput,
    content: Array.isArray(update.content) ? update.content.map(toolContent) : [],
    locations: update.locations as ToolCallUpdate['locations'],
    metadata: update._meta as ToolCallUpdate['metadata'],
    ...(toolName ? { toolName } : {}),
  }
}

/** One child process, one ACP session, one thread.
 *
 * Everything here was `AcpBackend`, minus the multi-session bookkeeping: the
 * `SessionStore`, the provider-wide `promptTail` serialisation and the
 * `correlateSessionlessExtensionsToActivePrompt` quirk all existed only to
 * disambiguate several sessions sharing one process. */
export class AcpSessionRuntimeImpl implements ManagedSessionRuntime {
  readonly providerId: ProviderId
  readonly cwd: string
  readonly exited: Promise<SessionRuntimeExit>

  private threadIdValue: ThreadId
  private workspaceIdValue: string | undefined
  private phaseValue: SessionRuntimePhase = 'created'
  private sessionIdValue: string | undefined
  private resumeCursorValue: string | undefined
  /** The mode listing the agent last reported for this session, for agents
   * with no mode config option to read it back from. */
  private reportedModes: ModeListing | undefined
  private exitValue: SessionRuntimeExit | undefined
  private resolveExited!: (exit: SessionRuntimeExit) => void

  private transport: AcpConnection | null = null
  private startPromise: Promise<SessionResult> | null = null
  private startResult: SessionResult | undefined
  private stopRequest: TerminationRequest | undefined
  private nativeQuestions: OpenCodeQuestions | null = null
  private sessionListAdvertisedValue = false
  /** Whether `initialize` advertised `mcpCapabilities.http`. */
  private httpMcpAdvertised = false
  /** This session's grant to the host's tools, while the process lives. */
  private remoteTools: RemoteAgentTools | undefined
  /** Tail of the dispatch gate — see `withDispatchGate`. */
  private dispatchGate: Promise<unknown> = Promise.resolve()
  /** Whether the spec's instructions went into the agent's own config at
   * spawn (`instructionsEnv`), so no message needs to carry them. */
  private instructionsInConfig = false
  /** The private folder holding this process's instructions file, removed when it exits. */
  private instructionsDir: string | undefined
  /** The instructions block still to go ahead of this session's first
   * message: set when `session/new` created the session, cleared once a
   * prompt carrying it is dispatched. */
  private pendingInstructions: string | undefined
  /** How this process was started (`command.launch`), once it has been. */
  private launch: ResolvedAcpLaunch | undefined
  /** The agent's `initialize` response, for hooks that read what it offers. */
  private initializeResponse: Record<string, unknown> = {}
  /** Whether `initialize` advertised `sessionCapabilities.resume`. */
  private resumeAdvertised = false
  /** The access level the user is on, for an agent that runs the shared
   * levels (`config.access`): it is in force while the agent runs the
   * level's own mode, and comes back into force when the agent returns to
   * that mode (out of plan, say). Starts as the level the session asked for,
   * else the default. */
  private accessLevel: AccessModeId | undefined
  /** The turn in flight, settled however it ends. */
  private inFlightPrompt: Promise<unknown> | undefined
  /** Prompts called but not yet written to the wire. */
  private promptsDispatching = 0
  /** A cancel arrived while a prompt was still on its way to the wire. */
  private cancelBeforeDispatch = false
  /** The turn the cancel watchdog ended itself before replacing the process. */
  private abandonedTurn: Promise<unknown> | undefined
  /** Where provider-private state lives (`resolveStateDir`). */
  private readonly stateDir: string
  /** The read of a finished turn's outcome in progress (`turnOutcome`). */
  private outcomeRead: AbortController | undefined
  /** The catalog last handed to `models.remember`, to skip rewriting it. */
  private rememberedCatalog: string | undefined
  /** This process's view of the provider's wire quirks. */
  private readonly adapter: AcpSessionAdapter
  /** The name the host's MCP server is served to this agent under:
   * `agentTools.serverName`, or for a provider that asks for it
   * (`hostToolServerName: 'random'`) that name with a random suffix drawn
   * for this process, which no configuration written in advance can name. */
  private readonly hostServerName: string | undefined
  private readonly isAuthError: (error: unknown, phase: 'open' | 'turn') => boolean

  private readonly config: AcpProviderConfig
  private readonly host: Pick<
    HostDeps,
    'log' | 'onSessionTitle' | 'agentTools' | 'stateDir' | 'clientVersion'
  >
  private readonly permissions: PermissionBroker
  private readonly interactions: InteractionBroker
  private readonly connections: AcpConnectionFactory
  private readonly timeouts: RuntimeTimeouts
  private readonly extensions: ExtensionRegistry
  private readonly appliedCache = new AppliedConfigCache()
  private readonly listeners = new Set<BackendEventListener>()
  private readonly exitListeners = new Set<(exit: SessionRuntimeExit) => void>()
  private readonly questionContexts = new Map<string, QuestionContext>()
  /** toolCallIds claimed as subtasks. One session, so the id alone is unique. */
  private readonly subtaskToolIds = new Set<string>()
  private lastPlanTodos: PlanTodo[] = []

  constructor(
    private readonly spec: SessionRuntimeSpec,
    deps: SessionRuntimeDeps & { connections: AcpConnectionFactory },
  ) {
    this.providerId = spec.providerId
    this.cwd = spec.cwd
    this.threadIdValue = spec.threadId
    this.workspaceIdValue = spec.workspaceId
    this.config = deps.config
    this.accessLevel = deps.config.access
      ? initialAccessLevel(deps.config.access, spec.desiredConfig?.modeId)
      : undefined
    this.host = deps.host
    this.permissions = deps.permissions
    this.interactions = deps.interactions
    this.connections = deps.connections
    // A host's own budgets win over a provider's: they are what tests and a
    // deliberately configured host set.
    this.timeouts = { ...DEFAULT_RUNTIME_TIMEOUTS, ...deps.config.timeouts, ...deps.timeouts }
    this.extensions = new ExtensionRegistry(deps.config.extensions)
    const displayName = deps.host.agentTools?.serverName
    this.hostServerName =
      displayName !== undefined && deps.config.hostToolServerName === 'random'
        ? randomServerName(displayName)
        : displayName
    // The one place provider-private state lives for this runtime: the
    // adapter's context, every hook and the launch all use it.
    this.stateDir = resolveStateDir(deps.host.stateDir)
    this.adapter =
      deps.config.session?.({
        cwd: spec.cwd,
        stateDir: this.stateDir,
        ...(this.hostServerName !== undefined && displayName !== undefined
          ? { hostServerName: this.hostServerName, hostDisplayName: displayName }
          : {}),
      }) ?? {}
    this.isAuthError = authRequiredBy(deps.config.auth.isAuthRequired)
    this.exited = new Promise<SessionRuntimeExit>((resolve) => {
      this.resolveExited = resolve
    })
  }

  get threadId(): ThreadId {
    return this.threadIdValue
  }
  get workspaceId(): string | undefined {
    return this.workspaceIdValue
  }
  get phase(): SessionRuntimePhase {
    return this.phaseValue
  }
  get sessionId(): string | undefined {
    return this.sessionIdValue
  }
  get listSessionsAdvertised(): boolean {
    return this.sessionListAdvertisedValue
  }
  get applied(): AppliedSessionState | undefined {
    return this.appliedCache.state
  }
  get resumeCursor(): string | undefined {
    return this.resumeCursorValue
  }
  get exit(): SessionRuntimeExit | undefined {
    return this.exitValue
  }
  /** Working with no prompt in flight: subagents its agent runs detached
   * (Antigravity's) still at work in the background, which live in this
   * process and end with it. Keeps the reaper and LRU eviction off it (an
   * explicit stop still stops it); bounded by the watch giving up on one that
   * shows no work. */
  get busy(): boolean {
    const watch = this.adapter.subtaskWatch
    if (!watch?.background || this.exitValue) return false
    return (this.hook('subtaskWatch.background', () => watch.background?.().length ?? 0) ?? 0) > 0
  }

  rebindThread(threadId: ThreadId, workspaceId: string | undefined): void {
    const previous = this.threadIdValue
    this.threadIdValue = threadId
    if (workspaceId !== undefined) this.workspaceIdValue = workspaceId
    if (previous === threadId) return
    // Requests parked on the app-wide brokers were tagged with the old thread
    // id. Leaving them there means the `settleThread(providerId, threadId)`
    // this runtime issues when its process dies matches nothing, and the
    // caller waits out the broker's 5-minute timeout for a process that is
    // already gone.
    this.permissions.rekeyThread(this.providerId, previous, threadId, this.workspaceIdValue)
    this.interactions.rekeyThread(this.providerId, previous, threadId, this.workspaceIdValue)
  }

  /** Serialise everything that can change this session's agent-side config
   * against the dispatch of a prompt, on this runtime alone.
   *
   * Cursor binds a turn's model at the moment `session/prompt` is *dispatched*,
   * not when the request object is built, so "apply the desired config, then
   * dispatch" has to be one critical section. Without it: turn A is streaming,
   * prompt B applies model B and queues, prompt C applies model C and queues,
   * A ends and B dispatches on C's model.
   *
   * The gate is per-runtime, so two threads still stream concurrently
   * (invariant 12), and it is released the moment `session/prompt` has been
   * handed to the connection rather than when the turn completes: the SDK
   * appends every outbound message to one write queue synchronously inside the
   * send call, so any config write issued after the gate is released is
   * ordered behind the prompt on the wire and cannot affect it. Releasing at
   * dispatch is what keeps a `set_model` from blocking for the length of a
   * turn. */
  private withDispatchGate<T>(work: () => Promise<T>): Promise<T> {
    const run = this.dispatchGate.then(work, work)
    this.dispatchGate = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  events(listener: BackendEventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  onExit(listener: (exit: SessionRuntimeExit) => void): () => void {
    if (this.exitValue) listener(this.exitValue)
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<SessionResult> {
    if (this.phaseValue === 'stopping' || this.phaseValue === 'exited')
      throw new Error(`ACP runtime for ${this.providerId} has stopped`)
    if (this.startPromise) return this.startPromise
    if (this.startResult) return { ...this.startResult, state: 'reused' }
    this.phaseValue = 'starting'
    const run = this.bootstrap().then(
      (result) => {
        this.startResult = result
        this.phaseValue = 'ready'
        this.startPromise = null
        return result
      },
      async (error: unknown) => {
        this.startPromise = null
        await this.stop({ reason: 'start_failed' })
        throw error
      },
    )
    this.startPromise = run
    return run
  }

  private async bootstrap(): Promise<SessionResult> {
    await this.connect()
    const transport = this.transport
    if (!transport) throw new Error(`ACP runtime unavailable for ${this.providerId}`)
    // A CLI that dies mid-handshake leaves the RPC unanswered forever, which is
    // how `AcpBackend` hung on a missing binary. Liveness is known from the
    // child's own exit, so race the bootstrap against it.
    const died = transport.exited.then((exit) => {
      throw new Error(
        `${this.providerId} exited during startup (code ${exit.exitCode ?? 'null'}, signal ${exit.signal ?? 'none'})`,
      )
    })
    return Promise.race([this.handshakeAndOpen(), died])
  }

  private async handshakeAndOpen(): Promise<SessionResult> {
    await this.handshake()
    const result = await this.openSession()
    // The session response has just seeded the cache, so this reconciles
    // against freshly read-back state. It matters most on a cold Cursor
    // process, whose model/config state is process-global *and* restored from
    // disk: `session/new` can report a model left behind by an already-exited
    // process, and this is where that gets corrected.
    const { modeId, ...rest } = this.spec.desiredConfig ?? {}
    if (Object.keys(rest).length > 0) await this.applyDesiredConfig(rest)
    // An agent on the shared levels is always put in one, so a session that
    // asked for none (a new chat, a `spawn_agent` child) runs in the default
    // rather than in whatever the agent itself starts in.
    // An agent that lists no modes at all has none to put it in; its level
    // still decides what the host answers for it.
    const listsModes =
      (modeListingFromConfig(this.configOptions()) ?? this.reportedModes) !== undefined
    const startMode = modeId ?? (listsModes ? this.accessLevel : undefined)
    if (startMode !== undefined) await this.restoreMode(startMode)
    return result
  }

  /** `desired` without a model that only stands for "the agent's default"
   * (`models.placeholderId`): there is nothing to send for it. When it was
   * asked for, the composer is told the model the session really runs, which
   * replaces the placeholder there. */
  private withoutPlaceholderModel(desired: DesiredSessionConfig): DesiredSessionConfig {
    const placeholder = this.config.models?.placeholderId
    if (placeholder === undefined || desired.modelId !== placeholder) return desired
    const { modelId: _placeholder, ...rest } = desired
    const sessionId = this.sessionIdValue
    const listing = modelListingFromConfig(this.configOptions())
    if (sessionId && listing?.currentModelId)
      this.emit(routeEvent(this.route(), sessionId, 'session', 'current_model_update', listing))
    return rest
  }

  /** A mode the session was last in, put back on a fresh process.
   *
   * Best-effort, unlike model: an agent that has dropped the mode (or never
   * lists modes, so the host cannot tell) would otherwise fail every start,
   * and with it the `setMode` the user would reach for to get out, which also
   * needs a started process. The agent's own mode stands, and its report
   * corrects the composer. A mode a caller names for a prompt is re-applied
   * with that prompt and still fails it loudly. */
  private async restoreMode(modeId: string): Promise<void> {
    try {
      await this.applyDesiredConfig({ modeId })
    } catch (error) {
      // A level this agent no longer runs falls back to the default once.
      if (this.config.access && modeId !== DEFAULT_ACCESS_MODE) {
        this.host.log({
          scope: 'acp',
          level: 'warn',
          message: "Could not restore the session's mode; using the default access",
          data: { providerId: this.providerId, modeId, error: String(error) },
        })
        await this.restoreMode(DEFAULT_ACCESS_MODE)
        return
      }
      this.host.log({
        scope: 'acp',
        level: 'warn',
        message: "Could not restore the session's mode; keeping the agent's",
        data: { providerId: this.providerId, modeId, error: String(error) },
      })
      // The composer still holds the mode it asked for. Tell it the one in
      // force, when the agent has said which that is.
      const actual = this.currentModes()?.currentModeId
      if (actual !== undefined) this.reportMode(actual)
      return
    }
    // Reported whether or not the write itself announced anything: a legacy
    // `session/set_mode` reads nothing back, and a load that fell back to
    // `session/new` has already told the composer the agent's default. The
    // composer must end up holding the mode the process is really in: the
    // agent's read-back when it has a mode option (it may have settled on
    // another mode than the one asked for), what was sent when it has none.
    this.reportMode(this.currentModes()?.currentModeId ?? modeId)
  }

  /** The agent's mode as last read back: its mode option when it has one,
   * otherwise the listing its session response and notifications carried.
   * In the host's terms: an access level reads as itself, not as the mode
   * the agent runs under it. */
  private currentModes(): ModeListing | undefined {
    const listing = modeListingFromConfig(this.configOptions()) ?? this.reportedModes
    return listing ? this.presentModes(listing) : undefined
  }

  /** A mode listing as the host shows it: the shared access levels in place
   * of the agent's own modes, for an agent that runs them. */
  private presentModes(listing: ModeListing): ModeListing {
    const access = this.config.access
    return access ? presentAccessModes(access, this.accessLevel, listing) : listing
  }

  /** The level in force, if any: the user's while the agent runs its mode. */
  private levelInForce(): AcpAccessLevel | undefined {
    const access = this.config.access
    const level = this.accessLevel
    if (!access || level === undefined) return undefined
    const agentMode = (modeListingFromConfig(this.configOptions()) ?? this.reportedModes)
      ?.currentModeId
    const presented = presentedAccessMode(access, level, agentMode)
    return isAccessModeId(presented) ? access[presented] : undefined
  }

  /** The mode to write to the agent for a host mode, and remembers which
   * host mode that was once the write has landed (`noteModeApplied`). */
  private agentModeFor(modeId: string): string {
    const access = this.config.access
    return access ? agentModeForAccess(access, modeId) : modeId
  }

  /** A mode id as this runtime takes it. For an agent on the shared levels:
   * a level it offers, or `plan`, in today's spelling; a level it does not
   * offer is refused; anything else (an agent's own mode remembered from
   * before the levels, a mode it no longer has) is the level the session is
   * on, so a stale pick never leaves the session asking for everything. */
  private hostModeId(modeId: string): string {
    const access = this.config.access
    if (!access) return modeId
    const level = accessLevelOf(access, modeId)
    if (level) return level
    const normalized = normalizeModeId(modeId)
    if (normalized === PLAN_MODE_ID) return PLAN_MODE_ID
    if (isAccessModeId(normalized))
      throw new Error(`${this.providerId} does not offer the access mode ${modeId}`)
    return this.accessLevel ?? DEFAULT_ACCESS_MODE
  }

  private noteModeApplied(modeId: string): void {
    const access = this.config.access
    if (!access) return
    const level = accessLevelOf(access, modeId)
    if (level) this.accessLevel = level
  }

  /** For an agent on the shared levels: whether it has already said it runs
   * `agentMode`, so a legacy `session/set_mode` (which reads nothing back)
   * has nothing to change. Spares every start an RPC: a session goes into
   * its level, and the default runs on the mode the agent starts in. */
  private alreadyInAgentMode(agentMode: string): boolean {
    return this.config.access !== undefined && this.reportedModes?.currentModeId === agentMode
  }

  private reportMode(modeId: string): void {
    const sessionId = this.sessionIdValue
    if (!sessionId) return
    // Kept in the agent's own terms, as every listing it sends is: the
    // agent's own modes, and the mode it runs for the host's `modeId`.
    const available = (modeListingFromConfig(this.configOptions()) ?? this.reportedModes)
      ?.availableModes
    const access = this.config.access
    this.reportedModes = {
      ...(available ? { availableModes: available } : {}),
      currentModeId: access ? agentModeForAccess(access, modeId) : modeId,
    }
    this.emit(
      routeEvent(
        this.route(),
        sessionId,
        'session',
        'current_mode_update',
        this.presentModes(this.reportedModes),
      ),
    )
  }

  private async connect(): Promise<void> {
    let launch: ResolvedAcpLaunch
    try {
      launch = await resolveAcpLaunch(this.config, 'session', this.host)
    } catch (error) {
      // A provider that could not prepare what its CLI needs (a profile
      // directory it cannot create) never reaches a spawn; say so the way a
      // failed spawn does.
      this.emit(
        routeEvent(this.route(), undefined, 'error', 'runtime_error', {
          kind: 'process',
          message: errorMessage(error),
        }),
      )
      throw error
    }
    this.launch = launch
    if (this.stopRequest || this.exitValue)
      throw new Error(`ACP runtime for ${this.providerId} was stopped while starting`)
    const command = launch.command
    this.nativeQuestions =
      this.config.quirks.nativeQuestions === 'opencode' ? await OpenCodeQuestions.create() : null
    if (this.stopRequest || this.exitValue) {
      // Stopped while the question bridge was being set up: `settleExit` has
      // already run, so it is disposed here.
      this.nativeQuestions?.dispose()
      this.nativeQuestions = null
      throw new Error(`ACP runtime for ${this.providerId} was stopped while starting`)
    }
    const args = this.nativeQuestions ? this.nativeQuestions.spawnArgs(launch.args) : launch.args
    const client: acp.Client = {
      requestPermission: async (params) => this.permissionRequest(params),
      sessionUpdate: async (params) => this.sessionUpdate(params),
      unstable_createElicitation: async (params) => this.elicitationRequest(params),
      extMethod: async (method, params) => this.extensionRequest(method, params),
      extNotification: async (method, params) => this.extensionNotification(method, params),
      ...(this.config.client?.readTextFile
        ? { readTextFile: async (params: acp.ReadTextFileRequest) => this.readTextFile(params) }
        : {}),
    }
    try {
      this.transport = await this.connections.connect({
        providerId: this.providerId,
        command,
        args,
        cwd: this.cwd,
        env: this.processEnvironment(launch.env),
        client,
        spawnTimeoutMs: this.timeouts.spawnMs,
        terminateGraceMs: this.timeouts.terminateGraceMs,
      })
    } catch (error) {
      this.emit(
        routeEvent(this.route(), undefined, 'error', 'runtime_error', {
          kind: 'process',
          message: errorMessage(error),
          // Deliberately NOT `recoverable`. That flag now means "the turn is
          // still running, more output is coming" (see `RpcErrorData`), and a
          // spawn that never happened ends whatever asked for it. The runtime
          // being replaceable is a separate, weaker claim that no consumer
          // reads and that would suppress the terminal cleanup this needs.
        }),
      )
      throw error
    }
    // Stopped while the launch was being prepared or the CLI was starting:
    // `stop()` found no process to end, so this one is ended here, or it
    // would outlive the runtime that owns it.
    if (this.stopRequest || this.exitValue) {
      const orphan = this.transport
      this.transport = null
      await orphan.terminate(this.stopRequest ?? { reason: 'disposed' })
      throw new Error(`ACP runtime for ${this.providerId} was stopped while starting`)
    }
    this.emit(
      routeEvent(this.route(), undefined, 'lifecycle', 'process_spawned', {
        cwd: this.cwd,
        command,
        args,
        processId: this.transport.pid,
      }),
    )
    void this.transport.exited.then((exit) => this.settleExit(exit, true))
  }

  private async handshake(): Promise<void> {
    let response
    try {
      response = object(
        await this.rpc(
          'initialize',
          this.timeouts.initializeMs,
          this.connection().initialize(
            initializeRequest(this.config.client, this.host.clientVersion),
          ),
        ),
      )
    } catch (error) {
      if (this.isAuthError(error, 'open')) throw this.authRequired(undefined, errorMessage(error))
      throw error
    }
    this.initializeResponse = response
    this.resumeAdvertised = sessionResumeAdvertised(response)
    this.sessionListAdvertisedValue = sessionListAdvertised(
      response,
      this.config.capabilities.canListSessions,
    )
    this.httpMcpAdvertised =
      object(object(response.agentCapabilities).mcpCapabilities).http === true
    const methods = authMethods(response)
    this.emit(
      routeEvent(this.route(), undefined, 'lifecycle', 'initialized', {
        protocolVersion: string(response.protocolVersion),
        agentInfo: agentInfo(response),
        capabilities: {
          ...this.config.capabilities,
          canListSessions: this.sessionListAdvertisedValue,
        },
        promptCapabilities: normalizePromptCapabilities(response.agentCapabilities),
        authMethods: methods,
      }),
    )
    this.nativeQuestions?.start(
      (request) => {
        void this.nativeQuestionRequest(request).catch((error) =>
          this.host.log({
            scope: 'acp',
            level: 'error',
            message: 'OpenCode question bridge failed',
            data: { error: errorMessage(error), requestId: request.requestId },
          }),
        )
      },
      (error) =>
        this.host.log({
          scope: 'acp',
          level: 'warn',
          message: 'OpenCode question event stream stopped',
          data: { error: errorMessage(error) },
        }),
    )
    const methodId = this.pickAuthMethod(methods)
    if (!methodId) return
    try {
      const response = await this.rpc(
        'authenticate',
        this.timeouts.authenticateMs,
        this.connection().authenticate({ methodId }),
      )
      const accountLabel = this.handshakeSaid('authenticate', response)?.accountLabel
      this.emit(
        routeEvent(this.route(), undefined, 'lifecycle', 'authenticated', {
          methodId,
          ...(accountLabel ? { accountLabel } : {}),
        }),
      )
    } catch (error) {
      const authError = this.authRequired(methods, errorMessage(error))
      if (!this.config.auth.tolerateAuthenticateFailure) throw authError
    }
  }

  private async openSession(): Promise<SessionResult> {
    if (this.spec.sessionId && this.config.capabilities.canLoadSession) {
      // Agents replay session/update notifications before session/load returns.
      // Adopt the id first so those events are not dropped as unknown.
      this.sessionIdValue = this.spec.sessionId
      this.resumeCursorValue = this.spec.resumeCursor
      // Resume reopens without replaying: the host keeps the transcript
      // itself, so a replay is only time spent and events dropped.
      const resume = this.config.reopen === 'resume' && this.resumeAdvertised
      const method = resume ? 'session/resume' : 'session/load'
      try {
        const meta = this.instructionsMeta()
        const request = {
          sessionId: this.spec.sessionId,
          cwd: this.cwd,
          mcpServers: this.hostMcpServers(),
          ...(meta ? { _meta: meta } : {}),
        }
        const response = object(
          await this.rpc(
            method,
            this.timeouts.loadSessionMs,
            resume
              ? this.connection().resumeSession(request)
              : this.connection().loadSession(request),
          ),
        )
        this.handshakeSaid(method, response)
        const state = this.presentState(initialState(response))
        this.appliedCache.refresh(state.configOptions, method)
        this.emit(
          routeEvent(this.route(), this.spec.sessionId, 'lifecycle', 'session_loaded', state),
        )
        this.rememberModels()
        return {
          sessionId: this.spec.sessionId,
          state: 'loaded',
          resumeCursor: this.resumeCursorValue,
        }
      } catch (error) {
        if (this.isAuthError(error, 'open')) throw this.authRequired(undefined, errorMessage(error))
        // Only "that session id is unknown" may fall through to `session/new`.
        // That case is real and common — `session/load` answers it for a
        // session that was created but never prompted — and creating a fresh
        // session loses nothing, because there was nothing to lose.
        //
        // Every other failure must not. A `session/load` that blew its 90s
        // budget is the dangerous one: the request cannot be withdrawn, so the
        // agent may still complete the load while we open a second session on
        // the same connection, and prompting the blank one silently throws the
        // conversation away. Failing the start instead tears the process down,
        // which is recoverable — the next use respawns and tries the load
        // again — where a lost transcript is not.
        if (!isSessionNotFound(error)) throw error
        // A session that must be loaded is not replaced: its transcript lives
        // in the agent, and a new session would lose it without a word.
        if (this.spec.load === 'require') {
          throw new SessionUnknownError(this.providerId, this.spec.sessionId)
        }
        this.sessionIdValue = undefined
        this.resumeCursorValue = undefined
        this.host.log({
          scope: 'acp',
          level: 'warn',
          message: 'Stored ACP session is unknown to the agent; creating a new session',
          data: { sessionId: this.spec.sessionId, error: errorMessage(error) },
        })
      }
    }
    try {
      const meta = this.instructionsMeta()
      const response = object(
        await this.rpc(
          'session/new',
          this.timeouts.newSessionMs,
          this.connection().newSession({
            cwd: this.cwd,
            mcpServers: this.hostMcpServers(),
            ...(meta ? { _meta: meta } : {}),
          }),
        ),
      )
      const sessionId = string(response.sessionId)
      if (!sessionId) throw new Error('ACP session/new returned no sessionId')
      this.handshakeSaid('session/new', response)
      const state = this.presentState(initialState(response))
      this.sessionIdValue = sessionId
      this.resumeCursorValue = this.spec.resumeCursor
      this.appliedCache.refresh(state.configOptions, 'session/new')
      // A new session has heard nothing yet; one loaded already holds the
      // block in its own history from when it was new. Neither needs it when
      // the agent took them as its own system prompt.
      if (this.spec.instructions && !this.instructionsInConfig && !meta) {
        this.pendingInstructions = instructionsBlock(this.spec.instructions)
      }
      this.emit(routeEvent(this.route(), sessionId, 'lifecycle', 'session_created', state))
      this.rememberModels()
      return { sessionId, state: 'created', resumeCursor: this.spec.resumeCursor }
    } catch (error) {
      if (this.isAuthError(error, 'open')) throw this.authRequired(undefined, errorMessage(error))
      throw error
    }
  }

  /** A session response's state as the host shows it: modes with the
   * access levels (`presentModes`). Remembers the agent's own listing. */
  private presentState(state: SessionInitialState): SessionInitialState {
    this.reportedModes = state.modes
    return state.modes ? { ...state, modes: this.presentModes(state.modes) } : state
  }

  /** The `_meta` that gives the agent this session's instructions as its own
   * system prompt (`instructionsMeta`), when it takes them that way. Sent on
   * every open, since the agent keeps them per process. */
  private instructionsMeta(): Record<string, unknown> | undefined {
    const instructions = this.spec.instructions
    if (!instructions || this.instructionsInConfig || !this.config.instructionsMeta)
      return undefined
    try {
      return this.config.instructionsMeta(this.initializeResponse, instructions)
    } catch (error) {
      this.logHookFailure('instructionsMeta', error)
      return undefined
    }
  }

  /** Hand the catalog this session lists to the provider's
   * `models.remember`, when it has changed. */
  private rememberModels(): void {
    const remember = this.config.models?.remember
    const stateDir = this.stateDir
    if (!remember || !stateDir) return
    const listing = modelListingFromConfig(this.configOptions())
    if (!listing?.availableModels?.length) return
    // The current model's own settings (its thinking level) are the only
    // per-model facts a session has; the others stay unknown, not empty.
    const settings = this.configOptions().filter(
      (option) =>
        option.category !== 'model' && option.category !== 'mode' && option.id !== 'model',
    )
    const withSettings = {
      ...listing,
      availableModels: listing.availableModels.map((model) =>
        model.id === listing.currentModelId ? { ...model, configOptions: settings } : model,
      ),
    }
    const key = JSON.stringify(withSettings)
    if (key === this.rememberedCatalog) return
    try {
      remember(withSettings, { stateDir })
      // Only once it is written: a failed write is tried again next time.
      this.rememberedCatalog = key
    } catch (error) {
      this.logHookFailure('models.remember', error)
    }
  }

  private logHookFailure(hook: string, error: unknown): void {
    this.host.log({
      scope: 'acp',
      level: 'warn',
      message: `Provider hook ${hook} failed; carrying on without it`,
      data: { providerId: this.providerId, error: errorMessage(error) },
    })
  }

  /** The agent's environment: the provider's, plus what lets the host's own
   * tools run unasked where the provider needs telling (see `allowHostTools`). */
  private processEnvironment(base: Record<string, string>): Record<string, string> {
    const env = this.withInstructions(base)
    const host = this.host.agentTools
    if (!this.config.allowHostTools || !host?.openRemote || host.tools.length === 0) return env
    const tools = { serverName: host.serverName, toolNames: host.tools.map((tool) => tool.name) }
    return { ...env, ...this.config.allowHostTools(tools, env) }
  }

  /** `env` with the spec's instructions in the agent's own config, where the
   * provider reads instructions from a file its config names. A file that
   * cannot be written leaves them to the first message instead. */
  private withInstructions(env: Record<string, string>): Record<string, string> {
    const instructions = this.spec.instructions
    if (!instructions || !this.config.instructionsEnv) return env
    let file: string
    try {
      const written = writeInstructionsFile(instructions)
      this.instructionsDir = written.dir
      file = written.file
    } catch (error) {
      this.host.log({
        scope: 'acp',
        level: 'warn',
        message: 'Session instructions could not be written; sending them with the first message',
        data: { providerId: this.providerId, error: errorMessage(error) },
      })
      return env
    }
    const extended = this.config.instructionsEnv(file, env)
    this.instructionsInConfig = Object.keys(extended).length > 0
    return { ...env, ...extended }
  }

  /** The host's tools for this session, granted once and revoked on exit.
   * HTTP when the agent's `initialize` advertised it (Cursor and OpenCode
   * both do), else the stdio bridge every ACP agent can launch. */
  private hostMcpServers(): acp.McpServer[] {
    const host = this.host.agentTools
    if (!host?.openRemote || host.tools.length === 0) return []
    if (!this.remoteTools) {
      const runtime = this
      this.remoteTools = host.openRemote({
        get threadId() {
          return runtime.threadIdValue
        },
        providerId: this.providerId,
      })
    }
    const grant = this.remoteTools
    if (this.httpMcpAdvertised) {
      return [
        {
          type: 'http',
          name: this.hostServerName ?? host.serverName,
          url: grant.http.url,
          headers: Object.entries(grant.http.headers).map(([name, value]) => ({ name, value })),
        },
      ]
    }
    return [
      {
        name: this.hostServerName ?? host.serverName,
        command: grant.stdio.command,
        args: grant.stdio.args,
        env: Object.entries(grant.stdio.env).map(([name, value]) => ({ name, value })),
      },
    ]
  }

  async stop(request: TerminationRequest): Promise<SessionRuntimeExit> {
    if (this.exitValue) return this.exitValue
    this.stopRequest = request
    this.phaseValue = 'stopping'
    const transport = this.transport
    if (!transport) {
      // Never spawned: there is no process death to report, only bookkeeping.
      return this.settleExit(
        { exitCode: null, signal: null, forced: false, at: new Date().toISOString() },
        false,
      )
    }
    await transport.terminate(request)
    return this.exited
  }

  dispose(): void {
    void this.stop({ reason: 'disposed' }).catch(() => undefined)
  }

  /** Settle brokers, tell this thread its process is gone, then resolve
   * `exited`. `emitted` is false only when no process was ever spawned. */
  private settleExit(exit: ProcessExit, emitted: boolean): SessionRuntimeExit {
    if (this.exitValue) return this.exitValue
    const expected = this.stopRequest !== undefined
    this.phaseValue = 'exited'
    this.permissions.settleThread(this.providerId, this.threadIdValue)
    this.interactions.settleThread(this.providerId, this.threadIdValue)
    this.nativeQuestions?.dispose()
    this.nativeQuestions = null
    // Whatever subagents it ran went with it; the host ends their records.
    this.wakeSubtaskPoll?.()
    // The process that held the grant is gone; nothing may use it again.
    this.remoteTools?.close()
    this.remoteTools = undefined
    // Nor its instructions, which only it read.
    if (this.instructionsDir) {
      rmSync(this.instructionsDir, { recursive: true, force: true })
      this.instructionsDir = undefined
    }
    if (emitted)
      this.emit(
        routeEvent(this.route(), this.sessionIdValue, 'lifecycle', 'process_exited', {
          exitCode: exit.exitCode,
          signal: exit.signal ?? undefined,
          expected,
        }),
      )
    const runtimeExit: SessionRuntimeExit = {
      ...exit,
      expected,
      ...(this.stopRequest ? { reason: this.stopRequest.reason } : {}),
      ...(this.resumeCursorValue ? { resumeCursor: this.resumeCursorValue } : {}),
    }
    this.exitValue = runtimeExit
    this.resolveExited(runtimeExit)
    for (const listener of this.exitListeners) listener(runtimeExit)
    return runtimeExit
  }

  // ------------------------------------------------------------------- prompt

  /** Run one turn.
   *
   * `desiredConfig` is applied *here*, inside the dispatch gate, rather than
   * by the caller before queueing — that is the whole point. A caller that
   * reconciles config and then queues a prompt has no way to stop a second
   * caller reconciling different config into the same process while the first
   * prompt is still waiting its turn. Handing the selection to the prompt
   * makes "the model this turn runs on" a property of the turn instead of a
   * property of the process at an unspecified moment. */
  async prompt(args: {
    prompt: PromptInput
    userMessageId?: string
    desiredConfig?: DesiredSessionConfig
  }): Promise<void> {
    // Counted from the first moment, before anything is awaited, so a cancel
    // that arrives while this prompt is still on its way to the wire knows
    // there is a turn to cancel (`config.cancel`).
    this.promptsDispatching += 1
    let dispatching = true
    const dispatched = () => {
      if (dispatching) this.promptsDispatching -= 1
      dispatching = false
    }
    try {
      await this.runTurn(args, dispatched)
    } finally {
      dispatched()
      // A cancel meant for a prompt that failed before it was sent must not
      // cancel the next one.
      if (this.promptsDispatching === 0) this.cancelBeforeDispatch = false
    }
  }

  private async runTurn(
    args: { prompt: PromptInput; userMessageId?: string; desiredConfig?: DesiredSessionConfig },
    dispatched: () => void,
  ): Promise<void> {
    const sessionId = await this.ready()
    const userMessageId = args.userMessageId ?? `agent_usr_${crypto.randomUUID()}`
    // The gate closes over apply-then-dispatch and reopens at dispatch; the
    // turn itself streams outside it. `inFlight` is wrapped in an object
    // because returning a bare promise from an async callback would await it,
    // which would hold the gate for the whole turn and serialise the thread's
    // config writes behind a task that can run for minutes.
    const turn = await this.withDispatchGate(async () => {
      if (args.desiredConfig) await this.reconcile(sessionId, args.desiredConfig)
      this.emit(
        routeEvent(this.route(), sessionId, 'lifecycle', 'prompt_started', {
          prompt: args.prompt.text,
          userMessageId,
          attachments: args.prompt.attachments,
        }),
      )
      // The baseline is read while the prompt still counts as on its way, so
      // a cancel meanwhile is held for it (`cancelBeforeDispatch`) and never
      // sent to an agent that has nothing running.
      const model = this.currentModel()
      await this.turnStarting(sessionId, model)
      dispatched()
      // Cancelled before it reached the agent: it never does. The turn opens
      // and ends here, so whoever is waiting on it sees it cancelled.
      if (this.cancelBeforeDispatch) {
        this.cancelBeforeDispatch = false
        return { cancelled: true as const }
      }
      // Deliberately the one RPC with no timeout. A turn legitimately runs for
      // many minutes — a long agent task is indistinguishable from a wedge
      // from out here, and cutting one off would destroy the user's work,
      // which is the exact failure the rest of this file exists to avoid.
      // Liveness still bounds it: the child's own exit rejects this call.
      // The instructions go to the agent only: `prompt_started` above, which
      // is what the transcript records, carries the user's text alone.
      const instructions = this.pendingInstructions
      this.pendingInstructions = undefined
      const blocks = instructions
        ? [{ type: 'text' as const, text: instructions }, ...args.prompt.blocks]
        : args.prompt.blocks
      const inFlight = this.connection().prompt({
        sessionId,
        prompt: blocks as unknown as acp.ContentBlock[],
      })
      const settled = inFlight.then(
        () => undefined,
        () => undefined,
      )
      this.inFlightPrompt = settled
      const watch = this.adapter.subtaskWatch
      if (watch?.turnStarted) {
        this.hook('subtaskWatch.turnStarted', () => watch.turnStarted?.())
        this.watchSubtasks()
      }
      void settled.then(() => {
        if (this.inFlightPrompt === settled) this.inFlightPrompt = undefined
      })
      return { inFlight, settled, model }
    })
    if ('cancelled' in turn) {
      this.emit(
        routeEvent(this.route(), sessionId, 'lifecycle', 'prompt_completed', {
          stopReason: 'cancelled',
        }),
      )
      this.subtaskToolIds.clear()
      this.trackedTools.clear()
      this.hostToolCallIds.clear()
      this.hook('turnEnded', () => this.adapter.turnEnded?.())
      return
    }
    let failure: AcpTurnOutcome['failure']
    try {
      let result: Record<string, unknown>
      try {
        result = object(await turn.inFlight)
      } catch (error) {
        // Failed, not stopped: subagents still running carry on (a process
        // that died takes them with it, and its exit says so).
        if (!this.exitValue && this.abandonedTurn !== turn.settled)
          this.subtasksAfterTurn(sessionId, false)
        throw error
      }
      // Already ended as cancelled by the cancel watchdog, which is replacing
      // the process: an answer that still arrives must not end it twice, nor
      // is its outcome read.
      if (this.abandonedTurn === turn.settled) return
      const outcome = await this.turnOutcome(sessionId, string(result.stopReason), turn.model)
      // The watchdog may also have ended it while the outcome was read.
      if (this.abandonedTurn === turn.settled) return
      // What the turn's end makes of the subagents still running, before the
      // host hears it ended: stopped with it, or on in the background (a
      // failure the agent's record found included: its subagents run on).
      this.subtasksAfterTurn(sessionId, string(result.stopReason) === 'cancelled')
      for (const observation of outcome?.usageLimits ?? [])
        this.emit(
          routeEvent(this.route(), sessionId, 'session', 'usage_limits_update', observation),
        )
      failure = outcome?.failure
      if (!failure) {
        const usage = this.adapter.usage
          ? this.hook('usage', () => this.adapter.usage?.(result.usage))
          : result.usage
        this.emit(
          routeEvent(this.route(), sessionId, 'lifecycle', 'prompt_completed', {
            stopReason: string(result.stopReason),
            ...(usage !== undefined ? { usage } : {}),
          }),
        )
      }
    } catch (error) {
      // The cancel watchdog already ended this turn as cancelled and is
      // replacing the process; the connection closing under it is that.
      if (this.abandonedTurn === turn.settled) return
      throw this.rpcError(sessionId, 'session/prompt', error)
    } finally {
      this.subtaskToolIds.clear()
      this.trackedTools.clear()
      this.hostToolCallIds.clear()
      this.hook('turnEnded', () => this.adapter.turnEnded?.())
    }
    if (failure) {
      // The agent answered the prompt, but its own record says the turn
      // failed (a used-up quota it reported as a reply): the turn ends as
      // that failure, after whatever it streamed.
      this.emit(
        routeEvent(this.route(), sessionId, 'error', 'rpc_error', {
          source: 'session/prompt',
          message: failure.message,
          problem: failure.problem,
        }),
      )
      throw new Error(failure.message)
    }
  }

  /** The model the session is set to, as `turnStarting`/`turnOutcome` name it. */
  private currentModel(): AcpTurn['model'] {
    const listing = modelListingFromConfig(this.configOptions())
    const current = listing?.availableModels?.find((model) => model.id === listing.currentModelId)
    if (!current) return undefined
    return { id: current.id, ...(current.displayName ? { name: current.displayName } : {}) }
  }

  /** The adapter's `turnStarting`, bounded: it reads the agent's own files
   * before the prompt is sent, and must not hold the turn up. */
  private async turnStarting(sessionId: string, model: AcpTurn['model']): Promise<void> {
    const start = this.adapter.turnStarting
    const stateDir = this.stateDir
    if (!start || !stateDir) return
    await this.bounded('turnStarting', TURN_START_TIMEOUT_MS, undefined, (signal) =>
      start({ sessionId, ...(model ? { model } : {}), stateDir, signal }),
    )
  }

  /** The adapter's `turnOutcome`, bounded: it reads the agent's own files
   * after the turn, and a slow disk or a failing read must cost the turn
   * nothing but the wait. A cancel while it runs ends the wait instead of
   * reaching an agent that has already answered (`cancel`). */
  private async turnOutcome(
    sessionId: string,
    stopReason: string | undefined,
    model: AcpTurn['model'],
  ): Promise<AcpTurnOutcome | undefined> {
    const read = this.adapter.turnOutcome
    const stateDir = this.stateDir
    if (!read || !stateDir) return undefined
    const controller = new AbortController()
    this.outcomeRead = controller
    try {
      return await this.bounded('turnOutcome', TURN_OUTCOME_TIMEOUT_MS, controller, (signal) =>
        read({ sessionId, stopReason, ...(model ? { model } : {}), stateDir, signal }),
      )
    } finally {
      if (this.outcomeRead === controller) this.outcomeRead = undefined
    }
  }

  /** Run a hook against a deadline. Its signal aborts at the deadline (or
   * when `controller` is aborted elsewhere), and an aborted hook's answer is
   * not taken: the hook is told to leave no side effect after that. */
  private async bounded<T>(
    name: string,
    ms: number,
    controller: AbortController | undefined,
    run: (signal: AbortSignal) => Promise<T> | T,
  ): Promise<T | undefined> {
    const abort = controller ?? new AbortController()
    const timer = setTimeout(() => abort.abort(), ms)
    timer.unref?.()
    const aborted = new Promise<undefined>((resolve) => {
      if (abort.signal.aborted) resolve(undefined)
      abort.signal.addEventListener('abort', () => resolve(undefined), { once: true })
    })
    try {
      const answer = await Promise.race([Promise.resolve().then(() => run(abort.signal)), aborted])
      return abort.signal.aborted ? undefined : answer
    } catch (error) {
      if (!abort.signal.aborted) this.logHookFailure(name, error)
      return undefined
    } finally {
      clearTimeout(timer)
      abort.abort()
    }
  }

  /** A handshake response handed to the adapter's `handshake`. */
  private handshakeSaid(
    method: AcpHandshakeMethod,
    response: unknown,
  ): { accountLabel?: string } | undefined {
    const stateDir = this.stateDir
    if (!this.adapter.handshake || !stateDir) return undefined
    return this.hook('handshake', () =>
      this.adapter.handshake?.(method, object(response), { stateDir }),
    )
  }

  async cancel(): Promise<void> {
    const sessionId = await this.ready()
    this.permissions.cancelThread(this.providerId, this.threadIdValue)
    this.interactions.cancelThread(this.providerId, this.threadIdValue)
    const inFlight = this.inFlightPrompt
    // The agent already answered and the turn is only being read back
    // (`turnOutcome`): there is nothing to cancel on the wire. The read is
    // stopped and the turn reports what the agent said.
    if (this.outcomeRead && !inFlight) {
      this.outcomeRead.abort()
      return
    }
    // A prompt still on its way to the wire (applying config, waiting on the
    // gate) would otherwise reach the agent after this cancel and run to the
    // end. For an agent that waits for its prompt (`config.cancel`), it is
    // stopped before it is sent instead.
    if (this.config.cancel && !inFlight && this.promptsDispatching > 0) {
      this.cancelBeforeDispatch = true
      return
    }
    try {
      await this.rpc(
        'session/cancel',
        this.timeouts.controlRequestMs,
        this.connection().cancel({ sessionId }),
      )
    } catch (error) {
      throw this.rpcError(sessionId, 'session/cancel', error)
    }
    const awaitMs = this.config.cancel?.awaitPromptMs
    if (awaitMs === undefined || !inFlight) return
    // Watched, not awaited: whoever cancelled is answered now, as on any
    // other agent, and the watch only acts if the turn never ends.
    void this.replaceIfTurnOutlives(inFlight, awaitMs).catch((error: unknown) =>
      this.logHookFailure('cancel.watchdog', error),
    )
  }

  /** `session/cancel` is a notification: nothing says the turn stopped but
   * the prompt answering. An agent that keeps a cancelled turn running (a
   * command it is still waiting on) would hold the thread's queue forever,
   * so after the grace the process is replaced; the next use reopens the
   * session. */
  private async replaceIfTurnOutlives(inFlight: Promise<unknown>, awaitMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const answered = await Promise.race([
      inFlight.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), awaitMs)
        timer.unref?.()
      }),
    ])
    if (timer) clearTimeout(timer)
    if (answered || this.exitValue || this.inFlightPrompt !== inFlight) return
    this.host.log({
      scope: 'acp',
      level: 'warn',
      message: 'Cancelled turn did not end in time; replacing the agent process',
      data: { providerId: this.providerId, awaitMs },
    })
    // The turn is over for the user: it ends here as cancelled, not as the
    // connection error its prompt fails with once the process is gone. A
    // message queued behind it reopens the session on a new process.
    this.abandonedTurn = inFlight
    const sessionId = this.sessionIdValue
    // Nobody awaits this: a listener that throws must not keep the process
    // from being replaced.
    try {
      if (sessionId) this.subtasksAfterTurn(sessionId, true)
      if (sessionId)
        this.emit(
          routeEvent(this.route(), sessionId, 'lifecycle', 'prompt_completed', {
            stopReason: 'cancelled',
          }),
        )
    } catch (error) {
      this.logHookFailure('cancel.watchdog', error)
    }
    await this.stop({ reason: 'restart' }).catch(() => undefined)
  }

  /** `fs/read_text_file`, served by the provider's adapter for a provider
   * that asked to advertise it (`client.readTextFile`). Only for this
   * session: a request naming another is refused. */
  private async readTextFile(params: acp.ReadTextFileRequest): Promise<acp.ReadTextFileResponse> {
    this.logInbound('fs/read_text_file', { sessionId: params.sessionId, path: params.path })
    if (params.sessionId !== this.sessionIdValue) throw new RequestError(-32602, 'Unknown session')
    const read = this.adapter.readTextFile
    if (!read) throw RequestError.methodNotFound('fs/read_text_file')
    return read(params, { cwd: this.cwd })
  }

  /** `session/list` on this runtime's own connection.
   *
   * Deliberately does not go through `ready()`: listing is provider metadata,
   * not session state, so it only needs the handshake to have happened. It
   * takes no lock and holds no turn — `session/list` is a read that touches
   * no model or config state, which is what makes borrowing a live process
   * for it safe where a health probe would not be. */
  async listSessions(): Promise<ProviderSessionInfo[]> {
    if (!this.sessionListAdvertisedValue)
      throw new Error(`${this.providerId} does not advertise ACP session/list support`)
    // No `rpc_error` event: a title refresh failing is not something the user
    // asked for and must not surface as a session error. The caller logs it.
    return this.rpc(
      'session/list',
      this.timeouts.controlRequestMs,
      listSessionsPaged(this.connection(), this.cwd),
    )
  }

  // ------------------------------------------------------------------- config

  async setModel(modelId: string): Promise<void> {
    const sessionId = await this.ready()
    if (modelId === this.config.models?.placeholderId) {
      this.withoutPlaceholderModel({ modelId })
      return
    }
    await this.withDispatchGate(() => this.writeModel(sessionId, modelId))
  }

  async setMode(modeId: string): Promise<void> {
    const sessionId = await this.ready()
    await this.withDispatchGate(() => this.writeMode(sessionId, modeId))
  }

  async setConfigOption(configId: string, value: string | boolean): Promise<void> {
    const sessionId = await this.ready()
    await this.withDispatchGate(() => this.applyOption(sessionId, configId, value))
  }

  /** Reconcile a whole desired selection against what this session reported
   * over its own wire: model first, re-plan, then mode and values.
   *
   * On Cursor this replaces a blind 11.5s preamble (`set_model` 2.9s plus one
   * `set_config_option` per remembered key, all re-sent identically on every
   * message) with zero RPCs whenever nothing changed. */
  async applyDesiredConfig(desired: DesiredSessionConfig): Promise<void> {
    const sessionId = await this.ready()
    await this.withDispatchGate(() => this.reconcile(sessionId, desired))
  }

  private async writeModel(sessionId: string, modelId: string): Promise<void> {
    const configId = this.appliedCache.modelConfigId
    if (!configId) {
      await this.legacySetModel(sessionId, modelId)
      return
    }
    if (await this.unlistedModel(sessionId, configId, modelId)) return
    await this.applyOption(sessionId, configId, modelId)
    this.emitModel(sessionId, modelId)
  }

  /** A model the session does not list, for a provider that says what to do
   * with one (`models.unlisted`): sent anyway (an id the agent still takes),
   * or refused in the provider's words. True when it was sent. A listed
   * model, or a provider with no opinion, is left to the usual path. */
  private async unlistedModel(
    sessionId: string,
    configId: string,
    modelId: string,
  ): Promise<boolean> {
    const decide = this.config.models?.unlisted
    const option = this.appliedCache.state?.options.get(configId)
    if (!decide || !option || option.type !== 'select' || configValueAdvertised(option, modelId))
      return false
    const listed = option.options.map((candidate) => candidate.value)
    const answer = this.hook('models.unlisted', () => decide(modelId, listed))
    if (answer === undefined) return false
    if (answer.send) {
      await this.writeConfigOption(sessionId, configId, modelId)
      this.emitModel(sessionId, modelId)
      return true
    }
    throw this.rpcError(sessionId, 'session/set_config_option', new Error(answer.refuse))
  }

  private async writeMode(sessionId: string, asked: string): Promise<void> {
    const modeId = this.hostModeId(asked)
    const agentMode = this.agentModeFor(modeId)
    const configId = this.appliedCache.modeConfigId
    if (!configId) {
      const before = this.accessLevel
      if (!this.alreadyInAgentMode(agentMode)) await this.legacySetMode(sessionId, agentMode)
      this.noteModeApplied(modeId)
      // Nothing is reported for a plain legacy write, as before; only a
      // change of access level, which the composer cannot infer.
      if (before !== this.accessLevel) this.reportMode(modeId)
      return
    }
    await this.applyOption(sessionId, configId, agentMode)
    this.noteModeApplied(modeId)
    this.emitMode(sessionId, modeId)
  }

  /** `applyDesiredConfig` without the gate, for callers that already hold it.
   * Everything that writes config lives below this line and takes the gate as
   * a precondition, so there is exactly one place the gate can be acquired
   * per public entry point and no path can acquire it twice. */
  private async reconcile(sessionId: string, asked: DesiredSessionConfig): Promise<void> {
    const unplaced = this.withoutPlaceholderModel(asked)
    const desired =
      unplaced.modeId === undefined
        ? unplaced
        : { ...unplaced, modeId: this.hostModeId(unplaced.modeId) }
    if (!this.hasAppliedState()) {
      // The agent advertised no config options on this session's own wire, so
      // there is nothing to compare against and nothing to prune. Apply
      // everything, exactly as the old preamble did: correctness beats latency.
      if (desired.modelId !== undefined) await this.writeModel(sessionId, desired.modelId)
      if (desired.modeId !== undefined) await this.writeMode(sessionId, desired.modeId)
      for (const [configId, value] of Object.entries(desired.values ?? {}))
        await this.writeConfigOption(sessionId, configId, value)
      return
    }

    // The agent is asked for what it can run: an access level's own mode.
    const agentDesired =
      desired.modeId === undefined
        ? desired
        : { ...desired, modeId: this.agentModeFor(desired.modeId) }
    const modelConfigId = this.appliedCache.modelConfigId
    let plan = this.appliedCache.plan(agentDesired)
    if (
      desired.modelId !== undefined &&
      modelConfigId !== undefined &&
      (await this.unlistedModel(sessionId, modelConfigId, desired.modelId))
    ) {
      plan = this.appliedCache.plan({ ...agentDesired, modelId: undefined })
    } else if (desired.modelId !== undefined) {
      if (plan.legacySetModel) await this.legacySetModel(sessionId, desired.modelId)
      else if (await this.applyPlanned(sessionId, plan.model, desired.modelId, 'model'))
        this.emitModel(sessionId, desired.modelId)
    }
    // Applying a model rewrites which options are legal, so everything after it
    // is decided against the refreshed list, never the pre-change one.
    if (plan.staleAfterModelChange) plan = this.appliedCache.plan(agentDesired)

    if (desired.modeId !== undefined && agentDesired.modeId !== undefined) {
      const before = this.accessLevel
      // A mode option written is reported, a legacy `session/set_mode`
      // (which reads nothing back) is not.
      let reported = false
      if (!plan.legacySetMode)
        reported = await this.applyPlanned(sessionId, plan.mode, agentDesired.modeId, 'mode')
      else if (!this.alreadyInAgentMode(agentDesired.modeId))
        await this.legacySetMode(sessionId, agentDesired.modeId)
      this.noteModeApplied(desired.modeId)
      // A level over a mode the agent was already in changes nothing on the
      // wire, but it does change what the composer must show.
      if (reported || before !== this.accessLevel) this.emitMode(sessionId, desired.modeId)
    }
    for (const decision of plan.values) {
      const value = desired.values?.[decision.configId]
      if (value === undefined) continue
      await this.applyPlanned(sessionId, decision, value, 'value')
    }
  }

  /** An agent-initiated model/mode change that contradicts what the cache read
   * back. Skipping a write because of a value the agent has since moved away
   * from is exactly the failure this cache exists to prevent, so the notified
   * value — itself wire-sourced — replaces the cached one. The rest of the
   * list may now describe the previous model; applying a model re-plans
   * against the write's response, which repairs it. */
  private noteExternalChange(configId: string | undefined, currentValue: string | undefined): void {
    if (!configId || currentValue === undefined) return
    const state = this.appliedCache.state
    const option = state?.options.get(configId)
    if (!state || !option || configValueMatches(option, currentValue)) return
    this.appliedCache.refresh(
      [...state.options.values()].map((candidate) =>
        candidate.id === configId ? withCurrentValue(candidate, currentValue) : candidate,
      ),
      'config_option_update',
    )
  }

  /** True once this session has reported at least one config option. An empty
   * list means "unknown", not "no options exist": until something has been read
   * back, nothing can be proved satisfied and nothing can be pruned. */
  private hasAppliedState(): boolean {
    const state = this.appliedCache.state
    return state !== undefined && state.options.size > 0
  }

  /** Reconcile one option a caller named directly — a `set_model`, `set_mode`
   * or `set_config_option` job, i.e. a deliberate user action. Asking for
   * something the agent cannot honour is an error here, and saying so locally
   * beats burning ~1.4s on a round trip that fails with "Unknown model config
   * option". */
  private async applyOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<void> {
    const decision = this.appliedCache.decide(configId, value)
    if (decision.decision === 'satisfied') {
      // Wire-sourced `currentValue` already matches: no RPC. Report the state
      // anyway so the caller's optimistic UI is confirmed rather than left
      // waiting for an update that is never coming.
      this.emitConfigOptions(sessionId)
      return
    }
    // Either the cache proved a write is needed, or it holds nothing at all and
    // cannot prove anything — in which case the write is the correct fallback.
    if (decision.decision === 'apply' || !this.hasAppliedState()) {
      await this.writeConfigOption(sessionId, configId, value)
      return
    }
    throw this.rejected(sessionId, decision.decision, configId, value, 'explicit')
  }

  /** Execute one decision from `plan()`. Returns true when an RPC was sent.
   *
   * Remembered *values* the current model does not expose are pruned and
   * logged: `composer-2.5` advertises mode/model/fast where `claude-opus-5`
   * advertises six, and there is no way to honour an option the agent does not
   * have. Model and mode are not pruned — a prompt running on a model other
   * than the one the composer shows is the bug this whole path exists to
   * prevent, so an unusable one fails loudly. */
  private async applyPlanned(
    sessionId: string,
    decision: ConfigApplyDecision | undefined,
    value: string | boolean,
    kind: 'model' | 'mode' | 'value',
  ): Promise<boolean> {
    if (!decision || decision.decision === 'satisfied') return false
    if (decision.decision === 'apply') {
      await this.writeConfigOption(sessionId, decision.configId, decision.value)
      return true
    }
    if (kind !== 'value')
      throw this.rejected(sessionId, decision.decision, decision.configId, value, 'desired')
    this.host.log({
      scope: 'acp',
      level: 'warn',
      message: 'Skipping a remembered config option the current model does not accept',
      data: {
        providerId: this.providerId,
        configId: decision.configId,
        value,
        reason: decision.decision,
      },
    })
    return false
  }

  /** The one write that refreshes the cache, because its response is the only
   * read-back path the agents offer: `session/set_config_option` returns the
   * full `configOptions` array with `currentValue`, while `session/set_model`
   * returns `{}`. A failure leaves the cache untouched on purpose — recording
   * a value we merely asked for would let the next message skip the write and
   * prompt against unverified state. */
  private async writeConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<void> {
    try {
      const params =
        typeof value === 'boolean'
          ? { sessionId, configId, type: 'boolean' as const, value }
          : { sessionId, configId, value }
      const response = await this.rpc(
        'session/set_config_option',
        this.timeouts.controlRequestMs,
        this.connection().setSessionConfigOption(params),
      )
      const configOptions = response.configOptions as SessionConfigOption[]
      this.appliedCache.refresh(configOptions, 'session/set_config_option')
      this.emit(
        routeEvent(this.route(), sessionId, 'session', 'config_option_update', { configOptions }),
      )
      this.rememberModels()
    } catch (error) {
      this.forgetAppliedStateOnTimeout('session/set_config_option', error)
      throw this.rpcError(sessionId, 'session/set_config_option', error)
    }
  }

  /** A control RPC that reported an error changed nothing, so the cache is
   * still true and the next attempt simply retries. A control RPC that never
   * *answered* is a different animal: `withTimeout` cannot withdraw an ACP
   * request, so the write may still be applied by the agent seconds after we
   * gave up on it. The agent's real state is then unknown, and unknown is the
   * one thing the cache must never confuse with known — a stale
   * `currentValue` left skip-eligible is exactly how a prompt ends up
   * dispatching on a model nobody selected.
   *
   * So model it as unknown and drop everything. The cost is that the next
   * reconcile writes blindly (the old preamble: correct, just slower) until a
   * wire response reseeds the cache, which the first successful
   * `set_config_option` does. The alternative — killing the runtime — would
   * destroy a turn that may be streaming on another caller's behalf, since a
   * config write and a turn deliberately do not block each other once the
   * prompt has been dispatched. */
  private forgetAppliedStateOnTimeout(method: string, error: unknown): void {
    if (!(error instanceof RpcTimeoutError)) return
    this.appliedCache.invalidate()
    this.host.log({
      scope: 'acp',
      level: 'warn',
      message: 'Discarding applied config state: a config write timed out and may still land',
      data: { providerId: this.providerId, method, timeoutMs: error.timeoutMs },
    })
  }

  /** `session/set_model` costs ~2.9s on Cursor even when setting the identical
   * value and answers `{}`, so nothing can be cached and every call is sent.
   * Only agents that advertise no `category: 'model'` option come here
   * (OpenCode, at 16ms). */
  private async legacySetModel(sessionId: string, modelId: string): Promise<void> {
    try {
      await this.rpc(
        'session/set_model',
        this.timeouts.controlRequestMs,
        this.connection().request('session/set_model', { sessionId, modelId }),
      )
    } catch (error) {
      this.forgetAppliedStateOnTimeout('session/set_model', error)
      throw this.rpcError(sessionId, 'session/set_model', error)
    }
    this.emit(
      routeEvent(
        this.route(),
        sessionId,
        'session',
        'current_model_update',
        normalizeModelListing({ currentModelId: modelId }),
      ),
    )
  }

  /** `session/set_mode` reads nothing back either; see `legacySetModel`. */
  private async legacySetMode(sessionId: string, modeId: string): Promise<void> {
    try {
      await this.rpc(
        'session/set_mode',
        this.timeouts.controlRequestMs,
        this.connection().setSessionMode({ sessionId, modeId }),
      )
    } catch (error) {
      this.forgetAppliedStateOnTimeout('session/set_mode', error)
      throw this.rpcError(sessionId, 'session/set_mode', error)
    }
    if (this.reportedModes) this.reportedModes = { ...this.reportedModes, currentModeId: modeId }
  }

  private rejected(
    sessionId: string,
    reason: 'unsupported' | 'invalid',
    configId: string,
    value: string | boolean,
    intent: 'explicit' | 'desired',
  ): Error {
    const message =
      reason === 'unsupported'
        ? `${this.providerId} does not expose config option ${configId} for the current model`
        : `${this.providerId} does not advertise value ${String(value)} for config option ${configId}`
    return this.rpcError(sessionId, `session/set_config_option (${intent})`, new Error(message))
  }

  private emitConfigOptions(sessionId: string): void {
    this.emit(
      routeEvent(this.route(), sessionId, 'session', 'config_option_update', {
        configOptions: this.configOptions(),
      }),
    )
  }
  private emitModel(sessionId: string, modelId: string): void {
    this.emit(
      routeEvent(
        this.route(),
        sessionId,
        'session',
        'current_model_update',
        modelListingFromConfig(this.configOptions()) ??
          normalizeModelListing({ currentModelId: modelId }),
      ),
    )
  }
  private emitMode(sessionId: string, modeId: string): void {
    const listing = modeListingFromConfig(this.configOptions())
    this.emit(
      routeEvent(
        this.route(),
        sessionId,
        'session',
        'current_mode_update',
        listing
          ? this.presentModes(listing)
          : this.presentModes({
              ...(this.reportedModes?.availableModes
                ? { availableModes: this.reportedModes.availableModes }
                : {}),
              currentModeId: this.agentModeFor(modeId),
            }),
      ),
    )
  }

  // ------------------------------------------------------------------ replies

  respondPermission(requestId: string, outcome: PermissionOutcome): boolean {
    return this.permissions.respond(requestId, outcome)
  }
  respondExtension(requestId: string, response: unknown): boolean {
    return this.interactions.respond(requestId, response)
  }
  // Each of these hands the broker two things: the provider-native wire payload
  // it must reply with, and the same answer in the interaction's own vocabulary
  // so the settlement event can report what the user actually decided without
  // anybody downstream having to reverse-engineer a Cursor/OpenCode payload.
  respondQuestion(requestId: string, outcome: QuestionOutcome): boolean {
    const context = this.questionContexts.get(requestId)
    if (!context) return false
    const resolution = { kind: 'question', outcome } as const
    if ('native' in context) return this.interactions.respond(requestId, outcome, resolution)
    if ('permission' in context) {
      const response: acp.RequestPermissionResponse =
        outcome.outcome === 'answered'
          ? context.permission.respond(
              outcome.answers.flatMap((answer) => answer.selectedOptionIds ?? []),
            )
          : { outcome: { outcome: 'cancelled' } }
      return this.interactions.respond(requestId, response, resolution)
    }
    if ('elicitation' in context)
      return this.interactions.respond(requestId, context.elicitation.respond(outcome), resolution)
    if ('plan' in context) return false
    return this.interactions.respond(
      requestId,
      context.adapter.respond(outcome, context.params),
      resolution,
    )
  }
  respondPlan(requestId: string, outcome: PlanReviewOutcome): boolean {
    const context = this.questionContexts.get(requestId)
    if (!context || !('plan' in context)) return false
    return this.interactions.respond(requestId, context.plan.respond(outcome, context.params), {
      kind: 'plan_review',
      outcome,
    })
  }

  // ------------------------------------------------------------------ inbound

  private async permissionRequest(
    params: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    this.logInbound('session/request_permission', params)
    const sessionId = sessionIdOf(params)
    if (!sessionId || sessionId !== this.sessionIdValue)
      return { outcome: { outcome: 'cancelled' } }
    const p = object(params)
    const requestId = crypto.randomUUID()
    const tool = object(p.toolCall)
    // Raised while no turn runs (agy working on after its turn): declined
    // at once, whatever would answer it in a turn (the host's tools, Full
    // access), and said where the user can see it.
    if (this.config.quirks.cancelPermissionsOutsideTurn && !this.inFlightPrompt)
      return this.declineOutsideTurn(sessionId, tool)
    // A question the agent asks through the permission method is put to the
    // user as a question, never answered by any approval rule below. One
    // that cannot be read as a question is still never answered for the
    // user: it is shown as a plain request.
    const question = this.hook('permissionQuestion', () => this.adapter.permissionQuestion?.(p))
    if (question)
      return this.permissionAsQuestion(requestId, sessionId, question, string(tool.toolCallId))
    const asksUser =
      this.hook('isQuestionRequest', () => this.adapter.isQuestionRequest?.(p)) === true
    const offered: PermissionOption[] = (Array.isArray(p.options) ? p.options : []).map((v) => {
      const o = object(v)
      return {
        optionId: string(o.optionId) ?? '',
        name: string(o.name) ?? '',
        kind: (string(o.kind) ?? 'reject_once') as PermissionOption['kind'],
      }
    })
    // Only ever the one call, unless the provider opts in to its "always"
    // (`quirks.autoAllowAlways`): with no `allow_once` offered, the user is
    // asked instead.
    const allowOnce = (): acp.RequestPermissionResponse | undefined => {
      const allow =
        offered.find((option) => option.kind === 'allow_once') ??
        (this.config.quirks.autoAllowAlways
          ? offered.find((option) => option.kind === 'allow_always')
          : undefined)
      return allow ? { outcome: { outcome: 'selected', optionId: allow.optionId } } : undefined
    }
    // The host's own tools act only on the host's records: the agent asking
    // to run one is answered here, never put to the user (Cursor asks for
    // every MCP tool).
    const toolCallId = string(tool.toolCallId)
    const tracked = toolCallId !== undefined ? this.trackedTools.get(toolCallId) : undefined
    if (
      !asksUser &&
      ((toolCallId !== undefined && this.hostToolCallIds.has(toolCallId)) ||
        this.isHostToolCall(tool) ||
        (this.isHostToolRequest(p, tracked?.latest) &&
          (!tracked || this.isHostToolRequest(p, tracked.first))))
    ) {
      const allowed = allowOnce()
      if (allowed) return allowed
    }
    // The access level in force answers for the user where it says to.
    if (!asksUser && accessApproves(this.levelInForce(), string(tool.kind))) {
      const allowed = allowOnce()
      if (allowed) return allowed
    }
    const options =
      this.hook('permissionOptions', () => this.adapter.permissionOptions?.(offered, p)) ?? offered
    const rawTitle = string(tool.title) ?? ''
    const title =
      this.hook('permissionTitle', () => this.adapter.permissionTitle?.(rawTitle, p)) ?? rawTitle
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString()
    this.emit(
      routeEvent(this.route(), sessionId, 'permission', 'permission_request', {
        requestId,
        sessionId,
        toolCall: {
          toolCallId: string(tool.toolCallId) ?? '',
          title,
          kind: string(tool.kind),
          rawInput: tool.rawInput,
        },
        options,
        expiresAt,
      }),
    )
    return new Promise((resolve) =>
      this.permissions.add(requestId, {
        providerId: this.providerId,
        threadId: this.threadIdValue,
        workspaceId: this.workspaceIdValue,
        sessionId,
        options,
        resolve,
      }),
    )
  }

  /**
   * A request raised while no turn runs (an agent working on after its
   * turn: a command it kept running, a subagent in the background), with no
   * turn to show it in: declined at once rather than left five minutes for
   * an answer nobody can give, and said where the user can see it. The
   * request names no subagent, so it is not filed as one's; the notice goes
   * to the page of the subagents then running in the background, saying
   * which of them asked is not known when more than one is.
   */
  private declineOutsideTurn(
    sessionId: string,
    tool: Record<string, unknown>,
  ): acp.RequestPermissionResponse {
    const title = string(tool.title)?.trim()
    this.host.log({
      scope: 'acp',
      level: 'warn',
      message: 'Declining a permission request raised outside any turn',
      data: { providerId: this.providerId, title },
    })
    const watch = this.adapter.subtaskWatch
    const background =
      (watch?.background && this.hook('subtaskWatch.background', () => watch.background?.())) || []
    if (background.length === 0) return { outcome: { outcome: 'cancelled' } }
    const asked = title ? `"${title.slice(0, 200)}"` : 'a permission'
    const message =
      background.length === 1
        ? `Antigravity asked for ${asked} after the turn that started this subagent ended, so it was declined; it may have been this subagent asking.`
        : `Antigravity asked for ${asked} after the turn ended, so it was declined; it may have been one of the ${background.length} subagents running in the background.`
    for (const taskId of background)
      this.emit({
        ...routeEvent(this.route(), sessionId, 'session', 'provider_notice', {
          kind: 'warning',
          message,
        }),
        subtaskId: taskId,
      })
    return { outcome: { outcome: 'cancelled' } }
  }

  /** A permission request put to the user as the question it really is. */
  private async permissionAsQuestion(
    requestId: string,
    sessionId: string,
    question: AcpPermissionQuestion,
    toolCallId: string | undefined,
  ): Promise<acp.RequestPermissionResponse> {
    this.questionContexts.set(requestId, { permission: question })
    const outcomePromise = this.awaitDeferred(
      requestId,
      sessionId,
      'session/request_permission',
      'question',
    )
    this.emit(
      routeEvent(this.route(), sessionId, 'session', 'question_request', {
        requestId,
        sessionId,
        ...(question.title ? { title: question.title } : {}),
        questions: [question.question],
        ...(toolCallId ? { toolCallId } : {}),
      }),
    )
    const outcome = await outcomePromise
    return outcome.outcome === 'responded'
      ? (outcome.response as acp.RequestPermissionResponse)
      : { outcome: { outcome: 'cancelled' } }
  }

  /** Whether the provider's adapter recognises this request as one for the
   * host's own tools. Only while this runtime holds a grant to them. */
  private isHostToolRequest(
    request: Record<string, unknown>,
    tracked: Record<string, unknown> | undefined,
  ): boolean {
    const host = this.host.agentTools
    if (!host || !this.remoteTools || !this.adapter.isHostToolRequest) return false
    const tools = {
      serverName: this.hostServerName ?? host.serverName,
      toolNames: host.tools.map((tool) => tool.name),
    }
    return (
      this.hook('isHostToolRequest', () =>
        this.adapter.isHostToolRequest?.(request, tools, tracked),
      ) === true
    )
  }

  /** Run one adapter hook. A hook that throws is logged and read as absent:
   * a provider quirk must never cost the user a turn. */
  private hook<T>(name: string, run: () => T): T | undefined {
    try {
      return run()
    } catch (error) {
      this.logHookFailure(name, error)
      return undefined
    }
  }

  /** Tool calls the agent made to the host's own tools, by provider id. */
  private readonly hostToolCallIds = new Set<string>()
  /** What each of this turn's tool calls reported, as the agent sent it
   * (before the adapter rewrote it), for a permission request that names its
   * call by id alone: its kind, title, input, locations, content, `_meta`.
   * `first` is the call as first announced, kept as it was; `latest` is what
   * it says now. A host-tool rule must hold for both, so a later
   * `tool_call` reusing the id cannot borrow an earlier call's marks. */
  private readonly trackedTools = new Map<
    string,
    { first: Record<string, unknown>; latest: Record<string, unknown> }
  >()

  private trackTool(raw: Record<string, unknown>): void {
    const id = string(raw.toolCallId)
    if (!id) return
    const known = this.trackedTools.get(id)
    // A new `tool_call` announces a call afresh: nothing carries over.
    const base = raw.sessionUpdate === 'tool_call' || !known ? {} : known.latest
    const latest: Record<string, unknown> = { ...base }
    for (const key of ['kind', 'title', 'rawInput', 'locations', 'content', '_meta'] as const) {
      // An explicit null clears the field; only an absent one leaves it.
      if (raw[key] === null) delete latest[key]
      else if (raw[key] !== undefined) latest[key] = raw[key]
    }
    this.trackedTools.set(id, { first: known?.first ?? latest, latest })
  }

  /** Whether the agent names this call as one of the host's tools, by a field
   * its MCP client fills in and no tool input can: Cursor's
   * `rawInput.providerIdentifier` (the MCP server) with `toolName`. Never by
   * title: OpenCode titles a shell call with its command, so a command
   * spelled like the tool would pass (its prompt is kept from being raised
   * instead, see `allowHostTools`). Only while this runtime holds a grant. */
  private isHostToolCall(tool: { rawInput?: unknown }): boolean {
    const host = this.host.agentTools
    if (!host || !this.remoteTools || this.config.quirks.hostToolMark !== 'providerIdentifier')
      return false
    const input = object(tool.rawInput)
    const named = string(input.toolName)
    return (
      string(input.providerIdentifier) === host.serverName &&
      named !== undefined &&
      host.tools.some((item) => item.name === named)
    )
  }

  private noteHostToolCall(tool: { toolCallId: string; rawInput?: unknown }, fresh: boolean) {
    if (!tool.toolCallId) return
    if (this.isHostToolCall(tool)) this.hostToolCallIds.add(tool.toolCallId)
    // A call announced afresh under the same id is judged afresh.
    else if (fresh) this.hostToolCallIds.delete(tool.toolCallId)
  }

  private async sessionUpdate(params: acp.SessionNotification): Promise<void> {
    this.logInbound('session/update', params)
    const p = object(params)
    const sessionId = string(p.sessionId)
    if (!sessionId || sessionId !== this.sessionIdValue) {
      this.host.log({
        scope: 'acp',
        level: 'warn',
        message: 'Dropping update for unknown ACP session',
        data: { sessionId },
      })
      return
    }
    const raw = object(p.update)
    // The provider's quirks first: what it reports in its own shape (a
    // checklist sent as tool calls, oversized tool payloads) is read as what
    // it means. A hook that fails leaves the update as the agent sent it.
    const rewritten = this.adapter.update
      ? (() => {
          try {
            return this.adapter.update(raw)
          } catch (error) {
            this.logHookFailure('update', error)
            return raw
          }
        })()
      : raw
    const rawKind = string(raw.sessionUpdate)
    if (rawKind === 'tool_call' || rawKind === 'tool_call_update') {
      this.trackTool(raw)
      // Marked from what the agent sent, never from an adapter's rewrite:
      // a rewrite can put a tool's own arguments where the agent's marks were.
      this.noteHostToolCall(
        { toolCallId: string(raw.toolCallId) ?? '', rawInput: raw.rawInput },
        rawKind === 'tool_call',
      )
    }
    if (rewritten === undefined) return
    const update = object(rewritten)
    // A tool's own name only from a provider's adapter, which sets it on
    // purpose; a field an agent happened to send must not change how any
    // other provider's tools read.
    const toolName = this.adapter.update ? string(update.toolName) : undefined
    const cursor = string(update.resumeCursor) ?? string(object(update._meta).cursor)
    if (cursor) this.resumeCursorValue = cursor
    const kind = string(update.sessionUpdate)
    if (kind === 'agent_thought_chunk') {
      // ACP has no block framing for reasoning: it streams thinking as plain
      // text chunks and says nothing when a block ends, so every chunk is a
      // `delta`. The run is opened by the first delta and closed by the next
      // non-thought event (an agent message chunk, a tool call, the end of the
      // turn) exactly as it always was — `phase` exists for providers whose
      // thinking blocks carry no text and therefore cannot be closed that way.
      this.emit(
        routeEvent(this.route(), sessionId, 'stream', kind, {
          messageId: string(update.messageId),
          phase: 'delta',
          content: contentBlock(update.content),
        }),
      )
      return
    }
    if (kind === 'user_message_chunk' || kind === 'agent_message_chunk') {
      // An agent that echoes the user's message back (or replays it on a
      // load) would show the instructions block as if the user had typed it.
      if (kind === 'user_message_chunk' && isInstructionsBlock(update.content)) return
      this.emit(
        routeEvent(this.route(), sessionId, 'stream', kind, {
          messageId: string(update.messageId),
          content: contentBlock(update.content),
        }),
      )
      return
    }
    if (kind === 'tool_call') {
      const tool = toolCallOf(update, toolName)
      const subtask = this.subtaskFromTool(tool, 'call')
      this.emit(
        subtask
          ? routeEvent(this.route(), sessionId, 'session', 'subtask_update', subtask)
          : routeEvent(this.route(), sessionId, 'tool', 'tool_call', tool),
      )
      return
    }
    if (kind === 'tool_call_update') {
      const tool = toolCallUpdateOf(update, toolName)
      const subtask = this.subtaskFromTool(tool, 'update')
      this.emit(
        subtask
          ? routeEvent(this.route(), sessionId, 'session', 'subtask_update', subtask)
          : routeEvent(this.route(), sessionId, 'tool', 'tool_call_update', tool),
      )
      return
    }
    if (kind === 'plan') {
      if (this.config.quirks.suppressPlanUpdates) {
        /* OpenCode does not expose enough stable tool metadata to identify todo mirrors reliably, so the conservative documented fallback is to suppress every plan update. */ return
      }
      this.emit(
        routeEvent(this.route(), sessionId, 'session', 'plan_update', {
          entries: update.entries ?? [],
          explanation: update.explanation,
        }),
      )
      return
    }
    if (kind === 'available_commands_update') {
      this.emit(
        routeEvent(this.route(), sessionId, 'session', 'available_commands_update', {
          availableCommands: update.availableCommands ?? [],
        }),
      )
      return
    }
    if (kind === 'current_mode_update') {
      const modes = normalizeModeListing(
        update.modes ?? {
          currentModeId: update.currentModeId,
          availableModes: update.availableModes,
        },
      )
      this.noteExternalChange(this.appliedCache.modeConfigId, modes.currentModeId)
      this.reportedModes = {
        ...this.reportedModes,
        ...(modes.availableModes ? { availableModes: modes.availableModes } : {}),
        ...(modes.currentModeId !== undefined ? { currentModeId: modes.currentModeId } : {}),
      }
      this.emit(
        routeEvent(
          this.route(),
          sessionId,
          'session',
          'current_mode_update',
          this.presentModes(modes),
        ),
      )
      return
    }
    if (kind === 'current_model_update') {
      const models = normalizeModelListing(
        update.models ?? {
          currentModelId: update.currentModelId,
          availableModels: update.availableModels,
        },
      )
      this.noteExternalChange(this.appliedCache.modelConfigId, models.currentModelId)
      this.emit(routeEvent(this.route(), sessionId, 'session', 'current_model_update', models))
      return
    }
    if (kind === 'config_option_update') {
      const configOptions = (update.configOptions ?? []) as SessionConfigOption[]
      this.appliedCache.refresh(configOptions, 'config_option_update')
      this.emit(
        routeEvent(this.route(), sessionId, 'session', 'config_option_update', { configOptions }),
      )
      this.rememberModels()
      return
    }
    if (kind === 'session_info_update') {
      const title = string(update.title)?.trim()
      this.emit(
        routeEvent(this.route(), sessionId, 'session', 'session_info_update', {
          title: title ?? null,
          updatedAt: string(update.updatedAt) ?? null,
        }),
      )
      if (title)
        this.host.onSessionTitle?.({
          threadId: this.threadIdValue,
          workspaceId: this.workspaceIdValue,
          title,
        })
      return
    }
    if (kind === 'usage_update') {
      this.emit(
        routeEvent(this.route(), sessionId, 'session', 'usage_update', {
          used: number(update.used) ?? 0,
          size: number(update.size) ?? 0,
          cost: update.cost,
        }),
      )
      return
    }
    this.emit(
      routeEvent(this.route(), sessionId, 'error', 'rpc_error', {
        source: 'session/update',
        message: `Unknown session update: ${kind ?? 'missing'}`,
        details: update,
      }),
    )
  }

  /** Route a tool call through the provider's subtask classifier. A claimed
   * toolCallId never emits raw tool events again: if the adapter passes on a
   * later update we synthesize a status-only SubtaskUpdate to keep the part
   * consistent. */
  private subtaskFromTool(
    tool: ToolCall | ToolCallUpdate,
    phase: 'call' | 'update',
  ): SubtaskUpdate | undefined {
    const fromToolCall = this.config.subtasks?.fromToolCall
    if (!fromToolCall || !tool.toolCallId) return undefined
    const tracked = this.subtaskToolIds.has(tool.toolCallId)
    const update = fromToolCall(tool, { phase, tracked })
    if (update) {
      this.subtaskToolIds.add(tool.toolCallId)
      // A subagent the agent keeps the work of off the wire is followed from
      // its first report; later frames of its call add what they carry.
      const watch = this.adapter.subtaskWatch
      if (watch) {
        this.hook('subtaskWatch.track', () => watch.track(update, tool))
        this.watchSubtasks()
      }
      return update.status
        ? { ...update, statusSource: update.statusSource ?? 'task_event' }
        : update
    }
    if (!tracked) return undefined
    const status = subtaskStatusFromTool(tool.status)
    return {
      taskId: tool.toolCallId,
      ...(status ? { status, statusSource: 'task_event' as const } : {}),
    }
  }

  // ------------------------------------------------- subagents off the wire

  /** The poll loop of the provider's `subtaskWatch`, while one runs. */
  private subtaskPoll: Promise<void> | undefined
  /** Ends the poll loop's wait early: the process exited. */
  private wakeSubtaskPoll: (() => void) | undefined

  /** Follow the subagents the provider's watch holds, if it holds any and no
   * loop already does. One loop per process; it ends when the watch has
   * nothing left or the process exits, and starts again on the next one. */
  private watchSubtasks(): void {
    const watch = this.adapter.subtaskWatch
    if (!watch || this.subtaskPoll || this.exitValue) return
    if (this.hook('subtaskWatch.watching', () => watch.watching()) !== true) return
    this.subtaskPoll = this.pollSubtasks(watch)
      .catch((error: unknown) => this.logHookFailure('subtaskWatch.loop', error))
      .finally(() => {
        this.subtaskPoll = undefined
        // A subagent tracked while the loop was finishing still needs one.
        this.watchSubtasks()
      })
  }

  private async pollSubtasks(watch: NonNullable<AcpSessionAdapter['subtaskWatch']>) {
    while (!this.exitValue && this.hook('subtaskWatch.watching', () => watch.watching())) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(1, watch.intervalMs))
        timer.unref?.()
        this.wakeSubtaskPoll = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      this.wakeSubtaskPoll = undefined
      const sessionId = this.sessionIdValue
      if (this.exitValue || !sessionId) return
      let reports: AcpSubtaskReport[] = []
      try {
        reports = await watch.poll({ sessionId, turnActive: this.inFlightPrompt !== undefined })
      } catch (error) {
        this.logHookFailure('subtaskWatch.poll', error)
      }
      // The process may have gone while the watch read: its exit already
      // ended every subagent, and nothing may say otherwise after it.
      if (this.exitValue) return
      // A listener that throws on one report must cost the loop nothing:
      // it runs outside any caller that could catch it.
      try {
        this.emitSubtaskReports(sessionId, reports)
      } catch (error) {
        this.logHookFailure('subtaskWatch.emit', error)
      }
    }
  }

  /** What the watch makes of the session's turn ending, said before the
   * turn's own end so the host never ends a subagent that runs on. */
  private subtasksAfterTurn(sessionId: string, cancelled: boolean): void {
    const watch = this.adapter.subtaskWatch
    if (!watch?.turnEnded) return
    const reports = this.hook('subtaskWatch.turnEnded', () => watch.turnEnded?.({ cancelled }))
    if (reports) this.emitSubtaskReports(sessionId, reports)
  }

  private emitSubtaskReports(sessionId: string, reports: readonly AcpSubtaskReport[]): void {
    for (const report of reports) {
      if ('subtask' in report) {
        const update = report.subtask
        this.emit(
          routeEvent(
            this.route(),
            sessionId,
            'session',
            'subtask_update',
            update.status
              ? { ...update, statusSource: update.statusSource ?? 'task_event' }
              : update,
          ),
        )
        continue
      }
      const event = this.subtaskWorkEvent(sessionId, report)
      if (event) this.emit({ ...event, subtaskId: report.taskId })
    }
  }

  /** One piece of a subagent's work as the event the session's own would
   * be. Never classified as a subagent of the session's, never counted as a
   * call to the host's tools: it is the subagent's. */
  private subtaskWorkEvent(
    sessionId: string,
    report: Extract<AcpSubtaskReport, { taskId: string }>,
  ): BackendEvent | undefined {
    if ('notice' in report)
      return routeEvent(this.route(), sessionId, 'session', 'provider_notice', report.notice)
    const update = report.work
    const kind = string(update.sessionUpdate)
    if (kind === 'agent_thought_chunk')
      return routeEvent(this.route(), sessionId, 'stream', kind, {
        phase: 'delta',
        content: contentBlock(update.content),
      })
    if (kind === 'agent_message_chunk')
      return routeEvent(this.route(), sessionId, 'stream', kind, {
        content: contentBlock(update.content),
      })
    if (kind === 'tool_call')
      return routeEvent(this.route(), sessionId, 'tool', kind, toolCallOf(update))
    if (kind === 'tool_call_update')
      return routeEvent(this.route(), sessionId, 'tool', kind, toolCallUpdateOf(update))
    return undefined
  }

  /** Cursor extension params often omit sessionId entirely. A process owning
   * exactly one session has an unambiguous correlation target, so the
   * sole-session fallback is always right — which is what let Phase 1 delete
   * the `correlateSessionlessExtensionsToActivePrompt` quirk and, with it, the
   * app-wide serialisation of Cursor prompts. */
  private routable(params: unknown): boolean {
    const sessionId = sessionIdOf(params)
    if (sessionId) return sessionId === this.sessionIdValue
    return this.sessionIdValue !== undefined
  }

  private async elicitationRequest(
    params: acp.CreateElicitationRequest,
  ): Promise<acp.CreateElicitationResponse> {
    this.logInbound(ACP_ELICITATION_METHOD, params)
    const sessionId = this.routable(params) ? this.sessionIdValue : undefined
    const adapter =
      this.hook('elicitation', () => this.adapter.elicitation?.(params)) ??
      parseAcpFormElicitation(params)
    if (!sessionId || !adapter) {
      this.host.log({
        scope: 'acp',
        level: 'warn',
        message: 'Declining unsupported or unrouteable ACP elicitation',
        data: { providerId: this.providerId, mode: string(object(params).mode) },
      })
      return { action: 'cancel' }
    }

    const requestId = crypto.randomUUID()
    this.questionContexts.set(requestId, { elicitation: adapter })
    const response = this.awaitDeferred(requestId, sessionId, ACP_ELICITATION_METHOD, 'question')
    this.emit(
      routeEvent(this.route(), sessionId, 'session', 'question_request', {
        requestId,
        sessionId,
        title: adapter.title,
        questions: adapter.questions,
      }),
    )
    const outcome = await response
    return outcome.outcome === 'responded'
      ? (outcome.response as acp.CreateElicitationResponse)
      : { action: 'cancel' }
  }

  private async extensionRequest(
    method: string,
    params: unknown,
  ): Promise<Record<string, unknown>> {
    this.logInbound(method, params)
    const sessionId = this.routable(params) ? this.sessionIdValue : undefined
    const requestId = crypto.randomUUID()
    const subtaskParser = this.config.subtasks?.fromExtension?.[method]
    if (subtaskParser && sessionId) {
      const parsed = subtaskParser(params)
      if (parsed) {
        this.emit(routeEvent(this.route(), sessionId, 'session', 'subtask_update', parsed))
        // Metadata-bearing requests (cursor/task) block the provider's turn;
        // ack immediately, there is nothing to review.
        return {}
      }
    }
    const planSnapshot = this.extensions.planSnapshot(method)
    if (planSnapshot && sessionId) {
      const snapshot = planSnapshot(params)
      if (snapshot) {
        const merged = this.mergePlanTodos(snapshot)
        this.emit(
          routeEvent(this.route(), sessionId, 'session', 'plan_update', {
            entries: this.planEntries(merged),
          }),
        )
        // Snapshot requests are acked immediately; the bridge discards the
        // response and they never ride the extension broker.
        return {}
      }
    }
    const planAdapter = this.extensions.planAdapter(method)
    const parsedPlan = planAdapter && sessionId ? planAdapter.parse(params) : undefined
    if (sessionId && planAdapter && parsedPlan) {
      this.questionContexts.set(requestId, { plan: planAdapter, params })
      // Register the broker before the review request reaches UI listeners so a
      // fast local renderer cannot answer before respondPlan has anything to settle.
      const outcomePromise = this.awaitDeferred(
        requestId,
        sessionId,
        method,
        'plan_review',
        PLAN_REVIEW_TIMEOUT_MS,
      )
      this.emit(
        routeEvent(this.route(), sessionId, 'session', 'plan_review_request', {
          ...parsedPlan,
          requestId,
          sessionId,
        }),
      )
      const outcome = await outcomePromise
      if (outcome.outcome === 'responded') return object(outcome.response)
      // Cancelled/timed out: the registry default maps to "User cancelled".
      return object(await this.extensions.request(method, params))
    }
    const adapter = this.extensions.questionAdapter(method)
    const parsed = adapter && sessionId ? adapter.parse(params) : undefined
    if (sessionId && adapter && parsed) {
      this.questionContexts.set(requestId, { adapter, params })
      // The broker must exist before UI listeners see the request; a fast local
      // renderer can otherwise answer before respondQuestion has anything to settle.
      const outcomePromise = this.awaitDeferred(requestId, sessionId, method, 'question')
      this.emit(
        routeEvent(this.route(), sessionId, 'session', 'question_request', {
          requestId,
          sessionId,
          title: parsed.title,
          questions: parsed.questions,
          ...(parsed.toolCallId ? { toolCallId: parsed.toolCallId } : {}),
        }),
      )
      const outcome = await outcomePromise
      if (outcome.outcome === 'responded') return object(outcome.response)
      return object(await this.extensions.request(method, params))
    }
    if (sessionId)
      this.emit(
        routeEvent(this.route(), sessionId, 'extension', 'extension_request', {
          requestId,
          method,
          params,
        }),
      )
    if (sessionId && this.extensions.isDeferred(method)) {
      const outcome = await this.awaitDeferred(requestId, sessionId, method, 'extension')
      if (outcome.outcome === 'responded') return object(outcome.response)
      // Cancelled/timed out: fall back to the provider's static response.
      return object(await this.extensions.request(method, params))
    }
    const response = object(await this.extensions.request(method, params))
    if (sessionId)
      this.emit(
        routeEvent(this.route(), sessionId, 'extension', 'extension_resolved', {
          requestId,
          method,
          outcome: { outcome: 'responded', response },
        }),
      )
    return response
  }

  private async extensionNotification(method: string, params: unknown): Promise<void> {
    this.logInbound(method, params)
    // Sessionless notifications (e.g. cursor/*) fall back to this runtime's
    // sole session like requests do, instead of being silently dropped.
    const sessionId = this.routable(params) ? this.sessionIdValue : undefined
    const subtaskParser = this.config.subtasks?.fromExtension?.[method]
    if (subtaskParser && sessionId) {
      const parsed = subtaskParser(params)
      if (parsed) {
        this.emit(routeEvent(this.route(), sessionId, 'session', 'subtask_update', parsed))
        return
      }
    }
    if (sessionId)
      this.emit(
        routeEvent(this.route(), sessionId, 'extension', 'extension_notification', {
          method,
          params,
        }),
      )
    await this.extensions.notification(method, params)
  }

  private async nativeQuestionRequest(request: OpenCodeQuestionRequest): Promise<void> {
    const nativeQuestions = this.nativeQuestions
    if (request.sessionId !== this.sessionIdValue || !nativeQuestions) {
      this.host.log({
        scope: 'acp',
        level: 'warn',
        message: 'Rejecting question for an unknown OpenCode ACP session',
        data: { sessionId: request.sessionId, requestId: request.requestId },
      })
      await nativeQuestions?.respond(request.requestId, {
        outcome: 'cancelled',
        reason: 'session_closed',
      })
      return
    }
    const requestId = `opencode:${request.requestId}`
    if (this.questionContexts.has(requestId)) return
    this.questionContexts.set(requestId, { native: request.requestId })
    const outcomePromise = this.awaitDeferred(
      requestId,
      request.sessionId,
      'opencode/question',
      'question',
    )
    this.emit(
      routeEvent(this.route(), request.sessionId, 'session', 'question_request', {
        requestId,
        sessionId: request.sessionId,
        title: request.title,
        questions: request.questions,
      }),
    )
    const outcome = await outcomePromise
    if (outcome.outcome === 'cancelled' && outcome.reason !== 'timeout') return
    const responseOutcome: QuestionOutcome =
      outcome.outcome === 'responded'
        ? (outcome.response as QuestionOutcome)
        : { outcome: 'cancelled', reason: outcome.reason }
    await nativeQuestions.respond(request.requestId, responseOutcome)
  }

  /** Park a request on the app-wide interaction broker until the UI answers it.
   * The question context is dropped here rather than in the broker's settle
   * hook, because the broker is shared by every runtime.
   *
   * `kind` is what tells the broker which resolution event this settlement
   * becomes. Everything ACP parks arrives over `_ext`, but the kind is a
   * property of what is being asked, not of the transport that carried it. */
  private awaitDeferred(
    requestId: string,
    sessionId: string,
    method: string,
    kind: InteractionKind,
    timeoutMs?: number,
  ): Promise<InteractionOutcome> {
    return new Promise<InteractionOutcome>((resolve) =>
      this.interactions.add(
        requestId,
        {
          kind,
          providerId: this.providerId,
          threadId: this.threadIdValue,
          workspaceId: this.workspaceIdValue,
          sessionId,
          method,
          resolve,
        },
        timeoutMs,
      ),
    ).finally(() => this.questionContexts.delete(requestId))
  }

  private mergePlanTodos(snapshot: PlanSnapshot): PlanTodo[] {
    if (!snapshot.merge) {
      this.lastPlanTodos = snapshot.todos
      return snapshot.todos
    }
    const incoming = new Map(snapshot.todos.map((todo) => [todo.id, todo]))
    const seen = new Set<string>()
    const merged: PlanTodo[] = []
    for (const todo of this.lastPlanTodos) {
      merged.push(incoming.get(todo.id) ?? todo)
      seen.add(todo.id)
    }
    for (const todo of snapshot.todos) if (!seen.has(todo.id)) merged.push(todo)
    this.lastPlanTodos = merged
    return merged
  }

  private planEntries(todos: readonly PlanTodo[]): PlanEntry[] {
    return todos.flatMap((todo) => {
      if (todo.status === 'cancelled') return []
      const status =
        todo.status === 'in_progress'
          ? 'in_progress'
          : todo.status === 'completed'
            ? 'completed'
            : 'pending'
      return [{ content: todo.content, priority: 'medium' as const, status }]
    })
  }

  // ------------------------------------------------------------------ helpers

  private route(): BackendRoute {
    return { threadId: this.threadIdValue, workspaceId: this.workspaceIdValue }
  }
  private emit(event: BackendEvent): void {
    for (const listener of this.listeners) listener(event)
  }
  private logInbound(method: string, data: unknown): void {
    this.host.log({ scope: 'acp', level: 'info', message: `[event] <- ${method}`, data })
  }
  private connection(): acp.ClientSideConnection {
    if (!this.transport) throw new Error(`ACP runtime unavailable for ${this.providerId}`)
    return this.transport.connection
  }
  /** Bound one RPC. `AcpBackend` enforced none of these: an agent that
   * accepted a request and never answered hung its caller forever, and a
   * hung `set_config_option` hangs the *prompt* behind it, because
   * `ensureSession` reconciles config before prompting. `session/prompt` is
   * the deliberate exception and never comes through here. */
  private rpc<T>(method: string, timeoutMs: number, work: Promise<T>): Promise<T> {
    return withTimeout(
      work,
      timeoutMs,
      () => new RpcTimeoutError(this.providerId, method, timeoutMs),
    )
  }
  private configOptions(): SessionConfigOption[] {
    return [...(this.appliedCache.state?.options.values() ?? [])]
  }
  /** Start if necessary and return this runtime's session id. Config writes
   * issued from `bootstrap` must not re-enter `start`, so an existing session
   * short-circuits. */
  private async ready(): Promise<string> {
    if (this.sessionIdValue) return this.sessionIdValue
    const result = await this.start()
    return result.sessionId
  }
  private pickAuthMethod(methods: AuthMethod[]): string | undefined {
    for (const hint of this.config.auth.methodHints) {
      const match =
        methods.find((m) => m.id === hint) ??
        methods.find((m) => m.id.toLowerCase().includes(hint.toLowerCase()))
      if (match) return match.id
    }
    return methods[0]?.id
  }
  private authRequired(methods: AuthMethod[] | undefined, message: string): AuthRequiredError {
    const loginHint = this.launch?.loginInstruction ?? this.config.auth.loginInstruction
    this.emit(
      routeEvent(this.route(), undefined, 'error', 'auth_required', {
        message,
        authMethods: methods,
        loginHint,
      }),
    )
    return new AuthRequiredError(this.providerId, message, loginHint)
  }
  private rpcError(sessionId: string | undefined, source: string, error: unknown): Error {
    if (this.isAuthError(error, 'turn')) return this.authRequired(undefined, errorMessage(error))
    const problem = problemFromMessage(errorMessage(error))
    this.emit(
      routeEvent(this.route(), sessionId, 'error', 'rpc_error', {
        source,
        message: errorMessage(error),
        ...(problem ? { problem } : {}),
        code: errorCode(error),
        details: object(error).data,
      }),
    )
    return error instanceof Error ? error : new Error(errorMessage(error))
  }
}

/** Cursor exposes some booleans as `"true"`/`"false"` selects, so a notified
 * current value arrives as a string whichever shape the option has. */
function withCurrentValue(option: SessionConfigOption, value: string): SessionConfigOption {
  if (option.type === 'boolean') return { ...option, currentValue: value === 'true' }
  return { ...option, currentValue: value }
}

/** The instructions as a block of their own ahead of the user's message,
 * marked as context rather than something the user said. */
export function instructionsBlock(instructions: string): string {
  return `${INSTRUCTIONS_OPEN}\n${instructions.trim()}\n${INSTRUCTIONS_CLOSE}`
}
const INSTRUCTIONS_OPEN = '<system-reminder>'
const INSTRUCTIONS_CLOSE = '</system-reminder>'

/** Whether an echoed content block is the instructions block, by its whole text. */
function isInstructionsBlock(content: unknown): boolean {
  const block = object(content)
  if (string(block.type) !== 'text') return false
  const text = (string(block.text) ?? '').trim()
  return text.startsWith(INSTRUCTIONS_OPEN) && text.endsWith(INSTRUCTIONS_CLOSE)
}

/**
 * Write the instructions where a provider's config can name them, for one
 * process. The temp folder is shared with every user of the machine, so
 * nothing in it is at a name anyone could guess or make first: `mkdtemp`
 * makes a new folder only this user can enter (0700), and the file is
 * created in it, never opened if something is already there (`wx`), and
 * readable only by this user (0600). The runtime removes the folder when
 * its process exits; the agent reads the file for as long as it runs.
 */
export function writeInstructionsFile(instructions: string): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'openmanager-instructions-'))
  const file = join(dir, 'instructions.md')
  try {
    writeFileSync(file, instructions, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
  return { dir, file }
}

export type AcpSessionRuntimeFactoryDeps = {
  configs: Readonly<Record<ProviderId, ProviderConfig>>
  host: Pick<HostDeps, 'log' | 'onSessionTitle' | 'agentTools' | 'stateDir' | 'clientVersion'>
  permissions: PermissionBroker
  interactions: InteractionBroker
  connections: AcpConnectionFactory
  timeouts?: Partial<RuntimeTimeouts>
}

export class AcpSessionRuntimeFactory implements ManagedSessionRuntimeFactory {
  constructor(private readonly deps: AcpSessionRuntimeFactoryDeps) {}

  create(spec: SessionRuntimeSpec): ManagedSessionRuntime {
    return new AcpSessionRuntimeImpl(spec, {
      config: requireAcpConfig(this.deps.configs, spec.providerId),
      host: this.deps.host,
      permissions: this.deps.permissions,
      interactions: this.deps.interactions,
      connections: this.deps.connections,
      ...(this.deps.timeouts ? { timeouts: this.deps.timeouts } : {}),
    })
  }
}

/** `<name>_<10 of [a-z0-9]>`: unguessable, short, and unchanged by an agent
 * that rewrites server names to `[A-Za-z0-9_-]` (as long as `name` is). */
export function randomServerName(name: string): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  // Bytes from 252 up are drawn again: 252 = 7 * 36, so each of the 36
  // characters is equally likely (about 51.7 bits for the ten of them).
  const limit = 256 - (256 % alphabet.length)
  let suffix = ''
  while (suffix.length < 10) {
    for (const byte of randomBytes(16)) {
      if (byte < limit && suffix.length < 10) suffix += alphabet[byte % alphabet.length]
    }
  }
  return `${name}_${suffix}`
}
