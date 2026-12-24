import type {
  CanUseTool,
  EffortLevel,
  Options,
  PermissionMode,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import type {
  BackgroundTask,
  ModelListing,
  ModelOption,
  PermissionOption,
  PermissionOutcome,
  PlanReviewOutcome,
  PromptInput,
  ProviderId,
  ProviderSessionInfo,
  QuestionOutcome,
  SessionConfigOption,
} from '@agentpack/contract'
import type {
  BackendEvent,
  BackendEventListener,
  BackendRoute,
  SessionResult,
} from '../../backends/Backend.js'
import { CapabilityMissingError, SessionUnknownError } from '../../core/errors.js'
import type {
  InteractionBroker,
  InteractionKind,
  InteractionOutcome,
} from '../../core/InteractionBroker.js'
import { PERMISSION_TIMEOUT_MS, type PermissionBroker } from '../../core/PermissionBroker.js'
import type { HostDeps } from '../../host.js'
import { claudeMcpTools, claudeToolName } from '../../tools/agent-tools.js'
import type { ClaudeProviderConfig } from '../../providers/index.js'
import type { AppliedSessionState } from '../AppliedConfigCache.js'
import { DEFAULT_RUNTIME_TIMEOUTS, type RuntimeTimeouts } from '../constants.js'
import type {
  DesiredSessionConfig,
  ProcessExit,
  SessionRuntimeExit,
  SessionRuntimePhase,
  TerminationRequest,
  ThreadId,
} from '../lifecycle.js'
import type { ManagedSessionRuntime } from '../AcpSessionRuntimeImpl.js'
import type { SessionRuntimeSpec } from '../SessionRuntime.js'
import { RpcTimeoutError, withTimeout } from '../timeout.js'
import { errorMessage, object, PLAN_REVIEW_TIMEOUT_MS, routeEvent, string } from '../wire.js'
import { ClaudeMessageTranslator, type TranslatedMessage } from './ClaudeMessageTranslator.js'
import {
  claudeBackgroundTasks,
  isUnpromptedResult,
  sameBackgroundTasks,
  startsAssistantOutput,
} from './claude-background.js'
import {
  claudeQuestionAnswers,
  parseAskUserQuestion,
  planFromExitPlanMode,
  type PendingClaudeQuestions,
} from './claude-interactions.js'
import {
  CLAUDE_CONFIG,
  CLAUDE_CONTEXT_WINDOW,
  CLAUDE_DEFAULT_MODE,
  CLAUDE_DEFAULT_MODEL_ID,
  claudeConfigOptions,
  claudeContextWindow,
  claudeModeListing,
  claudeModelCatalog,
  claudeModeId,
  claudePermissionMode,
  claudeSupportsContextChoice,
  isClaudeContextWindow,
  type ClaudeContextWindow,
} from './claude-catalog.js'
import { claudePromptContent, CLAUDE_PROMPT_CAPABILITIES } from './claude-prompt.js'
import { CLAUDE_SUBAGENT_TOOLS, claudeToolKind } from './claude-tools.js'
import { resolveClaudeExecutable } from './executable.js'
import { findClaudeTranscript } from './transcript-path.js'
import {
  loadClaudeSdk,
  type ClaudeFlagSettings,
  type ClaudeQuerySession,
  type ClaudeSdk,
} from './sdk.js'

/** The callback's third argument, named once so the routing methods below can
 * take it without re-declaring the SDK's inline option bag. */
type CanUseToolOptions = Parameters<CanUseTool>[2]

/** What a `dontAsk` denial tells Claude Code.
 *
 * `dontAsk` is NOT a quieter `bypassPermissions`, which is how it was first
 * read here. The SDK defines it as "don't prompt for permissions, deny if not
 * pre-approved" — the most restrictive of the no-prompt modes, not the most
 * permissive. Anything the user's rules already allow is resolved by the CLI
 * and never reaches `canUseTool` at all (a refusal arrives as a
 * `permission_denied` system frame instead), so a call that DOES reach the
 * callback under this mode is by definition not pre-approved, and the mode's
 * answer is no. Grouping it with `bypassPermissions` in the auto-allow branch
 * inverted it completely: the user asked to be protected without being
 * interrupted and got allow-all instead. */
const NOT_PRE_APPROVED: PermissionResult = {
  behavior: 'deny',
  message: 'Not pre-approved, and this session is in "dontAsk" mode.',
}

/** What a cancelled, timed-out or rejected interaction tells Claude Code. The
 * SDK treats this as an ordinary tool denial and lets the model continue, which
 * is what should happen when a user dismisses a question. */
const USER_CANCELLED: PermissionResult = {
  behavior: 'deny',
  message: 'User cancelled tool execution.',
}

/** `PermissionBroker`'s reply shape, restated structurally because the broker
 * does not export it. Kept exact so a change there is a compile error here. */
type PermissionProtocolResponse = {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
}

export type ClaudeSessionRuntimeDeps = {
  config: ClaudeProviderConfig
  host: Pick<HostDeps, 'log' | 'onSessionTitle' | 'agentTools' | 'knownSubtask'>
  permissions: PermissionBroker
  interactions: InteractionBroker
  timeouts?: Partial<RuntimeTimeouts>
  /** The SDK module, injectable for the same reason `AcpConnectionFactory` is:
   * tests drive real startup, real turn binding and real exit rather than
   * overwriting private fields. Defaults to the published module, loaded on
   * first start. */
  sdk?: ClaudeSdk
  /** Environment the executable is resolved against. Injectable so a test can
   * exercise both branches of `CLAUDE_CODE_BIN` without mutating the real
   * process environment. */
  env?: NodeJS.ProcessEnv
  /** Find a session's transcript file in any project folder. Injectable so a
   * test controls where a moved session's transcript is. */
  findTranscript?: (sessionId: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>
}

/** Which SDK `system` subtypes carry a session id that is NOT the durable one.
 *
 * We pass `settingSources: ['user', 'project', 'local']` so the user's own
 * `~/.claude/settings.json` hooks run — that is the point of driving the real
 * CLI. Hook frames are emitted from the hook's own short-lived context and
 * carry its transient id. Adopting one as the session id persists it to Convex
 * as the thread's `externalId`, and the next launch resumes a transcript that
 * never existed. */
const TRANSIENT_SESSION_ID_SUBTYPES = new Set(['hook_started', 'hook_progress', 'hook_response'])

type ActiveTurn = {
  /** This turn's identity AND the `uuid` stamped on the `SDKUserMessage` that
   * opened it — deliberately the same value, because they name the same thing.
   * A `result` comes back carrying `user_message_uuid`, and comparing it to
   * this is the only way to know a result belongs to *this* dispatch rather
   * than to a turn that has already been settled or cancelled. */
  id: string
  /** Who began it. A `background` turn is one the CLI started by itself after
   * a background task settled: nobody awaits it, so it opens on the first
   * assistant frame that arrives with no turn in flight and closes on the
   * result that ends it. See `claude-background.ts`. A `steered` turn is one
   * the CLI began for a steered message that missed the turn it was sent
   * into: a user's message, but one nobody awaits. */
  kind: 'user' | 'background' | 'steered'
  sessionId: string
  state: 'dispatched' | 'completing'
  /** The user pressed Stop: calls that fail from here on were stopped too. */
  stopped?: boolean
  settle: (error?: unknown) => void
  /** Resolves when this turn leaves the state machine, however it leaves. */
  done: Promise<void>
}

/** A message sent into a running turn, until the CLI takes it or gives it back.
 * Keyed in `steers` by the `uuid` it was stamped with, which is how the CLI's
 * `command_lifecycle` frames name it. */
type PendingSteer = {
  /** The caller's id for it, which every steer event carries. */
  steerId: string
  /** The turn it was sent into. */
  turnId: string
}

/** The `command_lifecycle` frame (`msg_lifecycle_v1`): one async user message
 * moving through the CLI's command queue. Not in the SDK's message union. */
type CommandLifecycle = {
  type: 'command_lifecycle'
  command_uuid: string
  state: 'queued' | 'started' | 'completed' | 'cancelled' | (string & {})
}

function commandLifecycle(message: SDKMessage): CommandLifecycle | undefined {
  const frame = message as unknown as Partial<CommandLifecycle>
  return frame.type === 'command_lifecycle' && typeof frame.command_uuid === 'string'
    ? (frame as CommandLifecycle)
    : undefined
}

/** The CLI capability that makes a steer observable: without lifecycle frames
 * nothing says when, or whether, the CLI took the message. */
const MESSAGE_LIFECYCLE_CAPABILITY = 'msg_lifecycle_v1'

/** How long Stop waits for the CLI to give a steer back. The control request
 * answers in milliseconds; past this the CLI is wedged and gets replaced. */
const STEER_TAKE_BACK_MS = 5_000

/** How long a steer waits for the CLI to move foreground subagents to the
 * background. Past this the steer goes anyway: holding it longer is the very
 * delay steering exists to avoid. */
const BACKGROUND_MOVE_MS = 5_000

/** One Claude Code subprocess, one transcript, one thread.
 *
 * The shape mirrors `AcpSessionRuntimeImpl` because everything above this
 * interface — the registry, the reaper, `AgentRuntime.forward` — is written
 * against `SessionRuntime` and must not learn that a second transport exists.
 * What differs is entirely below the surface: there is no request/response
 * wire here. A single `query()` stays open for the runtime's whole life with a
 * never-ending input stream feeding it, every turn rides that one query, and
 * correlation is done by matching a terminal `result` against the dispatch
 * that is currently active rather than by an RPC id. */
export class ClaudeSessionRuntime implements ManagedSessionRuntime {
  readonly providerId: ProviderId
  readonly cwd: string
  readonly exited: Promise<SessionRuntimeExit>

  private threadIdValue: ThreadId
  private workspaceIdValue: string | undefined
  private phaseValue: SessionRuntimePhase = 'created'
  private sessionIdValue: string | undefined
  private exitValue: SessionRuntimeExit | undefined
  private resolveExited!: (exit: SessionRuntimeExit) => void

  private sdk: ClaudeSdk | undefined
  private query: ClaudeQuerySession | undefined
  private input: InputQueue | undefined
  private startPromise: Promise<SessionResult> | null = null
  private startResult: SessionResult | undefined
  private stopRequest: TerminationRequest | undefined
  private exitSettlement: Promise<SessionRuntimeExit> | undefined
  private spawned = false
  private turn: ActiveTurn | undefined
  /** Steered messages the CLI holds and has neither started nor dropped. */
  private readonly steers = new Map<string, PendingSteer>()
  /** The main agent's tool calls with no result yet, by `tool_use` id, and
   * whether each runs a subagent in the foreground. A steer reads it to choose
   * its priority (see `steer`), and moves those subagents to the background. */
  private readonly runningTools = new Map<string, { subagent: boolean }>()
  /** Steers accepted but not yet with the CLI (subagents are being moved),
   * by `steerId`. One taken back meanwhile is marked and never sent. */
  private readonly preparingSteers = new Map<string, PendingSteer & { withdrawn: boolean }>()
  /** What the CLI's last `system/init` advertised. */
  private cliCapabilities = new Set<string>()
  /** Every background task the CLI last reported as live. */
  private backgroundTasks: BackgroundTask[] = []
  /** The roster as this runtime last announced it, which lags the one above
   * only while an emptied roster is being held back. See `noteBackgroundTasks`. */
  private announcedBackgroundTasks: BackgroundTask[] = []
  private backgroundSettle: ReturnType<typeof setTimeout> | undefined
  /** Tasks this runtime asked the CLI to stop. One that ends because it was
   * stopped wakes nobody (live-verified on 2.1.285), so there is no turn to
   * hold its departure back for. */
  private readonly stoppedBackgroundTasks = new Set<string>()
  /** The model catalog this session's own CLI reported at `initialize`.
   *
   * Kept because every `ModelListing` this runtime emits has to carry the
   * whole catalog, not just the current id: both the chrome reducer and the
   * renderer *replace* their listing from the event rather than merging into
   * it, so a `current_model_update` carrying only `currentModelId` empties the
   * picker. Read off this session's process rather than the probe's, so a
   * catalog that differs between them (a different account, a CLI upgraded
   * mid-run) is the one the session will actually accept. */
  private modelCatalogValue: ModelOption[] = []
  /** Output styles this CLI has installed. Read from the handshake because the
   * set is user-extensible — `~/.claude/output-styles/` — so a hard-coded list
   * would miss the ones that matter most. Also the only defence available:
   * `applyFlagSettings` does NOT validate `outputStyle`, and a typo becomes
   * the session's current style. */
  private outputStylesValue: string[] = []
  private appliedEffort: string | undefined
  private appliedFastMode = false
  private appliedOutputStyle: string | undefined
  /** The window the user asked for, if they did. What decides whether a model
   * switch carries the `[1m]` suffix. */
  private requestedContextWindow: ClaudeContextWindow | undefined
  /** The size of the window the CLI says is in force, read back after every
   * change and every turn. With nothing asked, the CLI's default decides. */
  private observedContextTokens: number | undefined
  private appliedModelId: string | undefined
  private appliedModeId: string | undefined
  /** Set when an `ExitPlanMode` review is approved, until the CLI reports the
   * mode it left plan for (live-verified on 2.1.220: a `system/status` frame
   * with `permissionMode: 'default'`, then the same on the next `init`).
   *
   * Reports are adopted only while this is set. The stream can still hold a
   * frame from before a `setMode` the user just made, and adopting that frame
   * would undo the user's switch; after a plan approval the only stale value
   * a frame can carry is `plan`, which is never adopted.
   *
   * What is left is the gap between the approval and that frame: a process
   * that dies inside it is remembered, and restarted, in plan. The CLI sends
   * the frame as soon as the tool is allowed, so the gap is one frame long. */
  private leavingPlan = false
  private appliedAt: string | undefined

  private readonly config: ClaudeProviderConfig
  private readonly host: Pick<HostDeps, 'log' | 'onSessionTitle' | 'agentTools' | 'knownSubtask'>
  private readonly permissions: PermissionBroker
  private readonly interactions: InteractionBroker
  private readonly timeouts: RuntimeTimeouts
  private readonly env: NodeJS.ProcessEnv
  private readonly findTranscript: NonNullable<ClaudeSessionRuntimeDeps['findTranscript']>
  private readonly translator: ClaudeMessageTranslator
  private readonly listeners = new Set<BackendEventListener>()
  private readonly exitListeners = new Set<(exit: SessionRuntimeExit) => void>()
  /** Parked `AskUserQuestion` calls, by requestId. Holds the original question
   * texts and option labels, which is the only way the composer's answers —
   * keyed by a synthetic `${requestId}:${index}` — can be translated back into
   * the `{[questionText]: string}` map the SDK looks answers up in. */
  private readonly questionContexts = new Map<string, PendingClaudeQuestions>()
  /** Parked plan reviews, by requestId. A set rather than a map because the
   * review needs no context to answer — but `respondPlan` must still be able to
   * refuse a requestId that belongs to a question, and vice versa. */
  private readonly planRequestIds = new Set<string>()
  /** Decisions already made for an `ExitPlanMode` tool call, by `toolUseID`.
   *
   * The SDK may invoke `canUseTool` more than once for the same tool call (a
   * retry after an API error re-runs the turn's tail). Asking the user to
   * review the same plan twice is at best confusing and at worst re-runs an
   * approved plan, so the first answer is reused. */
  private readonly planDecisions = new Map<string, PermissionResult>()

  constructor(
    private readonly spec: SessionRuntimeSpec,
    deps: ClaudeSessionRuntimeDeps,
  ) {
    this.providerId = spec.providerId
    this.cwd = spec.cwd
    this.threadIdValue = spec.threadId
    this.workspaceIdValue = spec.workspaceId
    this.config = deps.config
    this.host = deps.host
    this.permissions = deps.permissions
    this.interactions = deps.interactions
    this.timeouts = { ...DEFAULT_RUNTIME_TIMEOUTS, ...deps.timeouts }
    this.sdk = deps.sdk
    this.env = deps.env ?? process.env
    this.findTranscript = deps.findTranscript ?? findClaudeTranscript
    this.translator = new ClaudeMessageTranslator({
      route: () => this.route(),
      log: this.host.log,
      turnOpen: () => this.turn !== undefined,
      turnStopped: () => this.turn?.stopped === true,
      knownSubtask: (providerTaskId) =>
        this.host.knownSubtask?.({ threadId: this.threadId, providerTaskId }),
      ...(this.config.subtasks ? { subtasks: this.config.subtasks } : {}),
    })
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
  /** Always false. `listSessions` is a deliberate v1 omission for this
   * provider (see `providers/claude.ts`), not something a handshake could
   * turn on, so there is nothing for a process to advertise. */
  get listSessionsAdvertised(): boolean {
    return false
  }
  /** What this runtime last successfully wrote, never a guess.
   *
   * Undefined until something has actually been applied — a fabricated
   * "current" model would either make `applyDesiredConfig` skip a write the
   * session never received, or make the composer show a selection that was
   * never in force. */
  get applied(): AppliedSessionState | undefined {
    if (!this.appliedAt) return undefined
    const options = new Map<string, SessionConfigOption>()
    if (this.appliedModelId !== undefined)
      options.set('model', {
        type: 'select',
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: this.appliedModelId,
        options: [],
      })
    if (this.appliedModeId !== undefined)
      options.set('mode', {
        type: 'select',
        id: 'mode',
        name: 'Access',
        category: 'mode',
        // In the host's terms, as every mode id leaving this runtime is.
        currentValue: claudeModeId(this.appliedModeId) ?? this.appliedModeId,
        options: [],
      })
    // Everything past model and mode. Gated on the selected model inside
    // `claudeConfigOptions`, so a model with no effort levels contributes no
    // effort row rather than an empty one.
    for (const option of this.settingConfigOptions()) options.set(option.id, option)
    return {
      ...(this.appliedModelId !== undefined ? { modelConfigId: 'model' } : {}),
      ...(this.appliedModeId !== undefined ? { modeConfigId: 'mode' } : {}),
      options,
      refreshedAt: this.appliedAt,
      source: 'write_through',
    }
  }
  /** Claude Code resumes by session id alone; there is no per-notification
   * cursor to carry, so advertising one would invite a caller to persist a
   * value that means nothing. */
  get resumeCursor(): string | undefined {
    return undefined
  }
  get exit(): SessionRuntimeExit | undefined {
    return this.exitValue
  }
  /** Work is under way that no caller is awaiting: background tasks, the turn
   * the CLI runs when one settles, or the pause between the two. All of it
   * lives in this process and dies with it, so nothing may stop the process
   * for being idle while this holds. */
  get busy(): boolean {
    return (
      this.turn?.kind === 'background' ||
      this.turn?.kind === 'steered' ||
      this.steers.size > 0 ||
      this.backgroundTasks.length > 0 ||
      this.announcedBackgroundTasks.length > 0
    )
  }

  rebindThread(threadId: ThreadId, workspaceId: string | undefined): void {
    const previous = this.threadIdValue
    this.threadIdValue = threadId
    if (workspaceId !== undefined) this.workspaceIdValue = workspaceId
    if (previous === threadId) return
    // Identical reasoning to the ACP runtime: requests parked on the app-wide
    // brokers carry the old thread id, and the `settleThread` this runtime
    // issues on exit would match none of them.
    this.permissions.rekeyThread(this.providerId, previous, threadId, this.workspaceIdValue)
    this.interactions.rekeyThread(this.providerId, previous, threadId, this.workspaceIdValue)
    // The runtime's own interaction stores — `questionContexts`,
    // `planRequestIds`, `planDecisions` — deliberately need no rekey: they are
    // keyed by requestId and toolUseID, both globally unique and both
    // thread-independent. Keying any of them by thread would have made a
    // rebind lose a parked question's option labels, which is the one thing
    // that cannot be reconstructed after the fact.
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
      throw new Error(`Claude runtime for ${this.providerId} has stopped`)
    if (this.startPromise) return this.startPromise
    if (this.startResult) return { ...this.startResult, state: 'reused' }
    this.phaseValue = 'starting'
    const run = this.bootstrap().then(
      (result) => {
        this.startPromise = null
        // A `stop()`, a crash or a `worker_shutting_down` can settle while
        // `bootstrap()` is still awaiting `initializationResult()`. Flipping to
        // 'ready' here would resurrect a runtime whose input queue is already
        // closed and whose query is already gone: the registry dropped its
        // entry on `onExit` and will never reap it again, and the next prompt
        // would park on a turn nothing can settle. A start that lost the race
        // against its own exit failed, however well the handshake went.
        if (this.exitSettlement) {
          this.abandonQuery()
          throw new Error(`${this.providerId} exited during startup`)
        }
        this.startResult = result
        this.phaseValue = 'ready'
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

  /** Start the process, prove it initialized, and only then say so.
   *
   * The ordering here is the whole point of this method. Everything that
   * announces the session — `process_spawned`, `initialized`, and the
   * `session_created` / `session_loaded` that carries the id — is emitted
   * *after* `initializationResult()` has resolved. Emitting on spawn instead
   * would be the natural translation of the ACP path, and it is wrong: the
   * desktop persists the id from `session_created` as the thread's durable
   * `externalId`, so a launch that fails at authentication or at a bad
   * `--model` flag would leave behind a resumable pointer to a transcript
   * Claude never wrote, and every later start would try to resume it. A
   * session that never existed must leave no trace. */
  private async bootstrap(): Promise<SessionResult> {
    const executable = resolveClaudeExecutable(this.config, this.env)
    this.sdk ??= await loadClaudeSdk()
    const resumable = await this.resolvableSessionId()
    const resumeId = resumable?.sessionId
    // A fresh transcript gets its id from us rather than from the CLI, so the
    // id is known before the process exists and is the same one the caller
    // will persist. `sessionId` and `resume` are mutually exclusive in the SDK
    // — passing both throws at option intake — which is why this is a branch
    // and not two spreads.
    const sessionId = resumeId ?? crypto.randomUUID()
    const desiredModel = this.spec.desiredConfig?.modelId
    // Always a mode, and always sent: left out, the CLI starts in its own
    // `default`, which asks before every tool and stalls an agent nobody is
    // watching. Ask first is only ever a pick the user made.
    const desiredMode = claudePermissionMode(this.spec.desiredConfig?.modeId) ?? CLAUDE_DEFAULT_MODE
    const desiredValues = this.spec.desiredConfig?.values ?? {}
    const rawEffort = desiredValues[CLAUDE_CONFIG.effort]
    const desiredEffort = typeof rawEffort === 'string' ? (rawEffort as EffortLevel) : undefined
    const hostTools = this.hostMcpServer()
    const options: Options = {
      cwd: this.cwd,
      pathToClaudeCodeExecutable: executable,
      ...(resumable ? { resume: resumable.resume } : { sessionId }),
      // The user's real settings, hooks and CLAUDE.md files. This is what
      // makes driving the CLI worth doing at all instead of calling the API,
      // and it is why hook frames have to be filtered out of session-id
      // capture below.
      settingSources: ['user', 'project', 'local'],
      // The host's instructions, as the system prompt. Not the `claude_code`
      // preset with `append`: with no `systemPrompt` at all the SDK sends an
      // empty custom one (the CLI then adds only its short base, ~140 tokens,
      // measured on 0.3.220), and that is what every session here runs on.
      // The preset is ~2,450 tokens of Claude Code's own prompt; switching
      // to it only while the host has something to say would change the
      // whole prompt on a setting that means to add one paragraph. A string
      // stands in for the empty one and keeps the base, so it adds exactly
      // the instructions.
      ...(this.spec.instructions ? { systemPrompt: this.spec.instructions } : {}),
      // Token-level assistant text. Without it the first thing the UI sees is
      // a whole finished message.
      includePartialMessages: true,
      // A subagent's text and thinking, beside its tool calls, so its own
      // session shows what it said and not only what it ran.
      forwardSubagentText: true,
      // A one-line "what it is doing now" on `task_progress` about every 30s,
      // for the subagent's card. Runs on the subagent's model and cache.
      agentProgressSummaries: true,
      persistSession: true,
      // The initial selection travels as launch options rather than as two
      // control requests after the fact: the first turn can start before a
      // post-hoc `setModel` would have landed, and it would run on the wrong
      // model.
      ...(desiredModel ? { model: desiredModel } : {}),
      permissionMode: desiredMode,
      // Effort is the one setting with a launch option, so it travels with the
      // rest of the selection instead of as a write after `initialize` — the
      // first turn would otherwise run at the CLI's default depth. It is not
      // validated against the model here because the catalog is not known
      // until the handshake answers; an effort the model ignores is harmless,
      // an unvalidated *mode* is not.
      ...(desiredEffort ? { effort: desiredEffort } : {}),
      // The SDK requires this alongside `permissionMode: 'bypassPermissions'`
      // — its own words: "a safety measure to ensure intentional bypassing of
      // permissions" — and rejects the mode without it. It is set here rather
      // than only when the launch mode happens to be bypass, because
      // `setPermissionMode('bypassPermissions')` mid-session has to work too
      // and there is no second chance to pass a launch option; a session that
      // accepted the mode only when it started in it would fail a switch the
      // composer openly offers. What this flag grants is narrow: it does not
      // change any other mode's behaviour and it never bypasses anything on
      // its own. It says only that if the user selects bypass — which is an
      // explicit, deliberate choice in our UI, exactly the intent the flag
      // exists to confirm — the CLI should honour it rather than refuse.
      // Removing `bypassPermissions` from `PERMISSION_MODES` is the
      // alternative, and it would mean advertising one fewer mode than the CLI
      // actually has.
      allowDangerouslySkipPermissions: true,
      // Every tool the CLI wants to run comes back through here — permission
      // prompts, but also the two tools that are really user interactions.
      canUseTool: (toolName, input, callbackOptions) =>
        this.canUseTool(toolName, input, callbackOptions),
      // Plan mode is not offered, so the model may not put itself in it.
      disallowedTools: ['EnterPlanMode'],
      // The host's own tools, beside the user's MCP servers from their
      // settings (merged, not replaced). Pre-approved: they act only on
      // OpenManager's own records, so no mode should stop to ask.
      ...(hostTools
        ? { mcpServers: { [hostTools.name]: hostTools.server }, allowedTools: hostTools.toolNames }
        : {}),
      stderr: (data: string) =>
        this.host.log({ scope: 'claude', level: 'warn', message: '[stderr]', data }),
    }

    const input = new InputQueue()
    this.input = input
    const query = this.sdk.query({ prompt: input.stream(), options })
    this.query = query
    this.spawned = true
    // The pump starts before initialization is awaited: the SDK's message
    // stream is the only place a `worker_shutting_down` or an early crash
    // shows up, and a start that hangs waiting for `initializationResult()`
    // while the child is already dying is the failure mode the ACP runtime
    // races the child's exit to avoid.
    const pump = this.consume(query)

    const init = await withTimeout(
      Promise.race([
        query.initializationResult(),
        // A pump that ends before initialization means the process is gone.
        pump.then(() => {
          throw new Error(`${this.providerId} exited during startup`)
        }),
      ]),
      this.timeouts.initializeMs,
      () => new RpcTimeoutError(this.providerId, 'initialize', this.timeouts.initializeMs),
    )

    this.sessionIdValue = sessionId
    this.modelCatalogValue = claudeModelCatalog(init.models)
    this.outputStylesValue = [...(init.available_output_styles ?? [])]
    this.appliedOutputStyle = init.output_style
    // Applied by the launch itself, so the memo starts warm and
    // `applyDesiredConfig` does not immediately re-send what is already set.
    this.noteApplied({
      ...(desiredModel ? { modelId: desiredModel } : {}),
      modeId: desiredMode,
    })
    // After `noteApplied`, so the model is known and can gate what applies.
    await this.applyLaunchSettings(desiredValues)

    this.emit(
      routeEvent(this.route(), undefined, 'lifecycle', 'process_spawned', {
        cwd: this.cwd,
        command: executable,
        args: [],
      }),
    )
    this.emit(
      routeEvent(this.route(), undefined, 'lifecycle', 'initialized', {
        agentInfo: { name: 'Claude Code' },
        capabilities: this.config.capabilities,
        promptCapabilities: CLAUDE_PROMPT_CAPABILITIES,
        // No auth step exists — the CLI owns the credentials and a successful
        // initialize *is* the proof. Reporting an empty list is the honest
        // answer, not a missing one.
        authMethods: [],
      }),
    )
    this.emit(
      routeEvent(
        this.route(),
        sessionId,
        'lifecycle',
        resumeId ? 'session_loaded' : 'session_created',
        {
          configOptions: [
            ...(this.applied ? [...this.applied.options.values()] : this.settingConfigOptions()),
          ],
          // Both catalogs, with whatever the launch actually applied as the
          // current selection. Without this the composer has no anchor for a
          // live Claude session: it falls back to the first row of whatever
          // list it can find, which is the CLI's own "Default (recommended)" —
          // so a session launched on Opus reads as Default, and the next
          // prompt is sent with that mislabelled selection.
          models: this.modelListing(),
          modes: claudeModeListing(this.appliedModeId ?? CLAUDE_DEFAULT_MODE, this.currentModel()),
        },
      ),
    )
    this.host.log({
      scope: 'claude',
      level: 'info',
      message: resumeId ? 'Resumed Claude Code session' : 'Created Claude Code session',
      data: { sessionId, commands: init.commands.length, models: init.models.length },
    })
    return { sessionId, state: resumeId ? 'loaded' : 'created' }
  }

  /** Tear down a process the exit path could not have seen.
   *
   * `settleExit` is memoised, so an exit that settled while `bootstrap` was in
   * flight ran its cleanup against a runtime that had no query yet — and
   * `bootstrap` then went on to spawn one. Nothing will ever come back to it:
   * the registry dropped its entry on `onExit` and the reaper only sweeps
   * registered runtimes. This is the one chance to close it. */
  private abandonQuery(): void {
    const query = this.query
    this.query = undefined
    this.input?.close()
    this.input = undefined
    if (!query) return
    this.host.log({
      scope: 'claude',
      level: 'warn',
      message: 'Closing a Claude Code process that finished starting after its runtime exited',
      data: { sessionId: this.sessionIdValue },
    })
    try {
      query.close()
    } catch {
      // Best effort by definition — there is nobody left to report this to.
    }
    void query.return(undefined).catch(() => undefined)
  }

  /** Classify a requested resume before committing to it.
   *
   * `getSessionInfo` reads the one transcript file rather than the whole
   * project, and returns undefined when it is not there. Distinguishing that
   * case matters: a genuinely-unknown session is safe to replace with a fresh
   * one (there was nothing to lose), while a resume that failed for any other
   * reason must not silently become a blank transcript wearing the old id —
   * that is how a conversation gets thrown away. */
  private async resolvableSessionId(): Promise<{ sessionId: string; resume: string } | undefined> {
    const requested = this.spec.sessionId
    // A session that must be loaded is never replaced by a fresh one.
    const required = () => {
      if (this.spec.load === 'require') throw new SessionUnknownError(this.providerId, requested)
      return undefined
    }
    if (!requested || !this.config.capabilities.canLoadSession) return required()
    const sdk = this.sdk
    if (!sdk) return undefined
    const lookup = (options?: { dir: string }) =>
      withTimeout(
        sdk.getSessionInfo(requested, options),
        this.timeouts.controlRequestMs,
        () =>
          new RpcTimeoutError(this.providerId, 'getSessionInfo', this.timeouts.controlRequestMs),
      )
    // The folder the session runs in first, which reads one file.
    if (await lookup({ dir: this.cwd })) return { sessionId: requested, resume: requested }
    // A session moved to another folder (`move_session`) left its transcript
    // under the folder it started in. Not every CLI finds it there by id, but
    // every one resumes from the file's path, under the same id.
    if (await lookup()) {
      const path = await this.findTranscript(requested, this.env).catch(() => undefined)
      return { sessionId: requested, resume: path ?? requested }
    }
    this.host.log({
      scope: 'claude',
      level: 'warn',
      message: 'Stored Claude Code session is unknown to the CLI; creating a new session',
      data: { sessionId: requested, cwd: this.cwd },
    })
    return required()
  }

  /** Drain the query for the runtime's whole life.
   *
   * Both outcomes are terminal and both funnel into `settleExit`: the stream
   * ending means the CLI closed its side, and the stream throwing means it
   * died. Neither is recoverable — there is no reconnect — so the runtime is
   * replaced rather than repaired. */
  private async consume(query: ClaudeQuerySession): Promise<void> {
    try {
      for await (const message of query) this.handle(message)
    } catch (error) {
      await this.settleExit(unobservedExit(), error)
      return
    }
    await this.settleExit(unobservedExit())
  }

  private handle(message: SDKMessage): void {
    this.noteSessionId(message)
    if (message.type === 'system' && message.subtype === 'worker_shutting_down') {
      // The CLI announcing its own shutdown. Acting on it here rather than
      // waiting for the stream to end means pending interactions are settled
      // while there is still somebody to tell.
      this.host.log({
        scope: 'claude',
        level: 'warn',
        message: 'Claude Code worker is shutting down',
        data: { reason: message.reason },
      })
      void this.settleExit(unobservedExit())
      return
    }
    const lifecycle = commandLifecycle(message)
    if (lifecycle) {
      this.noteCommandLifecycle(lifecycle)
      return
    }
    this.noteToolCalls(message)
    if (message.type === 'system' && message.subtype === 'init') {
      const advertised = (message as { capabilities?: unknown }).capabilities
      this.cliCapabilities = new Set(
        Array.isArray(advertised) ? advertised.filter((item) => typeof item === 'string') : [],
      )
    }
    const backgroundTasks = claudeBackgroundTasks(message)
    if (backgroundTasks) {
      this.noteBackgroundTasks(message.session_id, backgroundTasks)
      return
    }
    // Ownership is decided BEFORE the translator sees the frame, not after.
    // `result` is the one message type with turn-scoped side effects —
    // `settleTurnUsage` zeroes the accumulated token counters and the
    // dropped-subagent tally on its way past — so a result we are going to
    // discard must not take the next turn's books with it. Translating first
    // and deciding second meant a stray result corrupted a turn it had no
    // business touching even when it was correctly refused.
    if (message.type === 'result' && !this.ownsResult(message)) {
      // The one discarded result that does close books: an unprompted turn
      // whose output was folded into a turn the user sent meanwhile. The CLI
      // runs turns one at a time, so the counters hold only that unprompted
      // turn's tokens and none of the turn still waiting behind it.
      if (this.turn && isUnpromptedResult(message)) this.translator.translate(message)
      return
    }
    if (!this.turn && this.phaseValue === 'ready' && startsAssistantOutput(message))
      this.openBackgroundTurn(message.session_id)
    this.noteReportedMode(message)
    const translated = this.translator.translate(message)
    for (const event of translated.events) this.emit(event)
    if (translated.completed) this.completeTurn(translated.completed)
  }

  /** Follow the CLI out of plan mode after an approved plan.
   *
   * The CLI switches mode on its own when `ExitPlanMode` is allowed, and says
   * so only on `system` frames. Without this the runtime keeps believing it is
   * in `plan`: the composer shows the wrong mode, and a restarted process,
   * which launches in the session's remembered mode, goes back into plan. */
  private noteReportedMode(message: SDKMessage): void {
    if (!this.leavingPlan || message.type !== 'system') return
    if (message.subtype !== 'status' && message.subtype !== 'init') return
    const raw = (message as { permissionMode?: string }).permissionMode
    if (!raw || raw === 'plan') return
    this.leavingPlan = false
    // The CLI leaves plan for its own `default` whatever the session ran in
    // before, which is not a pick anyone made.
    const reported = raw === 'default' ? undefined : claudePermissionMode(raw)
    if (!reported) {
      // The approved plan is built in `CLAUDE_DEFAULT_MODE` instead.
      // Noted before the switch lands, so a tool the CLI asks about in the
      // meantime is already answered from the new mode, not prompted for.
      this.noteApplied({ modeId: CLAUDE_DEFAULT_MODE })
      this.setMode(CLAUDE_DEFAULT_MODE).catch((error: unknown) => {
        this.host.log({
          scope: 'claude',
          level: 'warn',
          message: 'Claude Code did not take the mode after a plan',
          data: { mode: CLAUDE_DEFAULT_MODE, error: errorMessage(error) },
        })
        // Still announced: `canUseTool` answers from the noted mode, so the
        // session already behaves as bypass, and the composer and a restart
        // must not keep believing it is in plan.
        if (this.appliedModeId !== CLAUDE_DEFAULT_MODE) return
        this.emit(
          routeEvent(
            this.route(),
            message.session_id,
            'session',
            'current_mode_update',
            claudeModeListing(CLAUDE_DEFAULT_MODE, this.currentModel()),
          ),
        )
      })
      return
    }
    if (reported === this.appliedModeId) return
    this.noteApplied({ modeId: reported })
    this.emit(
      routeEvent(
        this.route(),
        message.session_id,
        'session',
        'current_mode_update',
        claudeModeListing(reported, this.currentModel()),
      ),
    )
  }

  /** Is this terminal result the one the active dispatch is waiting for?
   *
   * Three things disqualify it.
   *
   * A `parent_tool_use_id` means it terminated a subagent's inner loop rather
   * than the user's turn; settling on one would end `prompt()` while the main
   * turn is still streaming. (Live-verified on claude 2.1.220 that a top-level
   * result carries no such key, so this is defensive — but a subagent result
   * that ever grows one must not end the user's turn.)
   *
   * No active dispatch at all means a late frame from a turn that was
   * cancelled or already settled. Guessing which turn it belonged to resolves
   * somebody else's prompt, so it is logged and dropped.
   *
   * And a `user_message_uuid` that names a different dispatch is a late or
   * duplicated result for a turn that is gone. Note the asymmetry in the SDK:
   * `user_message_uuid` is declared only on `SDKResultSuccess`, NOT on
   * `SDKResultError`, and it is optional even there. So this is a one-way
   * check — a mismatch is proof the result is not ours, but its absence proves
   * nothing and falls back to the active-dispatch test above, which is the
   * strongest guard available for a failed turn. */
  private ownsResult(message: Extract<SDKMessage, { type: 'result' }>): boolean {
    const parent = (message as { parent_tool_use_id?: unknown }).parent_tool_use_id
    if (typeof parent === 'string' && parent) return false
    const turn = this.turn
    if (!turn || turn.state !== 'dispatched') {
      this.host.log({
        scope: 'claude',
        level: 'warn',
        message: 'Claude Code result arrived with no turn awaiting it',
        data: { sessionId: message.session_id, turnId: turn?.id, turnState: turn?.state },
      })
      return false
    }
    // A turn the CLI ran by itself never ends the user's. Its result carries
    // no `user_message_uuid` to mismatch, so without this it settled whichever
    // turn the user had sent in the meantime, before that turn had even begun.
    if (isUnpromptedResult(message)) return turn.kind === 'background'
    // The only result a background turn can be waiting for is its own: a
    // prompt closes it before opening the user's turn.
    if (turn.kind === 'background') return true
    const correlation = (message as { user_message_uuid?: unknown }).user_message_uuid
    if (typeof correlation === 'string' && correlation && correlation !== turn.id) {
      this.host.log({
        scope: 'claude',
        level: 'warn',
        message: 'Claude Code result named a different user message; ignoring it',
        data: { sessionId: message.session_id, turnId: turn.id, resultFor: correlation },
      })
      return false
    }
    return true
  }

  /** Adopt the durable session id, ignoring the transient ones.
   *
   * Every frame carries a `session_id`, but hook frames carry the hook's own.
   * See `TRANSIENT_SESSION_ID_SUBTYPES`. A change on any other frame is
   * adopted and logged — the CLI reassigning an id (a forked resume, a
   * compaction boundary) is rare enough to be worth a line in the log and
   * dangerous enough that silently keeping the stale one would break resume. */
  private noteSessionId(message: SDKMessage): void {
    if (message.type === 'system' && TRANSIENT_SESSION_ID_SUBTYPES.has(message.subtype)) return
    const observed = (message as { session_id?: unknown }).session_id
    if (typeof observed !== 'string' || !observed) return
    if (this.sessionIdValue === observed) return
    if (this.sessionIdValue)
      this.host.log({
        scope: 'claude',
        level: 'warn',
        message: 'Claude Code reported a different session id',
        data: { from: this.sessionIdValue, to: observed, messageType: message.type },
      })
    this.sessionIdValue = observed
  }

  // ------------------------------------------------------------------- prompt

  async prompt(args: {
    prompt: PromptInput
    userMessageId?: string
    desiredConfig?: DesiredSessionConfig
  }): Promise<void> {
    const sessionId = await this.ready()
    if (this.turn?.kind === 'user' || this.turn?.kind === 'steered')
      throw new Error(
        `${this.providerId} already has a turn in flight on thread ${this.threadIdValue}`,
      )
    // A steer the CLI still holds may start next; a prompt now could be
    // credited with it. The host waits for its fate before prompting.
    if (this.steers.size > 0)
      throw new Error(
        `${this.providerId} still holds a steered message on thread ${this.threadIdValue}`,
      )
    if (args.desiredConfig) await this.applyDesiredConfig(args.desiredConfig)
    // Converted BEFORE `prompt_started` is emitted and before a turn is opened.
    // An unsupported block throws here, which fails `prompt()` visibly; doing it
    // after would leave the UI showing a started turn that never runs.
    const content = claudePromptContent(args.prompt)
    const userMessageId = args.userMessageId ?? `agent_usr_${crypto.randomUUID()}`
    // Re-checked HERE, after the last await and immediately before a turn
    // exists. `ready()` proved the runtime was alive when it answered, but
    // every await since — `applyDesiredConfig`'s two control requests above,
    // and `ready()`'s own — is a window in which the process can die. What
    // makes the window lethal rather than merely unlucky is the order inside
    // `performExit`: it closes the input queue and then fails the active turn,
    // so an exit that lands while there is no turn yet leaves nothing behind to
    // fail. A turn opened afterwards would push into a closed queue, be
    // dropped, and never settle — wedging this thread's entry in
    // `AgentRuntime.promptQueues` for the life of the app, with `SessionReaper`
    // declining to rescue it because a thread with an active turn looks busy.
    const input = this.usableInput()
    // After the last await, for the same reason: a background turn can open
    // during any of them.
    this.supersedeBackgroundTurn()
    this.emit(
      routeEvent(this.route(), sessionId, 'lifecycle', 'prompt_started', {
        prompt: args.prompt.text,
        userMessageId,
        ...(args.prompt.attachments ? { attachments: args.prompt.attachments } : {}),
      }),
    )
    const turn = this.openTurn(sessionId, 'user')
    try {
      input.push({
        type: 'user',
        // The correlation token. The SDK sends it back on the turn's terminal
        // result as `user_message_uuid`, which is what lets `ownsResult` tell
        // "this result is mine" from "this result belongs to a turn that was
        // already settled". Without it the only available check is "some turn
        // is active", and a late or duplicated result settles whichever turn
        // happens to be in flight.
        uuid: turn.id as SDKUserMessage['uuid'],
        message: { role: 'user', content },
        // Null, always: this is the user talking to the top-level agent. A
        // non-null parent would make the CLI attribute the message to a subagent
        // loop, and every frame it produced would then be dropped as subagent
        // traffic by the translator.
        parent_tool_use_id: null,
        session_id: sessionId,
      } as SDKUserMessage)
    } catch (error) {
      // The queue closed between the check above and this line — a window of a
      // few synchronous statements, but the failure it produces is permanent,
      // so it is unwound rather than hoped away. The turn is torn back down so
      // the thread is not left holding a dispatch nothing can settle, and the
      // error propagates so the job fails instead of hanging.
      this.failActiveTurn(error)
      throw error instanceof Error ? error : new Error(errorMessage(error))
    }
    return turn.done.then(() => undefined)
  }

  /** Add a message to the turn in flight.
   *
   * Sent as an async user message whose priority depends on what the agent is
   * doing. Probed on Agent SDK 0.3.220 and 0.3.323:
   *
   * - While it writes, `'now'`: the reply stops within ~30 ms
   *   (`terminal_reason: aborted_streaming`) and the CLI starts a turn of its
   *   own for the message. `'next'` would wait for the reply to end.
   * - While a tool runs, `'next'`: neither priority cuts a command short, and
   *   `'next'` folds the message into the turn once the tool returns. A held
   *   `'now'` would also make the CLI ignore every interrupt until the tool
   *   ends, even after it is taken back, which breaks Stop and send-now.
   * - A foreground subagent is a running tool that would hold the message
   *   until it finishes. It is moved to the background first (it reports
   *   back later as a background task), and then nothing holds the message.
   *
   * Resolves once the message is with the CLI. What happens next is reported
   * as events naming `steerId`: `steer_turn_started` when the CLI begins a
   * turn for it, `steer_delivered` when it folds it into the turn in flight,
   * `steer_withdrawn` when it was given back unread. Exactly one of them
   * follows. Refused, and nothing sent, when no user's turn is in flight or
   * the CLI cannot report what becomes of it. */
  async steer(args: { prompt: PromptInput; steerId: string }): Promise<void> {
    const turn = this.turn
    if (!turn || turn.kind === 'background' || turn.state !== 'dispatched')
      throw new Error(`${this.providerId} has no turn to steer on thread ${this.threadIdValue}`)
    if (!this.cliCapabilities.has(MESSAGE_LIFECYCLE_CAPABILITY))
      throw new Error(`${this.providerId} cannot report what becomes of a steered message`)
    // Without a way to take a steer back, Stop could not keep its promise
    // that nothing runs later by surprise.
    if (!this.query?.cancelAsyncMessage)
      throw new Error(`${this.providerId} cannot take back a steered message`)
    // Converted before anything is recorded, as a prompt is: an unsupported
    // block refuses the steer instead of leaving it pending forever.
    const content = claudePromptContent(args.prompt)
    // The host shows the message as waiting from here on, so it may be taken
    // back (send now) before it reaches the CLI.
    const preparing = { steerId: args.steerId, turnId: turn.id, withdrawn: false }
    this.preparingSteers.set(args.steerId, preparing)
    try {
      await this.backgroundForegroundSubagents()
    } finally {
      this.preparingSteers.delete(args.steerId)
    }
    // Taken back meanwhile: `withdrawSteer` has already said so.
    if (preparing.withdrawn) return
    // The turn can end while the CLI answers. A steer pushed then would start
    // a turn nobody tracks as this message's; refused, the host runs it as
    // the next turn instead.
    if (this.turn !== turn || turn.state !== 'dispatched')
      throw new Error(`${this.providerId} turn ended before the steer was sent`)
    const input = this.usableInput()
    const uuid = crypto.randomUUID()
    const priority = this.runningTools.size > 0 ? 'next' : 'now'
    this.steers.set(uuid, { steerId: args.steerId, turnId: turn.id })
    try {
      input.push({
        type: 'user',
        uuid: uuid as SDKUserMessage['uuid'],
        priority,
        message: { role: 'user', content },
        parent_tool_use_id: null,
        session_id: turn.sessionId,
      } as SDKUserMessage)
    } catch (error) {
      this.steers.delete(uuid)
      throw error instanceof Error ? error : new Error(errorMessage(error))
    }
  }

  /** Follow a steered message through the CLI's command queue.
   *
   * `started` is the moment the CLI took it. Inside the turn it was sent into,
   * that is the fold: the message now sits at this point of the turn. With
   * that turn over, the CLI is starting a turn of its own for it, which is
   * opened here with the message's uuid as its id, so the result that ends it
   * (`user_message_uuid`) is recognised as that turn's. `cancelled` is the CLI
   * dropping it. Frames for messages that are not steers (our prompts, the
   * CLI's own) are of no interest. */
  private noteCommandLifecycle(frame: CommandLifecycle): void {
    const steer = this.steers.get(frame.command_uuid)
    if (!steer) return
    if (frame.state === 'cancelled') {
      this.steers.delete(frame.command_uuid)
      this.emitSteer('steer_withdrawn', steer)
      return
    }
    if (frame.state !== 'started') return
    this.steers.delete(frame.command_uuid)
    const turn = this.turn
    if (turn && turn.kind !== 'background' && turn.state === 'dispatched') {
      // Folded into the user's turn in flight. Only ever the one it was sent
      // into: the host never starts a prompt while a steer is pending.
      this.emitSteer('steer_delivered', steer)
      return
    }
    // A background turn is no longer the CLI's business once a user's message
    // runs, exactly as when a prompt supersedes it.
    this.supersedeBackgroundTurn()
    const sessionId = this.sessionIdValue ?? turn?.sessionId ?? ''
    this.openTurn(sessionId, 'steered', frame.command_uuid)
    this.emitSteer('steer_turn_started', steer)
  }

  private emitSteer(
    event: 'steer_delivered' | 'steer_turn_started' | 'steer_withdrawn',
    steer: PendingSteer,
  ): void {
    this.emit(
      routeEvent(this.route(), this.sessionIdValue, 'lifecycle', event, {
        steerId: steer.steerId,
      }),
    )
  }

  /** Take one steered message back from the CLI, if it still holds it.
   *
   * True when the CLI dropped it unread: `steer_withdrawn` has been emitted,
   * and nothing of it will ever run here. False when the CLI had already
   * started it (its `started` frame says where it went), or holds no such
   * message. This is the first half of "send now": the host takes the steer
   * back, interrupts the turn, and runs the message as the next one. */
  async withdrawSteer(steerId: string): Promise<boolean> {
    const preparing = this.preparingSteers.get(steerId)
    if (preparing && !preparing.withdrawn) {
      // Not with the CLI yet: it never will be.
      preparing.withdrawn = true
      this.emitSteer('steer_withdrawn', preparing)
      return true
    }
    let withdrawn = false
    await this.withdrawSteers({
      steerId,
      onWithdrawn: () => {
        withdrawn = true
      },
    })
    return withdrawn
  }

  /** Move every foreground subagent of the main agent to the background,
   * waiting at most `BACKGROUND_MOVE_MS`. A moved call has returned, though
   * its result may not have arrived yet, so it stops counting as running. A
   * move that fails is logged; the call keeps running and the steer waits
   * for it. */
  private async backgroundForegroundSubagents(): Promise<void> {
    const query = this.query
    const move = query?.backgroundTasks?.bind(query)
    const subagents = [...this.runningTools].filter(([, tool]) => tool.subagent)
    if (!move || subagents.length === 0) return
    await Promise.all(
      subagents.map(async ([toolUseId]) => {
        try {
          const moved = await withTimeout(
            move(toolUseId),
            BACKGROUND_MOVE_MS,
            () => new RpcTimeoutError(this.providerId, 'backgroundTasks', BACKGROUND_MOVE_MS),
          )
          if (moved) this.runningTools.delete(toolUseId)
        } catch (error) {
          this.host.log({
            scope: 'claude',
            level: 'warn',
            message: 'Could not move a subagent to the background before a steer',
            data: { toolUseId, error: errorMessage(error) },
          })
        }
      }),
    )
  }

  /** Keep `runningTools` in step with the main agent's own frames: a
   * `tool_use` opens a call and its `tool_result` closes it. The turn's own
   * end clears them all (`completeTurn`, `failActiveTurn`); a result this
   * runtime refuses as another turn's ends nothing. Frames from inside a
   * subagent (`parent_tool_use_id`) are its own business: what holds a steer
   * back is the main agent's calls. */
  private noteToolCalls(message: SDKMessage): void {
    if ((message as { parent_tool_use_id?: unknown }).parent_tool_use_id) return
    if (message.type !== 'assistant' && message.type !== 'user') return
    const content = (message.message as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) return
    for (const value of content) {
      const block = object(value)
      if (message.type === 'assistant' && block.type === 'tool_use') {
        const id = string(block.id)
        const name = string(block.name) ?? ''
        if (!id) continue
        const subagent =
          CLAUDE_SUBAGENT_TOOLS.has(name) && object(block.input).run_in_background !== true
        this.runningTools.set(id, { subagent })
      } else if (message.type === 'user' && block.type === 'tool_result') {
        const id = string(block.tool_use_id)
        if (id) this.runningTools.delete(id)
      }
    }
  }

  /** Take back every steer the CLI still holds for `turnId` (or for any turn),
   * or just the one named `steerId`.
   *
   * One the CLI drops is reported withdrawn here, or by its `cancelled` frame
   * if that comes first; the event is emitted once either way. One it had
   * already dequeued is left alone: its `started` frame says where it went.
   *
   * A take-back that fails leaves the CLI holding a message nobody can see
   * the fate of, which would freeze the chat's queue behind it. A CLI that
   * cannot answer a control request is wedged anyway, so the runtime is
   * replaced, and its exit gives every held steer back (`dropSteers`). The
   * bound is short because Stop waits on it: the CLI answers in milliseconds. */
  private async withdrawSteers(
    only: { turnId?: string; steerId?: string; onWithdrawn?: () => void } = {},
  ): Promise<void> {
    const query = this.query
    const cancel = query?.cancelAsyncMessage?.bind(query)
    if (!cancel) return
    const pending = [...this.steers].filter(
      ([, steer]) =>
        (!only.turnId || steer.turnId === only.turnId) &&
        (!only.steerId || steer.steerId === only.steerId),
    )
    const boundMs = Math.min(this.timeouts.controlRequestMs, STEER_TAKE_BACK_MS)
    let failed = false
    await Promise.all(
      pending.map(async ([uuid, steer]) => {
        let cancelled = false
        try {
          cancelled = await withTimeout(
            cancel(uuid),
            boundMs,
            () => new RpcTimeoutError(this.providerId, 'cancelAsyncMessage', boundMs),
          )
        } catch (error) {
          failed = true
          this.host.log({
            scope: 'claude',
            level: 'warn',
            message: 'Could not take back a steered message; replacing the runtime',
            data: { steerId: steer.steerId, error: errorMessage(error) },
          })
          return
        }
        if (!cancelled) return
        // Dropped either way; its `cancelled` frame may have said so first.
        only.onWithdrawn?.()
        if (!this.steers.has(uuid)) return
        this.steers.delete(uuid)
        this.emitSteer('steer_withdrawn', steer)
      }),
    )
    if (failed && !this.exitSettlement) await this.stop({ reason: 'restart' })
  }

  /** Report every steer still held as given back: the process that held them is gone. */
  private dropSteers(): void {
    const pending = [...this.steers.values()]
    this.steers.clear()
    for (const steer of pending) this.emitSteer('steer_withdrawn', steer)
  }

  /** The input stream, proving it can still be written to.
   *
   * Separate from `assertUsable` because the queue closing and the phase
   * flipping are not the same instant: `performExit` closes the queue on its
   * way through, and `input` itself is undefined until `bootstrap` builds it. */
  private usableInput(): InputQueue {
    this.assertUsable()
    const input = this.input
    if (!input || input.isClosed)
      throw new Error(`Claude runtime unavailable for ${this.providerId}`)
    return input
  }

  /** Move `idle -> dispatched`. The returned promise is what `prompt()` hands
   * its caller, and only `completeTurn` (with a matching terminal result) or
   * an exit may settle it. */
  private openTurn(
    sessionId: string,
    kind: ActiveTurn['kind'],
    id: string = crypto.randomUUID(),
  ): ActiveTurn {
    let settle!: (error?: unknown) => void
    const done = new Promise<void>((resolve, reject) => {
      settle = (error?: unknown) => (error === undefined ? resolve() : reject(error))
    })
    // Nothing else awaits this promise until `prompt()` returns it, and an
    // exit can reject it first; without this the rejection is unhandled.
    done.catch(() => undefined)
    const turn: ActiveTurn = {
      id,
      kind,
      sessionId,
      state: 'dispatched',
      settle,
      done,
    }
    this.turn = turn
    this.translator.beginTurn()
    return turn
  }

  /** Open the turn the CLI began by itself.
   *
   * Announced so everything downstream has a turn to file the output under;
   * without one, each frame arrives with no message id and is dropped, which
   * is how a finished background task used to produce nothing at all. */
  private openBackgroundTurn(reported: string | undefined): void {
    const sessionId = reported ?? this.sessionIdValue ?? ''
    this.openTurn(sessionId, 'background')
    this.emit(routeEvent(this.route(), sessionId, 'lifecycle', 'background_turn_started', {}))
    // The turn now says the session is working, so an emptied roster that was
    // being held back for it can go out.
    this.announceBackgroundTasks(sessionId)
  }

  /** End a background turn because the user has sent a prompt.
   *
   * The CLI queues that prompt behind whatever it is doing, so the rest of the
   * background turn's output still arrives — and is filed under the user's
   * turn, which is the only one open by then. Its result is recognised by
   * `ownsResult` and ends nothing. */
  private supersedeBackgroundTurn(): void {
    const turn = this.turn
    if (!turn || turn.kind !== 'background') return
    this.turn = undefined
    this.emit(routeEvent(this.route(), turn.sessionId, 'lifecycle', 'prompt_completed', {}))
    turn.settle()
  }

  /** Take the CLI's roster, and decide when to say so.
   *
   * A roster with tasks in it is announced at once. An emptied one is held
   * back for a moment when no turn is in flight: the CLI is about to wake the
   * model with the result, and saying "nothing is running" for the second or
   * two before that turn's first frame makes the session read as finished and
   * then working again. Whichever comes first releases it — the turn opening,
   * or the grace running out because no turn is coming. A roster emptied only
   * by tasks the user stopped is not held at all: nothing follows a stop. */
  private noteBackgroundTasks(sessionId: string | undefined, tasks: BackgroundTask[]): void {
    const ended = this.backgroundTasks.filter(
      (task) => !tasks.some((live) => live.taskId === task.taskId),
    )
    const settled = ended.some((task) => !this.stoppedBackgroundTasks.has(task.taskId))
    for (const task of ended) this.stoppedBackgroundTasks.delete(task.taskId)
    this.backgroundTasks = tasks
    // A task that settled by itself earlier may still be holding the roster.
    const turnExpected = settled || this.backgroundSettle !== undefined
    if (
      tasks.length > 0 ||
      this.turn ||
      !turnExpected ||
      this.announcedBackgroundTasks.length === 0
    ) {
      this.announceBackgroundTasks(sessionId)
      return
    }
    if (this.backgroundSettle) return
    this.backgroundSettle = setTimeout(() => {
      this.backgroundSettle = undefined
      this.announceBackgroundTasks(sessionId)
    }, this.timeouts.backgroundSettleMs)
    this.backgroundSettle.unref?.()
  }

  private announceBackgroundTasks(sessionId: string | undefined): void {
    if (this.backgroundSettle) clearTimeout(this.backgroundSettle)
    this.backgroundSettle = undefined
    if (sameBackgroundTasks(this.announcedBackgroundTasks, this.backgroundTasks)) return
    this.announcedBackgroundTasks = this.backgroundTasks
    this.emit(
      routeEvent(this.route(), sessionId, 'session', 'background_tasks_update', {
        tasks: this.backgroundTasks,
      }),
    )
  }

  /** Stop background tasks: the ones named, or every live one.
   *
   * Ids the CLI no longer lists are skipped rather than sent, because a task
   * that settled between the click and the request is already stopped. The
   * roster is not touched here — the CLI reports the change itself. */
  async stopBackgroundTasks(taskIds?: readonly string[]): Promise<void> {
    if (this.exitSettlement) return
    await this.ready()
    const query = this.query
    if (!query) return
    const live = this.backgroundTasks.map((task) => task.taskId)
    const targets = taskIds ? live.filter((taskId) => taskIds.includes(taskId)) : live
    for (const taskId of targets) this.stoppedBackgroundTasks.add(taskId)
    try {
      await Promise.all(
        targets.map((taskId) =>
          withTimeout(
            query.stopTask(taskId),
            this.timeouts.controlRequestMs,
            () => new RpcTimeoutError(this.providerId, 'stopTask', this.timeouts.controlRequestMs),
          ),
        ),
      )
    } catch (error) {
      // Not stopped as far as anyone knows: if one of these ends later, it
      // ended by itself and the model will be woken for it.
      for (const taskId of targets) this.stoppedBackgroundTasks.delete(taskId)
      throw error
    }
  }

  /** Stop one subagent, by the `taskId` its `subtask_update` named.
   *
   * The CLI stops it by `agentId`, known once its `task_started` arrived; an
   * unknown or not-yet-started one is refused rather than guessed at. A
   * background subagent stopped here is marked like one `stopBackgroundTasks`
   * stopped, so its end does not count as work that wakes the model. */
  async stopSubtask(taskId: string): Promise<void> {
    if (this.exitSettlement) return
    await this.ready()
    const query = this.query
    if (!query) return
    const agentId = this.translator.agentIdForSubtask(taskId)
    if (!agentId) throw new Error(`No running subagent ${taskId} to stop`)
    const background = this.backgroundTasks.some((task) => task.taskId === agentId)
    if (background) this.stoppedBackgroundTasks.add(agentId)
    try {
      await withTimeout(
        query.stopTask(agentId),
        this.timeouts.controlRequestMs,
        () => new RpcTimeoutError(this.providerId, 'stopTask', this.timeouts.controlRequestMs),
      )
    } catch (error) {
      if (background) this.stoppedBackgroundTasks.delete(agentId)
      throw error
    }
  }

  /** `dispatched -> completing -> idle`, for a result `ownsResult` has already
   * proved is ours. That proof lives there rather than here because it has to
   * run before the translator does — see `handle`. */
  private completeTurn(completed: NonNullable<TranslatedMessage['completed']>): void {
    // Ownership was settled by `ownsResult` before the translator ran and
    // nothing awaits in between, so the turn is still the one that was checked.
    // Re-read rather than passed so this cannot be called out of that context
    // and silently settle whatever it finds.
    const turn = this.turn
    if (!turn || turn.state !== 'dispatched') return
    turn.state = 'completing'
    this.turn = undefined
    this.runningTools.clear()
    // A failed result is a failure, not a quiet completion.
    //
    // This used to emit `prompt_completed` and settle cleanly for every result
    // the state machine accepted, `error_during_execution`, max-turns, budget
    // and structured-output exhaustion included. The job worker recorded those
    // jobs as completed and the user saw a turn that simply stopped mid-answer,
    // with the failure reported precisely nowhere.
    //
    // `runtime_error` rather than `rpc_error`: `rpc_error` describes a request
    // on a wire failing and requires a `source` naming that request. There is
    // no wire here — the SDK is an in-process API — and this frame is Claude
    // Code itself declaring the turn over, which is what `kind: 'provider'`
    // means. Deliberately NOT accompanied by a `prompt_completed`: both are
    // terminal downstream, and emitting both would finalize the turn twice,
    // the second time against a turn that no longer exists.
    if (completed.isError && !completed.interrupted) {
      const message = completed.errorText ?? 'Claude Code ended the turn with an error'
      // The typed reason is the headline a client shows. The host keeps Claude
      // Code's own words in its log as well.
      this.host.log({
        scope: 'claude',
        level: 'warn',
        message: 'Claude Code ended the turn with an error',
        data: { error: message, ...(completed.problem ? { code: completed.problem.code } : {}) },
      })
      this.emit(
        routeEvent(this.route(), completed.sessionId, 'error', 'runtime_error', {
          kind: 'provider',
          message,
          ...(completed.problem ? { problem: completed.problem } : {}),
          // The counts still happened, and this is the only frame left to carry
          // them; `prompt_completed`'s `usage` field has no failure counterpart.
          details: {
            ...(completed.stopReason ? { stopReason: completed.stopReason } : {}),
            ...(completed.usage ? { usage: completed.usage } : {}),
          },
        }),
      )
      turn.settle(new Error(message))
      void this.publishContextUsage(completed.sessionId)
      void this.withdrawSteers({ turnId: turn.id })
      return
    }
    // Emitted here rather than by the translator: only a result the state
    // machine accepted means the *user's* turn is over. An interrupted turn
    // reaches this branch on purpose — the user stopping their own turn is not
    // a failure, and reporting it as one would fail every cancelled job.
    this.emit(
      routeEvent(this.route(), completed.sessionId, 'lifecycle', 'prompt_completed', {
        ...(completed.stopReason ? { stopReason: completed.stopReason } : {}),
        // `TokenUsage` — what this turn cost. NOT `usage_update`, which is
        // `SessionUsage` and answers a different question entirely.
        ...(completed.usage ? { usage: completed.usage } : {}),
      }),
    )
    turn.settle()
    // Deliberately not awaited. A control request that hangs or is not
    // implemented by an older CLI must not delay the turn's settlement, and a
    // missing context meter is a cosmetic loss next to a wedged prompt queue.
    void this.publishContextUsage(completed.sessionId)
    // A steer the turn ended without taking would otherwise sit in the CLI's
    // queue until something else woke it (a stopped turn's sat for 15 s and
    // more in the probe). One already dequeued is starting a turn of its own,
    // and its `started` frame opens it.
    void this.withdrawSteers({ turnId: turn.id })
  }

  /** `usage_update` — how full the context window is, straight from the only
   * thing that knows.
   *
   * `getContextUsage()` is the ONLY correct source for this event. The stream's
   * token counts (`message_delta.usage`, `result.usage`) are per-turn totals
   * with no window size attached, so deriving occupancy from them means
   * inventing the denominator. Polled once per completed turn rather than
   * streamed, because the number only meaningfully changes when a turn ends. */
  private async publishContextUsage(sessionId: string): Promise<void> {
    const before = this.observedContextTokens
    await this.readContextUsage(sessionId)
    // The CLI settles on its default window in the first turn, not at launch.
    if (this.observedContextTokens !== before && this.currentContextChoice())
      this.publishConfigOptions(sessionId)
  }

  /** Ask the CLI for its context usage, noting the window in force; with a
   * session to publish it on, the meter follows. Best-effort: a CLI that
   * cannot say leaves the composer showing what was asked. */
  private async readContextUsage(sessionId?: string): Promise<void> {
    const query = this.query
    if (!query) return
    try {
      const usage = await withTimeout(
        query.getContextUsage(),
        this.timeouts.controlRequestMs,
        () =>
          new RpcTimeoutError(this.providerId, 'getContextUsage', this.timeouts.controlRequestMs),
      )
      // Both halves or nothing: a meter with a zero denominator renders as
      // either 0% or NaN%, and both are worse than no meter.
      if (!usage || !usage.maxTokens) return
      this.observedContextTokens = usage.rawMaxTokens || usage.maxTokens
      if (sessionId === undefined) return
      this.emit(
        routeEvent(this.route(), sessionId, 'session', 'usage_update', {
          used: usage.totalTokens,
          size: usage.maxTokens,
        }),
      )
    } catch (error) {
      this.host.log({
        scope: 'claude',
        level: 'warn',
        message: 'Could not read Claude Code context usage',
        data: { error: errorMessage(error) },
      })
    }
  }

  /** Reject whatever turn is in flight. Used by every terminal path; a turn
   * left pending outlives its process and wedges `AgentRuntime.promptQueues`,
   * which is the failure this runtime exists to make impossible. */
  private failActiveTurn(error: unknown): void {
    const turn = this.turn
    if (!turn) return
    this.turn = undefined
    this.runningTools.clear()
    this.host.log({
      scope: 'claude',
      level: 'warn',
      message: 'Failing a Claude Code turn that will never complete',
      data: { turnId: turn.id, sessionId: turn.sessionId, error: errorMessage(error) },
    })
    turn.settle(error instanceof Error ? error : new Error(errorMessage(error)))
  }

  /** Interrupt, then verify.
   *
   * `interrupt()` resolving only means the CLI received the request; the turn
   * ends with its own `result` message, separately and possibly never. The
   * watchdog is what turns "possibly never" into a bounded failure: if
   * neither a terminal result nor an exit lands inside the grace, the process
   * is no longer trustworthy and is replaced. */
  async cancel(): Promise<void> {
    // Cancelling something already dead is a no-op, not an error: the exit path
    // has already cancelled this thread's interactions and failed its turn, and
    // a Stop button that throws because the process beat it there would surface
    // a failure the user cannot act on. Every other entry point goes through
    // `ready()`, which refuses.
    if (this.exitSettlement) return
    const sessionId = await this.ready()
    this.permissions.cancelThread(this.providerId, this.threadIdValue)
    this.interactions.cancelThread(this.providerId, this.threadIdValue)
    const query = this.query
    const turn = this.turn
    if (!query) return
    // Steers first. Stop must not leave a message in the CLI's queue to run
    // later by surprise, and once the interrupt lands the CLI's drain loop
    // starts whatever it still holds at once: taking them back afterwards
    // loses that race (the SDK's own note on the interrupt receipt).
    await this.withdrawSteers()
    let receipt: unknown
    if (turn) turn.stopped = true
    try {
      receipt = await withTimeout(
        query.interrupt(),
        this.timeouts.controlRequestMs,
        () => new RpcTimeoutError(this.providerId, 'interrupt', this.timeouts.controlRequestMs),
      )
    } catch (error) {
      if (turn) turn.stopped = false
      this.emit(
        routeEvent(this.route(), sessionId, 'error', 'rpc_error', {
          source: 'interrupt',
          message: errorMessage(error),
        }),
      )
      throw error instanceof Error ? error : new Error(errorMessage(error))
    }
    // A steer that was mid-fold when the first pass ran survives the
    // interrupt and is listed here; one more pass takes back what it can.
    const survivors = (receipt as { still_queued?: unknown } | undefined)?.still_queued
    if (Array.isArray(survivors) && survivors.some((uuid) => this.steers.has(String(uuid))))
      await this.withdrawSteers()
    if (!turn) return
    const outcome = await Promise.race([
      turn.done.then(
        () => 'settled' as const,
        () => 'settled' as const,
      ),
      this.exited.then(() => 'exited' as const),
      sleep(this.timeouts.interruptGraceMs).then(() => 'wedged' as const),
    ])
    if (outcome !== 'wedged') return
    this.host.log({
      scope: 'claude',
      level: 'error',
      message: 'Claude Code did not end the interrupted turn; replacing the runtime',
      data: { sessionId, graceMs: this.timeouts.interruptGraceMs },
    })
    await this.stop({ reason: 'restart' })
  }

  // ------------------------------------------------------------------- config

  /** This session's catalog, plus the model actually in force.
   *
   * When nothing has been applied the answer is the CLI's own `default` row —
   * and that is not a placeholder, it is the truth: launching without
   * `options.model` means the CLI chooses, which is exactly what that row
   * means (`{value: 'default', resolvedModel: 'claude-sonnet-5'}`). Falling
   * back to the catalog's head covers a CLI too old to offer the row, whose
   * list is ordered default-first anyway. */
  private modelListing(): ModelListing {
    const fallback =
      this.modelCatalogValue.find((model) => model.id === CLAUDE_DEFAULT_MODEL_ID)?.id ??
      this.modelCatalogValue[0]?.id
    const currentModelId = this.appliedModelId ?? fallback
    return {
      availableModels: [...this.modelCatalogValue],
      ...(currentModelId ? { currentModelId } : {}),
    }
  }

  /** The catalog row the session is actually on, which is what gates effort,
   * fast mode and the `auto` permission mode. */
  private currentModel(): ModelOption | undefined {
    const id = this.appliedModelId ?? CLAUDE_DEFAULT_MODEL_ID
    return this.modelCatalogValue.find((model) => model.id === id) ?? this.modelCatalogValue[0]
  }

  /** Whether a model has both context windows. One the CLI did not list, as a
   * typed id can be, goes by its own name: a 200K model given the 1M window
   * would never compact in time. */
  private hasContextChoice(modelId: string): boolean | undefined {
    const row = this.modelCatalogValue.find((model) => model.id === modelId)
    if (row) return claudeSupportsContextChoice(row)
    return claudeContextWindow({ id: modelId, displayName: modelId })?.choice
  }

  private currentContextChoice(): boolean {
    return (
      this.hasContextChoice(this.appliedModelId ?? CLAUDE_DEFAULT_MODEL_ID) ??
      claudeSupportsContextChoice(this.currentModel())
    )
  }

  private settingConfigOptions(): SessionConfigOption[] {
    return claudeConfigOptions({
      model: this.currentModel(),
      effort: this.appliedEffort,
      fastMode: this.appliedFastMode,
      contextChoice: this.currentContextChoice(),
      contextWindow: this.requestedContextWindow,
      contextTokens: this.observedContextTokens,
      outputStyle: this.appliedOutputStyle,
      outputStyles: this.outputStylesValue,
    })
  }

  /** The id the CLI is sent for a catalog row: `[1m]` appended when the user
   * asked for the 1M window on a model that has one. Without the suffix the
   * account's default decides, which is 1M on some plans and 200K on others. */
  private cliModelId(modelId: string): string {
    return this.requestedContextWindow === CLAUDE_CONTEXT_WINDOW.extended &&
      this.hasContextChoice(modelId)
      ? `${modelId}[1m]`
      : modelId
  }

  /** Put the session on a 200K or 1M window, live.
   *
   * 200K has no model id: only `CLAUDE_CODE_DISABLE_1M_CONTEXT` holds a model
   * to it, and while that is set the CLI refuses a `[1m]` id outright, so the
   * suffix comes off first. 1M clears the switch, then asks by suffix, which
   * is what gets 1M on an account whose default is 200K. The CLI compacts a 1M
   * model at 400K unless told the window too; blank takes that back. */
  private async applyContextWindow(window: ClaudeContextWindow, sessionId?: string): Promise<void> {
    const query = this.queryOrThrow()
    const modelId = this.appliedModelId ?? CLAUDE_DEFAULT_MODEL_ID
    if (!this.currentContextChoice())
      throw new Error(`${this.providerId} has no context window choice on this model`)
    const wasExtended = this.requestedContextWindow === CLAUDE_CONTEXT_WINDOW.extended
    try {
      if (window === CLAUDE_CONTEXT_WINDOW.standard) {
        if (wasExtended) {
          await query.setModel(modelId)
          // The suffix is gone even if the switch below fails: later model
          // writes must not put it back on a request nobody holds any more.
          this.requestedContextWindow = undefined
        }
        await query.applyFlagSettings({
          env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '' },
        })
      } else {
        await query.applyFlagSettings({
          env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: '0', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' },
        })
        await query.setModel(`${modelId}[1m]`)
      }
      this.requestedContextWindow = window
    } finally {
      // Whatever landed, the option reports the window the CLI is on now, not
      // the one asked for, so a half-done change never shows as done.
      this.observedContextTokens = undefined
      await this.readContextUsage(sessionId)
    }
  }

  /** Republish the settings block.
   *
   * Emitted on model changes as well as on its own writes, because the *shape*
   * depends on the model: switching to Haiku has to remove the effort row and
   * the fast-mode switch, not leave stale ones behind pointing at settings
   * that model ignores. */
  private publishConfigOptions(sessionId: string): void {
    this.emit(
      routeEvent(this.route(), sessionId, 'session', 'config_option_update', {
        configOptions: this.settingConfigOptions(),
      }),
    )
  }

  async setModel(modelId: string): Promise<void> {
    const sessionId = await this.ready()
    await this.queryOrThrow().setModel(this.cliModelId(modelId))
    // Only after the control request resolves: emitting first would show the
    // composer a selection the session may have refused.
    this.noteApplied({ modelId })
    // Each model has its own default window, and the new one may have none to
    // choose. Read back only where one was asked for: until a turn has run the
    // CLI names 1M whatever its default turns out to be.
    this.observedContextTokens = undefined
    if (this.requestedContextWindow) await this.readContextUsage()
    // Catalog included for the same reason as `current_mode_update`: consumers
    // replace their listing wholesale, so a bare id blanks the picker.
    this.emit(
      routeEvent(this.route(), sessionId, 'session', 'current_model_update', this.modelListing()),
    )
    // The new model may support a different set of effort levels — or none —
    // and may or may not take fast mode.
    this.publishConfigOptions(sessionId)
    // A mode that the old model allowed and this one does not cannot be left
    // in force: the CLI rejects `auto` outright on a model without classifier
    // support, so the session would fail its next mode write instead of ours.
    if (this.appliedModeId === 'auto' && !this.currentModel()?.supportsAutoMode) {
      await this.setMode(CLAUDE_DEFAULT_MODE)
    } else {
      this.emit(
        routeEvent(
          this.route(),
          sessionId,
          'session',
          'current_mode_update',
          claudeModeListing(this.appliedModeId ?? CLAUDE_DEFAULT_MODE, this.currentModel()),
        ),
      )
    }
  }

  async setMode(modeId: string): Promise<void> {
    // The user's own switch settles where the session is; a plan exit the CLI
    // has not reported yet must not override it when it does. Cleared before
    // the write rather than after: a report landing while the write is in
    // flight would otherwise switch the session again, over the user's pick.
    this.leavingPlan = false
    const sessionId = await this.ready()
    const mode = claudePermissionMode(modeId)
    if (!mode) throw new Error(`${this.providerId} has no access mode "${modeId}"`)
    await this.queryOrThrow().setPermissionMode(mode)
    this.noteApplied({ modeId: mode })
    this.emit(
      // The catalog rides along with every update. Consumers replace their
      // whole `ModeListing` from this payload rather than merging into it, so
      // sending only `currentModeId` would blank the picker's options the
      // first time the user switched mode.
      routeEvent(
        this.route(),
        sessionId,
        'session',
        'current_mode_update',
        claudeModeListing(mode, this.currentModel()),
      ),
    )
  }

  /** Effort, fast mode and output style — the three settings that have no
   * dedicated control request and go through the flag-settings layer instead.
   *
   * Validated here rather than at the CLI, because the CLI does not validate
   * either: `applyFlagSettings({outputStyle: 'NotAStyle'})` is accepted and
   * becomes the session's current style. Effort is checked against the
   * *selected model's* levels for the same reason — the write succeeds on a
   * model with no effort support and simply does nothing. */
  async setConfigOption(configId: string, value: string | boolean): Promise<void> {
    const sessionId = await this.ready()
    switch (configId) {
      case CLAUDE_CONFIG.effort: {
        const levels = this.currentModel()?.effortLevels ?? []
        if (typeof value !== 'string' || !levels.includes(value))
          throw new Error(
            `${this.providerId} does not accept effort "${String(value)}" on this model`,
          )
        await this.queryOrThrow().applyFlagSettings({ effortLevel: value as EffortLevel })
        this.appliedEffort = value
        break
      }
      case CLAUDE_CONFIG.fastMode: {
        const enabled = value === true || value === 'true'
        if (enabled && !this.currentModel()?.supportsFastMode)
          throw new Error(`${this.providerId} has no fast mode on this model`)
        await this.queryOrThrow().applyFlagSettings({ fastMode: enabled })
        this.appliedFastMode = enabled
        break
      }
      case CLAUDE_CONFIG.outputStyle: {
        if (typeof value !== 'string' || !this.outputStylesValue.includes(value))
          throw new Error(`${this.providerId} has no output style "${String(value)}"`)
        await this.queryOrThrow().applyFlagSettings({ outputStyle: value })
        this.appliedOutputStyle = value
        break
      }
      case CLAUDE_CONFIG.contextWindow: {
        if (!isClaudeContextWindow(value))
          throw new Error(`${this.providerId} has no "${String(value)}" context window`)
        // Re-applied before every prompt, so one already asked for costs
        // nothing, whatever window the CLI made of it: a model switch per
        // prompt would be the price otherwise.
        if (value === this.requestedContextWindow) break
        await this.applyContextWindow(value, sessionId)
        break
      }
      default:
        throw new Error(`${this.providerId} has no "${configId}" config option`)
    }
    this.appliedAt = new Date().toISOString()
    this.publishConfigOptions(sessionId)
  }

  /** Push the launch's remembered settings onto a freshly started process.
   *
   * Only `effort` can ride `Options` at launch; fast mode and output style are
   * `Settings` keys with no launch equivalent, so they go out as one
   * flag-settings write immediately after `initialize`. Best-effort by design
   * — a rejected *setting* must not fail a session that is otherwise ready,
   * and the composer re-publishes what actually landed either way. */
  private async applyLaunchSettings(
    values: Readonly<Record<string, string | boolean>>,
  ): Promise<void> {
    const model = this.currentModel()
    const effort = values[CLAUDE_CONFIG.effort]
    if (typeof effort === 'string' && (model?.effortLevels ?? []).includes(effort))
      this.appliedEffort = effort
    const fastMode = values[CLAUDE_CONFIG.fastMode] === true
    const outputStyle = values[CLAUDE_CONFIG.outputStyle]
    const settings: ClaudeFlagSettings = {
      // Fast mode is off unless asked for, and asking is what clears the
      // CLI's `sdk_opt_in_required` block — an SDK consumer never inherits the
      // user's interactive preference, so silence here means off.
      ...(fastMode && model?.supportsFastMode ? { fastMode: true } : {}),
      ...(typeof outputStyle === 'string' && this.outputStylesValue.includes(outputStyle)
        ? { outputStyle }
        : {}),
    }
    if (fastMode && model?.supportsFastMode) this.appliedFastMode = true
    if (typeof outputStyle === 'string' && this.outputStylesValue.includes(outputStyle))
      this.appliedOutputStyle = outputStyle
    if (Object.keys(settings).length > 0) {
      try {
        await this.queryOrThrow().applyFlagSettings(settings)
      } catch (error) {
        this.host.log({
          scope: 'claude',
          level: 'warn',
          message: 'Claude Code refused a remembered session setting',
          data: { settings, error: String(error) },
        })
      }
    }
    // The window goes through a model switch rather than a launch option: the
    // catalog that says whether this model has a choice only arrives with
    // `initialize`, and no turn has run yet, so switching now is free.
    const window = values[CLAUDE_CONFIG.contextWindow]
    if (isClaudeContextWindow(window) && this.currentContextChoice()) {
      try {
        await this.applyContextWindow(window)
      } catch (error) {
        this.host.log({
          scope: 'claude',
          level: 'warn',
          message: 'Claude Code refused a remembered context window',
          data: { window, error: String(error) },
        })
      }
    }
  }

  /** Model then mode, skipping what is already applied.
   *
   * There is deliberately no `AppliedConfigCache` here. That cache exists to
   * reconcile against state an agent *reported*, and Claude Code reports none:
   * `setModel`/`setPermissionMode` resolve with nothing. Memoising our own
   * writes is the strongest claim available, so that is exactly what this
   * makes — and why `applied.source` says `write_through` rather than
   * borrowing one of the wire-confirmed sources. */
  async applyDesiredConfig(desired: DesiredSessionConfig): Promise<void> {
    await this.ready()
    if (desired.modelId !== undefined && desired.modelId !== this.appliedModelId)
      await this.setModel(desired.modelId)
    const mode = claudePermissionMode(desired.modeId)
    if (mode !== undefined && mode !== this.appliedModeId) await this.setMode(mode)
    // Settings last, so they land against the model and mode that will
    // actually run. Each is best-effort: a remembered effort level that this
    // model dropped must not fail the prompt it was attached to.
    for (const [configId, value] of Object.entries(desired.values ?? {})) {
      try {
        await this.setConfigOption(configId, value)
      } catch (error) {
        this.host.log({
          scope: 'claude',
          level: 'warn',
          message: 'Claude Code refused a remembered session setting',
          data: { configId, value, error: String(error) },
        })
      }
    }
  }

  private noteApplied(applied: { modelId?: string; modeId?: string }): void {
    if (applied.modelId !== undefined) this.appliedModelId = applied.modelId
    if (applied.modeId !== undefined) this.appliedModeId = applied.modeId
    this.appliedAt = new Date().toISOString()
  }

  listSessions(): Promise<ProviderSessionInfo[]> {
    return Promise.reject(
      new CapabilityMissingError(this.providerId, 'canListSessions', 'listing sessions'),
    )
  }

  // ------------------------------------------------------------------ replies

  respondPermission(requestId: string, outcome: PermissionOutcome): boolean {
    return this.permissions.respond(requestId, outcome)
  }
  /** There is no extension channel to respond on — the SDK is an in-process
   * API with no provider-specific method surface. Returning false is the
   * contract's "nobody was waiting for this". */
  respondExtension(_requestId: string, _response: unknown): boolean {
    return false
  }
  /** The wire response handed to the broker is the `QuestionOutcome` itself:
   * unlike ACP, there is no provider-native payload to build here, because the
   * answer is turned into Claude's `{questions, answers}` shape by the parked
   * `canUseTool` callback — which is the only place the original question texts
   * and option labels are still available. The guard matters: request ids are
   * globally unique across kinds, and answering a plan review as if it were a
   * question would settle it with a payload the plan branch cannot read. */
  respondQuestion(requestId: string, outcome: QuestionOutcome): boolean {
    if (!this.questionContexts.has(requestId)) return false
    return this.interactions.respond(requestId, outcome, { kind: 'question', outcome })
  }
  respondPlan(requestId: string, outcome: PlanReviewOutcome): boolean {
    if (!this.planRequestIds.has(requestId)) return false
    return this.interactions.respond(requestId, outcome, { kind: 'plan_review', outcome })
  }

  /** Names Claude Code gives the host's tools; `canUseTool` allows them. */
  private hostToolNames = new Set<string>()

  /** The host's tools as an in-process SDK server, bound to this runtime. */
  private hostMcpServer():
    | { name: string; server: NonNullable<Options['mcpServers']>[string]; toolNames: string[] }
    | undefined {
    const host = this.host.agentTools
    if (!host || host.tools.length === 0 || !this.sdk?.createMcpServer) return undefined
    // Read at call time, so a rebind's new thread is who calls.
    const runtime = this
    const context = {
      get threadId() {
        return runtime.threadIdValue
      },
      providerId: this.providerId,
    }
    const toolNames = host.tools.map((tool) => claudeToolName(host.serverName, tool.name))
    this.hostToolNames = new Set(toolNames)
    return {
      name: host.serverName,
      server: this.sdk.createMcpServer(host.serverName, claudeMcpTools(host, context)),
      toolNames,
    }
  }

  // -------------------------------------------------------------- canUseTool

  /** Everything the CLI wants to run, in a precedence that is load-bearing.
   *
   * The order is the whole design. `AskUserQuestion` and `ExitPlanMode` are not
   * permission prompts — they are the model asking the user something and the
   * model proposing a plan — and they arrive through the same callback only
   * because that is the SDK's one hook for "before this tool runs". Putting the
   * full-access short circuit ahead of them would silently answer every
   * question and approve every plan the moment a user picks `bypassPermissions`
   * or `dontAsk`, which are statements about *permission*, not about whether
   * the user wants to be talked to.
   *
   * Returning `null` is never correct here: the SDK reads it as "the host
   * already answered out of band" and, if we have not, the tool stays blocked
   * with no deadline. Every path below returns an explicit allow or deny. */
  private async canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    options: CanUseToolOptions,
  ): Promise<PermissionResult> {
    const sessionId = this.sessionIdValue
    if (!sessionId)
      return { behavior: 'deny', message: `${this.providerId} has no session for this tool call` }
    try {
      // `allowedTools` already pre-approves them; this holds in every mode
      // even if a CLI routes them here anyway.
      if (this.hostToolNames.has(toolName)) return { behavior: 'allow' }
      if (toolName === 'AskUserQuestion') {
        const answered = await this.askUserQuestion(sessionId, input, options)
        // Undefined only when the input was not a recognisable question set, in
        // which case it falls through and is treated as an ordinary tool.
        if (answered) return answered
      }
      if (toolName === 'ExitPlanMode') return await this.reviewPlan(sessionId, input, options)
      // Both mode short circuits sit AFTER the two interactive tools above:
      // `AskUserQuestion` and `ExitPlanMode` are not permission prompts, they
      // are the model asking the user something and proposing a plan, and
      // answering them from a permission mode would speak for the user.
      const mode = this.appliedModeId as PermissionMode | undefined
      // The only mode that means "allow everything", and the only one the SDK
      // makes us opt into with `allowDangerouslySkipPermissions` — see
      // `bootstrap`.
      if (mode === 'bypassPermissions') return { behavior: 'allow' }
      if (mode === 'dontAsk') return NOT_PRE_APPROVED
      return await this.requestPermission(sessionId, toolName, input, options)
    } catch (error) {
      // A throw out of this callback is swallowed by the SDK and leaves the
      // tool parked forever. Denying is the only safe failure.
      this.host.log({
        scope: 'claude',
        level: 'error',
        message: 'Claude Code permission routing failed',
        data: { toolName, error: errorMessage(error) },
      })
      return { behavior: 'deny', message: `Permission routing failed: ${errorMessage(error)}` }
    }
  }

  /** The model asking the user a multiple-choice question.
   *
   * The response REPLACES the tool input rather than extending it — `{questions,
   * answers}`, not a spread — because that is the shape `AskUserQuestionOutput`
   * describes, and `answers` is keyed by the FULL ORIGINAL QUESTION TEXT: the
   * SDK looks each answer up by the question string it sent. */
  private async askUserQuestion(
    sessionId: string,
    input: Record<string, unknown>,
    options: CanUseToolOptions,
  ): Promise<PermissionResult | undefined> {
    const requestId = crypto.randomUUID()
    const parsed = parseAskUserQuestion(requestId, input)
    if (!parsed) return undefined
    if (parsed.pending.duplicateTexts.length > 0)
      // Not survivable in the SDK's shape: `answers` is one string per question
      // text, so two questions sharing a text share a key. The answers are
      // merged rather than one silently overwriting the other.
      this.host.log({
        scope: 'claude',
        level: 'warn',
        message: 'AskUserQuestion repeated a question text; answers will be merged',
        data: { texts: parsed.pending.duplicateTexts },
      })
    this.questionContexts.set(requestId, parsed.pending)
    const subtaskId = this.subtaskAsking(options)
    const outcome = await this.awaitInteraction({
      requestId,
      sessionId,
      kind: 'question',
      signal: options.signal,
      subtaskId,
      emitRequest: () =>
        this.emit(
          withSubtask(
            routeEvent(this.route(), sessionId, 'session', 'question_request', {
              requestId,
              sessionId,
              ...(parsed.title ? { title: parsed.title } : {}),
              questions: parsed.questions,
            }),
            subtaskId,
          ),
        ),
    })
    if (outcome.outcome !== 'responded') return USER_CANCELLED
    const answer = outcome.response as QuestionOutcome
    if (answer.outcome !== 'answered') return USER_CANCELLED
    return {
      behavior: 'allow',
      updatedInput: {
        questions: input.questions,
        answers: claudeQuestionAnswers(parsed.pending, answer),
      },
    }
  }

  /** The model proposing a plan and waiting to be released into implementation.
   *
   * `continuation: 'same_turn'` is the field that makes this correct: approval
   * releases THIS turn to carry on, so the host must not dispatch a follow-up
   * prompt. Without it `build_plan` sends a second turn and the entire plan runs
   * twice — every edit, every command, duplicated. */
  private async reviewPlan(
    sessionId: string,
    input: Record<string, unknown>,
    options: CanUseToolOptions,
  ): Promise<PermissionResult> {
    const memo = this.planDecisions.get(options.toolUseID)
    if (memo) return memo
    const requestId = crypto.randomUUID()
    this.planRequestIds.add(requestId)
    const subtaskId = this.subtaskAsking(options)
    const outcome = await this.awaitInteraction({
      requestId,
      sessionId,
      kind: 'plan_review',
      signal: options.signal,
      subtaskId,
      // A plan is read, not clicked through; the default interaction timeout is
      // far too short for one.
      timeoutMs: PLAN_REVIEW_TIMEOUT_MS,
      emitRequest: () =>
        this.emit(
          withSubtask(
            routeEvent(this.route(), sessionId, 'session', 'plan_review_request', {
              ...planFromExitPlanMode(input),
              requestId,
              sessionId,
            }),
            subtaskId,
          ),
        ),
    })
    const review =
      outcome.outcome === 'responded' ? (outcome.response as PlanReviewOutcome) : undefined
    const result: PermissionResult =
      review?.outcome === 'accepted'
        ? // No `updatedInput`: the plan is unchanged and the SDK treats an
          // omitted `updatedInput` as "use what I sent".
          { behavior: 'allow' }
        : review?.outcome === 'rejected'
          ? { behavior: 'deny', message: review.reason ?? 'User rejected the plan.' }
          : USER_CANCELLED
    if (result.behavior === 'allow') this.leavingPlan = true
    this.planDecisions.set(options.toolUseID, result)
    return result
  }

  /** Everything else: an ordinary permission prompt.
   *
   * The prompt text comes from the SDK's own `title` ("Claude wants to read
   * foo.txt"), which the bridge renders with the same wording the CLI uses.
   * Reconstructing a sentence from `toolName` + `input` would drift from it and
   * would be wrong for MCP tools we know nothing about. `displayName` is the
   * compact noun phrase and becomes the row's label. */
  private async requestPermission(
    sessionId: string,
    toolName: string,
    input: Record<string, unknown>,
    options: CanUseToolOptions,
  ): Promise<PermissionResult> {
    // The same rule `awaitInteraction` documents, and for the same reason: an
    // already-aborted call registers nothing and emits nothing, so a permission
    // row can never appear after the settlement that closes it.
    const abortedCancellation: PermissionOutcome = {
      outcome: 'cancelled',
      reason: 'tool_cancelled',
    }
    if (options.signal.aborted) return USER_CANCELLED
    const requestId = crypto.randomUUID()
    const subtaskId = this.subtaskAsking(options)
    const permissionOptions: PermissionOption[] = [
      { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
    ]
    const response = new Promise<PermissionProtocolResponse>((resolve) =>
      this.permissions.add(requestId, {
        providerId: this.providerId,
        threadId: this.threadIdValue,
        workspaceId: this.workspaceIdValue,
        sessionId,
        ...(subtaskId ? { subtaskId } : {}),
        options: permissionOptions,
        resolve,
      }),
    )
    let detach: () => void = () => undefined
    try {
      this.emit(
        withSubtask(
          routeEvent(this.route(), sessionId, 'permission', 'permission_request', {
            requestId,
            sessionId,
            toolCall: {
              toolCallId: options.toolUseID,
              // The compact label. `convex-projector.upsertPermission` reads this as
              // the tool name for the prompt's heading.
              title: options.displayName ?? toolName,
              kind: claudeToolKind(toolName),
              rawInput: input,
            },
            options: permissionOptions,
            expiresAt: new Date(Date.now() + PERMISSION_TIMEOUT_MS).toISOString(),
            metadata: {
              toolName,
              // Read as the prompt's description downstream, which is exactly what
              // the SDK says this field is for.
              ...(options.title ? { title: options.title } : {}),
              ...(options.description ? { description: options.description } : {}),
              ...(options.decisionReason ? { decisionReason: options.decisionReason } : {}),
              ...(options.blockedPath ? { filepath: options.blockedPath } : {}),
            },
          }),
          subtaskId,
        ),
      )
      // Subscribed only once the request is out — see `awaitInteraction`.
      detach = this.onAbort(options.signal, () =>
        this.permissions.respond(requestId, abortedCancellation),
      )
    } catch (error) {
      // Registration and announcement settle together. A listener that threw
      // here used to leave the row pending for the full five-minute permission
      // timeout, and — because `response.finally(detach)` below was never
      // reached — with its abort listener still attached to a signal the SDK
      // keeps alive for the rest of the turn.
      this.permissions.respond(requestId, abortedCancellation)
      throw error
    }
    const outcome = await response.finally(detach)
    if (outcome.outcome.outcome !== 'selected') return USER_CANCELLED
    if (outcome.outcome.optionId === 'reject_once')
      return { behavior: 'deny', message: 'User denied permission for this tool call.' }
    // `updatedInput` is deliberately omitted: the input is unchanged, and the
    // SDK's allow arm treats an absent one as "run what you asked to run".
    // `updatedPermissions` carries ONLY what the SDK itself suggested, and only
    // for "always" — synthesizing a rule would write a permission the CLI never
    // proposed into the user's settings.
    if (outcome.outcome.optionId === 'allow_always' && options.suggestions?.length)
      return { behavior: 'allow', updatedPermissions: [...options.suggestions] }
    return { behavior: 'allow' }
  }

  /** Park an interaction on the app-wide broker until the UI answers it, with
   * the callback's abort as a second way out.
   *
   * There is exactly ONE settlement point — the broker's record, which is
   * deleted before its `resolve` runs — so an abort arriving at the same
   * instant as the user's answer produces one outcome, not two, and the loser
   * simply reports `false`.
   *
   * The request is emitted from here rather than by the caller because the
   * order of the three steps is the whole correctness argument, and a caller
   * that owns the middle one can get it wrong. Register, THEN announce, THEN
   * subscribe to the abort:
   *
   * - Registering first is what lets a fast local renderer answer the instant
   *   it sees the request; announcing first leaves `respond` nothing to settle.
   * - Subscribing LAST is what stops a settlement from being published before
   *   the request it settles. `onAbort` fires synchronously on a signal that
   *   has already aborted, so subscribing first turned an already-dead call
   *   into `*_resolved` followed by `*_request` — leaving every consumer
   *   holding a pending interaction whose deferred no longer exists, which
   *   nobody can answer and whose timeout died with it. */
  private awaitInteraction(args: {
    requestId: string
    sessionId: string
    kind: InteractionKind
    signal: AbortSignal
    /** The subagent asking, when it is not the session's own agent. */
    subtaskId?: string | undefined
    emitRequest: () => void
    timeoutMs?: number
  }): Promise<InteractionOutcome> {
    // Already cancelled before any of it exists. Nothing is registered and
    // nothing is announced: the strongest form of "a request is never emitted
    // after its settlement" is not emitting one at all.
    if (args.signal.aborted) {
      this.forgetInteraction(args.requestId)
      return Promise.resolve({ outcome: 'cancelled', reason: 'tool_cancelled' })
    }
    const settlement = new Promise<InteractionOutcome>((resolve) =>
      this.interactions.add(
        args.requestId,
        {
          kind: args.kind,
          providerId: this.providerId,
          threadId: this.threadIdValue,
          workspaceId: this.workspaceIdValue,
          sessionId: args.sessionId,
          ...(args.subtaskId ? { subtaskId: args.subtaskId } : {}),
          resolve,
        },
        args.timeoutMs,
      ),
    )
    let detach: () => void = () => undefined
    try {
      args.emitRequest()
      detach = this.onAbort(args.signal, () => this.interactions.cancel(args.requestId))
    } catch (error) {
      // Registration and announcement settle together or not at all. A listener
      // that throws mid-emit used to leave the record parked for its full
      // timeout — five minutes for a question, an hour for a plan review —
      // because `canUseTool`'s outer catch returns a denial to the SDK without
      // ever touching the broker. The tool was denied and the row stayed up.
      this.interactions.cancel(args.requestId)
      this.forgetInteraction(args.requestId)
      throw error
    }
    return settlement.finally(() => {
      detach()
      this.forgetInteraction(args.requestId)
    })
  }

  /** Drop whatever this runtime was holding for a requestId. Safe to call for
   * a kind that owns neither map — both deletes are no-ops on a miss. */
  private forgetInteraction(requestId: string): void {
    this.questionContexts.delete(requestId)
    this.planRequestIds.delete(requestId)
  }

  /** The subagent a `canUseTool` call comes from, as the `taskId` its
   * `subtask_update` named. The SDK names it by `agentID`, which the
   * translator learned from that subagent's `task_started`. */
  private subtaskAsking(options: CanUseToolOptions): string | undefined {
    return options.agentID ? this.translator.subtaskIdForAgent(options.agentID) : undefined
  }

  /** Subscribe to an abort that may already have happened. Returns the detach,
   * so a settled interaction stops holding a listener on a signal the SDK keeps
   * alive for the rest of the turn. */
  private onAbort(signal: AbortSignal, onAbort: () => void): () => void {
    if (signal.aborted) {
      onAbort()
      return () => undefined
    }
    signal.addEventListener('abort', onAbort, { once: true })
    return () => signal.removeEventListener('abort', onAbort)
  }

  // ------------------------------------------------------------------- teardown

  async stop(request: TerminationRequest): Promise<SessionRuntimeExit> {
    if (this.exitValue) return this.exitValue
    // First reason wins. Teardown is racy by nature — the reaper and a
    // shutdown can both fire on the same tick — and the exit's `reason` is
    // read as the *cause* of the death. Letting the second caller overwrite
    // it would attribute a reaped runtime to whatever ran last.
    this.stopRequest ??= request
    this.phaseValue = 'stopping'
    return this.settleExit(unobservedExit())
  }

  dispose(): void {
    void this.stop({ reason: 'disposed' }).catch(() => undefined)
  }

  /** The one exit path. Idempotent by memoisation, so the output pump ending,
   * the output pump throwing, a start failure, a requested `stop()` and a
   * `worker_shutting_down` frame all converge on a single settlement that
   * fires `onExit` exactly once.
   *
   * That "exactly once" is load-bearing beyond tidiness:
   * `SessionRuntimeRegistryImpl` removes its entry only from `onExit`, so a
   * settlement that resolves before the child is really gone drops the
   * registry's handle on a live Claude process and the next start spawns a
   * second one against the same transcript. */
  private settleExit(exit: ProcessExit, cause?: unknown): Promise<SessionRuntimeExit> {
    this.exitSettlement ??= this.performExit(exit, cause)
    return this.exitSettlement
  }

  private async performExit(exit: ProcessExit, cause: unknown): Promise<SessionRuntimeExit> {
    const expected = this.stopRequest !== undefined
    this.phaseValue = 'exited'
    this.failActiveTurn(cause ?? new Error(`${this.providerId} exited before the turn completed`))
    this.dropSteers()
    // Background tasks are children of this process and went with it.
    this.stoppedBackgroundTasks.clear()
    this.backgroundTasks = []
    this.announceBackgroundTasks(this.sessionIdValue)
    this.permissions.settleThread(this.providerId, this.threadIdValue)
    this.interactions.settleThread(this.providerId, this.threadIdValue)
    this.input?.close()
    const query = this.query
    this.query = undefined
    if (query) {
      // `close()` is synchronous and fire-and-forget — it starts the SDK's
      // cleanup and returns. `return()` awaits the same memoised cleanup,
      // which ends with the SDK's own bounded wait on the child's exit. That
      // bound is the SDK's, not ours, and it is why the registry's "an entry
      // never outlives its process" invariant is best-effort here rather than
      // guaranteed; see the commit notes.
      try {
        query.close()
      } catch (error) {
        this.host.log({
          scope: 'claude',
          level: 'warn',
          message: 'Closing the Claude Code query threw',
          data: { error: errorMessage(error) },
        })
      }
      await query.return(undefined).catch(() => undefined)
    }
    if (this.spawned)
      this.emit(
        routeEvent(this.route(), this.sessionIdValue, 'lifecycle', 'process_exited', {
          exitCode: exit.exitCode,
          ...(exit.signal ? { signal: exit.signal } : {}),
          expected,
        }),
      )
    const runtimeExit: SessionRuntimeExit = {
      ...exit,
      expected,
      ...(this.stopRequest ? { reason: this.stopRequest.reason } : {}),
    }
    this.exitValue = runtimeExit
    this.resolveExited(runtimeExit)
    for (const listener of this.exitListeners) listener(runtimeExit)
    return runtimeExit
  }

  // ------------------------------------------------------------------ helpers

  private route(): BackendRoute {
    return { threadId: this.threadIdValue, workspaceId: this.workspaceIdValue }
  }
  private emit(event: BackendEvent): void {
    for (const listener of this.listeners) listener(event)
  }
  private queryOrThrow(): ClaudeQuerySession {
    if (!this.query) throw new Error(`Claude runtime unavailable for ${this.providerId}`)
    return this.query
  }
  /** The session id, proving the runtime is alive at the moment it answers.
   *
   * The liveness check is not decoration. `sessionIdValue` and `startResult`
   * both survive the process dying — they are memos of a successful start, not
   * of a running child — so trusting them alone answers "did this runtime ever
   * start" when every caller is asking "can I use it now". A dead runtime that
   * answers the first question sends `prompt()` on to push into a closed input
   * queue and `setModel()` on to a query that no longer exists. */
  private async ready(): Promise<string> {
    this.assertUsable()
    if (this.sessionIdValue && this.startResult) return this.sessionIdValue
    const result = await this.start()
    // `start()` memoises, so this can be somebody else's in-flight bootstrap
    // that resolved after an exit settled; the same window the success
    // continuation above closes, re-checked from the other side.
    this.assertUsable()
    return result.sessionId
  }

  /** Throw unless this runtime is still usable.
   *
   * `exitSettlement` rather than `exitValue`: `performExit` closes the input
   * queue and clears the query on its first await, long before `exitValue` is
   * assigned, so a caller that only checked the settled exit would be waved
   * through into exactly the window this exists to close. */
  private assertUsable(): void {
    if (this.exitSettlement || this.phaseValue === 'stopping' || this.phaseValue === 'exited')
      throw new Error(`Claude runtime for ${this.providerId} has stopped`)
  }
}

/** A process death we did not observe.
 *
 * The SDK gives no exit code and no signal — `close()` returns void and the
 * child's status is never surfaced — so every field here is genuinely unknown
 * and reported as unknown. Inventing `exitCode: 0` would make every Claude
 * exit look clean, including the crashes.
 *
 * `forced` is false because we never escalate to SIGKILL ourselves; the SDK
 * owns the kill. */
function unobservedExit(): ProcessExit {
  return { exitCode: null, signal: null, forced: false, at: new Date().toISOString() }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** The runtime's input side: one stream, open for the runtime's whole life.
 *
 * `query()` takes the prompt as an `AsyncIterable`, and the CLI ends the
 * session when that iterable completes. Yielding one message and returning
 * would therefore give one turn per subprocess — a ~10s spawn and a full
 * context reload before every message. Keeping the generator parked on an
 * unresolved promise between turns is what lets every turn on a thread ride
 * the same query and the same warm process. */
class InputQueue {
  private readonly buffered: SDKUserMessage[] = []
  private waiting: ((message: SDKUserMessage | undefined) => void) | undefined
  private closed = false

  get isClosed(): boolean {
    return this.closed
  }

  /** Throws on a closed queue rather than returning.
   *
   * Dropping the message silently is what made a lost prompt invisible: the
   * caller had already opened a turn, nothing would ever deliver the message,
   * and nothing would ever produce the `result` that settles it. A closed queue
   * is not a condition a caller can usefully ignore, so it is not one it is
   * allowed to miss. */
  push(message: SDKUserMessage): void {
    if (this.closed) throw new Error('the Claude Code input stream is closed')
    const waiting = this.waiting
    if (waiting) {
      this.waiting = undefined
      waiting(message)
      return
    }
    this.buffered.push(message)
  }

  /** Ends the stream, which is how the CLI is told there is no more input.
   * Only `settleExit` calls it, so the stream closing and the runtime exiting
   * are the same event. */
  close(): void {
    if (this.closed) return
    this.closed = true
    const waiting = this.waiting
    this.waiting = undefined
    waiting?.(undefined)
  }

  async *stream(): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      const buffered = this.buffered.shift()
      if (buffered) {
        yield buffered
        continue
      }
      if (this.closed) return
      const next = await new Promise<SDKUserMessage | undefined>((resolve) => {
        this.waiting = resolve
      })
      if (next === undefined) return
      yield next
    }
  }
}

/** Mark an interaction request as a subagent's, so it is shown and answered
 * in the subagent's session. */
function withSubtask(event: BackendEvent, subtaskId: string | undefined): BackendEvent {
  return subtaskId ? { ...event, subtaskId } : event
}
