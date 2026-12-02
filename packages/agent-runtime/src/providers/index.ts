import type * as acp from '@agentclientprotocol/sdk'
import type {
  ModelListing,
  PermissionOption,
  ProviderCapabilities,
  ProviderId,
  ProviderNotice,
  ProviderProblem,
  Question,
  SubtaskUpdate,
  TokenUsage,
  ToolCall,
  ToolCallUpdate,
  UsageLimitObservation,
  UsageLimitsResult,
} from '@agentpack/contract'
import type { AcpFormQuestionAdapter } from '../backends/acp/elicitation.js'
import type { ExtensionHandlers, SubtaskAdapter } from '../backends/acp/extensions.js'
import type { HostDeps } from '../host.js'
import type { ProbeResult } from '../session/ProbeRuntime.js'
import type { RuntimeTimeouts } from '../session/constants.js'
import type { AuthRequiredPredicate } from '../session/wire.js'
import { findOnPath } from './acp-launch.js'
import { antigravity } from './antigravity/index.js'
import { claude } from './claude.js'
import { codex } from './codex.js'
import { cursor } from './cursor.js'
import type { ExecFile } from './opencode-models.js'
import { opencode } from './opencode.js'

/** Answers "can this model read an image?" for a batch of model ids, outside
 * any session. `true`/`false` is the provider's word; `null` is "asked, and
 * it could not say" for that id, which the composer treats as let-it-through
 * and the caller keeps. An id the map does not mention at all is "could not
 * ask right now" (the CLI failed or is being held after a failure): the caller
 * should ask again later. Implementations own their caching: a runtime builds
 * one lookup per provider and keeps it. */
export type ModelImageInputLookup = (
  modelIds: readonly string[],
) => Promise<ReadonlyMap<string, boolean | null>>

/** How a provider names its models to a process that owns no session.
 *
 * ACP itself only lists models on `session/new`, and a session is not a free
 * thing to open for the sake of a question: some agents keep every session
 * they are asked for, prompted or not, and the user would find one more empty
 * chat in the agent's own history each time the catalog was read. So each
 * provider says how it can be asked without leaving anything behind, and one
 * that cannot is simply not asked. */
export type ModelCatalogSource =
  | {
      /** An extension request on the probe's own connection. */
      via: 'extension'
      method: string
      read: (response: unknown) => ModelListing
      /** Whether `session/new` may be spent when the request alone does not
       * answer. Only for an agent known to forget a session nobody prompted. */
      sessionFallback: boolean
      /** Whether `session/new` may be spent to read the modes, which no
       * extension lists. Same condition as `sessionFallback`. */
      modesFromSession?: boolean
    }
  | {
      /** The provider's own CLI, outside ACP altogether. */
      via: 'cli'
      list: (deps: ProviderCliDeps) => Promise<ModelListing>
    }

/** What a provider needs to be asked through its own CLI. */
export type ProviderCliDeps = {
  /** The binary, already resolved through the env override. */
  command: string
  log: HostDeps['log']
  /** Where the host keeps provider-private state, resolved
   * (`resolveStateDir`). */
  stateDir?: string
  /** How the CLI is run. Absent outside tests, where it is `node:child_process`. */
  execFile?: ExecFile
  /** Where to run it. A provider can be configured per folder, so a question
   * about what it offers is asked where a session would be opened. */
  cwd?: string
  /** Aborted when whoever asked is torn down. The CLI is a child like any
   * other and must not outlive the process that spawned it. */
  signal?: AbortSignal
}

/** The binary an ACP provider is spawned as: the env override, its fallback,
 * then the configured name. One rule for sessions, probes and any out-of-band
 * CLI call, so a developer pointing `ACP_OPENCODE_BIN` at a build gets that
 * build everywhere and never a mix. */
export function acpCommandBin(
  command: Pick<
    AcpProviderConfig['command'],
    'bin' | 'envOverride' | 'fallbackEnvOverride' | 'fallbackBins'
  >,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override =
    env[command.envOverride] ??
    (command.fallbackEnvOverride ? env[command.fallbackEnvOverride] : undefined)
  if (override) return override
  if (!command.fallbackBins?.length) return command.bin
  // The first name installed wins; with none found the primary name is kept,
  // so the spawn's own "not found" names what the user is expected to install.
  for (const name of [command.bin, ...command.fallbackBins]) {
    if (findOnPath(name, env, platform)) return name
  }
  return command.bin
}

/** What `command.launch` is told about the process about to start. */
export type AcpLaunchContext = {
  /** The environment the CLI would otherwise get: the host's own with
   * `command.env` over it. */
  env: Readonly<Record<string, string>>
  /** The binary, resolved (`acpCommandBin`). */
  command: string
  /** Where the host keeps provider-private state (`resolveStateDir`). */
  stateDir: string
  platform: NodeJS.Platform
  /** A session's process, or a throwaway probe. */
  purpose: 'session' | 'probe'
  log: HostDeps['log']
}

/** What a provider's launch hook answers. Each field replaces the static one. */
export type AcpLaunch = {
  args?: readonly string[]
  /** The whole environment the CLI gets. It replaces rather than extends, so
   * a provider can take variables away (credentials the CLI must not see). */
  env?: Record<string, string>
  /** `auth.loginInstruction` for this process, when what the user must run
   * depends on where the provider keeps its state. */
  loginInstruction?: string
}

/** A permission request the agent raises to ask the user something rather
 * than to be allowed something, and how its answer goes back. */
export type AcpPermissionQuestion = {
  title?: string
  question: Question
  /** The wire answer for the option ids the user chose. */
  respond: (selectedOptionIds: readonly string[]) => acp.RequestPermissionResponse
}

/** One session process's view of a provider's wire quirks. Made fresh per
 * process (`AcpProviderConfig.session`) so whatever it remembers (a tool
 * call it is rewriting, a read it served) dies with the process. Every hook
 * is optional, and a hook that throws is logged and treated as absent: a
 * quirk must never cost the user a turn. */
export type AcpSessionAdapter = {
  /** One `session/update`'s `update`, rewritten before the runtime reads it.
   * `undefined` drops it. */
  update?: (update: Record<string, unknown>) => Record<string, unknown> | undefined
  /** A turn's `PromptResponse.usage`, in the contract's terms (input
   * including cache reads and writes, thought tokens within output). */
  usage?: (usage: unknown) => TokenUsage | undefined
  /** A permission request that is really a question; `undefined` lets it
   * through as a permission. */
  permissionQuestion?: (request: Record<string, unknown>) => AcpPermissionQuestion | undefined
  /** Whether a request is a question by its shape alone, whether or not
   * `permissionQuestion` could read it. A question no approval rule may
   * answer: one that cannot be read is shown as a plain request. */
  isQuestionRequest?: (request: Record<string, unknown>) => boolean
  /** The options a permission request offers, as the user should see them
   * (a provider's "allow always" may only last the session). */
  permissionOptions?: (
    options: PermissionOption[],
    request: Record<string, unknown>,
  ) => PermissionOption[]
  /** The title a permission request is shown with. */
  permissionTitle?: (title: string, request: Record<string, unknown>) => string
  /** Whether a permission request is for one of the host's own MCP tools,
   * by a mark the agent puts there and no tool input can forge. Answered
   * without asking, so it must be certain: when in doubt, ask. `tracked` is
   * what the agent reported for the same tool call id before, as it sent
   * it. Consulted only while the session holds a grant to them. */
  isHostToolRequest?: (
    request: Record<string, unknown>,
    host: { serverName: string; toolNames: readonly string[] },
    tracked: Record<string, unknown> | undefined,
  ) => boolean
  /** An ACP form elicitation in the provider's own shape; `undefined` falls
   * back to the generic reading. */
  elicitation?: (params: acp.CreateElicitationRequest) => AcpFormQuestionAdapter | undefined
  /** `fs/read_text_file`, for a provider whose `client.readTextFile` is set. */
  readTextFile?: (
    params: acp.ReadTextFileRequest,
    context: { cwd: string },
  ) => Promise<acp.ReadTextFileResponse>
  /** A turn ended (its prompt answered or failed). */
  turnEnded?: () => void
  /** A handshake response: `authenticate`, or a session's setup. For an
   * agent that says something about the account there (the plan). May
   * answer who is signed in, as health shows it (`ProbeResult.accountLabel`);
   * only `authenticate`'s answer is used for that. */
  handshake?: (
    method: AcpHandshakeMethod,
    response: Record<string, unknown>,
    context: { stateDir: string },
  ) => { accountLabel?: string } | undefined
  /** Just before a prompt goes to the agent, inside the dispatch gate: a
   * baseline of the agent's own record, so `turnOutcome` reads only what
   * this turn added. Bounded (`TURN_START_TIMEOUT_MS`); a slow or failing
   * one leaves no baseline and delays nothing further. */
  turnStarting?: (turn: AcpTurnStart) => Promise<void> | void
  /** After a turn's prompt answered, before it is reported complete: what
   * the agent's own record of the turn says that its answer did not, such as
   * a used-up quota reported as an ordinary reply and `end_turn`. The
   * runtime bounds it (`TURN_OUTCOME_TIMEOUT_MS`) and aborts `signal` at the
   * deadline or on a cancel; one that is slow, throws or answers nothing
   * changes nothing about the turn, and it must leave no side effect once
   * `signal` is aborted. */
  turnOutcome?: (turn: AcpTurn) => Promise<AcpTurnOutcome | undefined>
  /** Native subagents whose work the agent keeps off the wire. */
  subtaskWatch?: AcpSubtaskWatch
}

export type AcpHandshakeMethod = 'authenticate' | 'session/new' | 'session/load' | 'session/resume'

/** A turn about to be sent. */
export type AcpTurnStart = {
  sessionId: string
  /** The model the turn runs on, as the session is set when it is sent. */
  model?: { id: string; name?: string }
  stateDir: string
  signal: AbortSignal
}

/** A turn whose prompt has just answered. */
export type AcpTurn = AcpTurnStart & {
  stopReason: string | undefined
}

/** What `turnOutcome` found. */
export type AcpTurnOutcome = {
  /** Sent as `usage_limits_update`s, whatever else happens. */
  usageLimits?: UsageLimitObservation[]
  /** The turn did not do its work: it ends as a failure with this problem,
   * after whatever it streamed. */
  failure?: { message: string; problem: ProviderProblem }
}

/** How a provider reports its plan limits outside any session, for
 * `ProbeRuntime.readUsageLimits`. Read in the throwaway probe, which never
 * starts the ACP server for it. */
export type AcpUsageLimits = {
  read: (deps: ProviderCliDeps) => Promise<UsageLimitsResult>
}

/** What an `AcpSubtaskWatch` found: a subagent's record changed, or one
 * piece of its work, as an ACP `session/update` `update` (a message or
 * thought chunk, a tool call or its update) or a notice. Work is emitted as
 * the subagent's (`subtaskId`), never as the session's own. */
export type AcpSubtaskReport =
  | { subtask: SubtaskUpdate }
  | { taskId: string; work: Record<string, unknown> }
  | { taskId: string; notice: ProviderNotice }

/**
 * Native subagents an agent runs without streaming their work over ACP: it
 * reports only the call that started one, and keeps the rest in files of its
 * own (Antigravity). The runtime tells the watch of every subagent its
 * `subtasks` adapter reports, and while the watch says it is `watching`,
 * asks it every `intervalMs` what happened since; its reports are emitted in
 * order. A watch that throws is logged and asked again next time.
 */
export type AcpSubtaskWatch = {
  intervalMs: number
  /** A subagent the session's own agent started, as first reported. */
  track: (update: SubtaskUpdate, tool: ToolCall | ToolCallUpdate) => void
  /** Whether any subagent is left to follow. */
  watching: () => boolean
  /** What happened since the last poll. `sessionId` is the agent's session. */
  poll: (context: { sessionId: string; turnActive: boolean }) => Promise<AcpSubtaskReport[]>
  /** The subagents still running in the background, by `taskId`. */
  background?: () => string[]
  /** The session's turn started: its agent may now give a settled subagent
   * more work, which the watch looks out for. */
  turnStarted?: () => void
  /** The session's turn ended, cancelled or not: what that makes of the
   * subagents still running (in the background now, or ended with it). */
  turnEnded?: (outcome: { cancelled: boolean }) => AcpSubtaskReport[]
}

/** How a provider's health is checked without starting its ACP server, for a
 * CLI whose server costs too much to start every few minutes. What it says
 * about sign-in can only be what it reads from disk; a session that finds
 * otherwise corrects it (`observeAuthRequired`). */
export type AcpHealthCheck = {
  via: 'cli'
  check: (deps: ProviderCliDeps) => Promise<ProbeResult>
}

/** What every provider carries, whatever it is reached over.
 *
 * These three are deliberately the *only* members outside the union arms:
 * `AgentRuntime.require`/`supported`/`getProvider` and the desktop's
 * `agent:providers` handler read them for any provider, and none of them knows
 * or should know how the provider is spoken to. Anything transport-shaped
 * belongs on an arm, where reading it forces a narrow on `kind`. */
export type ProviderConfigBase = {
  id: ProviderId
  displayName: string
  capabilities: ProviderCapabilities
}

/** A provider reached by spawning a CLI that speaks ACP over stdio. */
export type AcpProviderConfig = ProviderConfigBase & {
  kind: 'acp'
  command: {
    bin: string
    args: string[]
    envOverride: string
    fallbackEnvOverride?: string
    /** Other names the CLI is installed as, tried on PATH in order after
     * `bin` when no override is set. */
    fallbackBins?: string[]
    env?: Record<string, string>
    /** Arguments and environment worked out as each process starts, for a
     * provider whose CLI needs a directory of its own prepared first. */
    launch?: (context: AcpLaunchContext) => Promise<AcpLaunch>
  }
  auth: {
    methodHints: string[]
    tolerateAuthenticateFailure: boolean
    loginInstruction: string
    /** Whether an error means "not signed in", for an agent that does not
     * use ACP's own code for it (-32002, which is always honoured). */
    isAuthRequired?: AuthRequiredPredicate
  }
  quirks: {
    suppressPlanUpdates?: boolean
    nativeQuestions?: 'opencode'
    /** Answer `cancelled` at once to a permission request raised while no
     * turn is running (an agent working on after its turn ended): the host
     * has no turn to show it in, and the agent would otherwise wait out the
     * broker's five minutes for an answer nobody can give. */
    cancelPermissionsOutsideTurn?: boolean
    /** How the agent marks a call to the host's own MCP tools, for the
     * runtime to answer its permission request unasked. `'providerIdentifier'`:
     * Cursor's `rawInput.providerIdentifier` (the MCP server, filled in by
     * its MCP client) with `toolName`. Only for an agent known to write it
     * there itself; anywhere else `rawInput` is the model's own arguments,
     * which a prompt injection can fill with anything. */
    hostToolMark?: 'providerIdentifier'
    /** When the runtime answers a request itself (the host's own tools, an
     * emulated mode) and the agent offers no `allow_once`, pick its
     * `allow_always` instead. Off: such a request is put to the user, so
     * nothing the runtime approves outlives the one call. Cursor's behaviour
     * before this setting existed. */
    autoAllowAlways?: boolean
  }
  extensions: ExtensionHandlers
  /** Native child-agent work, mapped to subtasks. The hook a provider's own
   * subagents plug into. */
  subtasks?: SubtaskAdapter
  /** Budgets this provider needs over `DEFAULT_RUNTIME_TIMEOUTS` (a CLI that
   * is slow to start). A host's own `timeouts` still win. */
  timeouts?: Partial<RuntimeTimeouts>
  /** How the client introduces itself on `initialize`, and what it serves.
   * Absent: the defaults every provider got before (no file service). */
  client?: {
    info?: { name: string; title?: string; version: string }
    /** Advertise `fs.readTextFile` and serve it through the session adapter's
     * `readTextFile`. Writes are never advertised. */
    readTextFile?: boolean
  }
  /** How a stored session is reopened on a new process. `'load'` (the
   * default) replays its transcript; `'resume'` reopens it silently, which
   * is all the host needs, since it keeps the transcript itself. `'resume'`
   * is used only when the agent advertises `sessionCapabilities.resume`. */
  reopen?: 'load' | 'resume'
  /** `_meta` for `session/new` and the reopen that carries the session's
   * instructions in the agent's own system prompt, when its `initialize`
   * says it takes them. `undefined` leaves them to the first message. */
  instructionsMeta?: (
    initialize: Record<string, unknown>,
    instructions: string,
  ) => Record<string, unknown> | undefined
  /** Modes the host offers that the agent itself does not: each runs the
   * agent in `agentMode`, and the runtime allows every permission request
   * the agent raises (never a question it asks). Listed beside the agent's
   * own modes. Anything narrower than "allow all" is left to the agent's own
   * modes, which know what they touch. */
  emulatedModes?: Record<
    string,
    { displayName: string; description?: string; agentMode: string; approve: 'all' }
  >
  /** How cancelling a turn behaves. `awaitPromptMs`: after `session/cancel`,
   * wait this long for the prompt to answer, then replace the process, for
   * an agent known to sometimes keep a cancelled turn running. */
  cancel?: { awaitPromptMs: number }
  /** A cheap health check in place of the ACP handshake. */
  health?: AcpHealthCheck
  /** The plan's usage limits, for a provider that can report them. */
  usageLimits?: AcpUsageLimits
  /** Per-process wire quirks. Told the session's folder, where the host keeps
   * provider-private state (`resolveStateDir`; the runtime always says), and
   * the name of the MCP server the host serves its own tools as, when it does. */
  session?: (context: {
    cwd: string
    /** The name the host's MCP server is served to this agent under, and
     * the stable name the rest of the app knows it by (they differ under
     * `hostToolServerName: 'random'`). */
    hostServerName?: string
    hostDisplayName?: string
    stateDir?: string
  }) => AcpSessionAdapter
  /** `'random'`: serve the host's MCP server to this agent under its name
   * with a random suffix drawn per process, for an agent that tells servers
   * apart only by name: no server configured in advance can then take or
   * imitate it. Absent: its own name. */
  hostToolServerName?: 'random'
  /**
   * Environment that lets the host's own MCP tools run without the agent
   * asking, for a provider that asks by configuration rather than for every
   * MCP call. Merged over the provider's environment when the session is
   * served host tools. `env` is the environment it will be merged into, so a
   * setting the user already passes is extended rather than replaced.
   *
   * The runtime answers a permission prompt itself only on a structural
   * match no tool input can forge (Cursor's `providerIdentifier`); a
   * provider without one must keep its own prompt from being raised.
   */
  allowHostTools?: (
    tools: { serverName: string; toolNames: readonly string[] },
    env: Readonly<Record<string, string>>,
  ) => Record<string, string>

  /**
   * Environment that puts the session's instructions
   * (`SessionRuntimeSpec.instructions`, written to `file`) into the agent's
   * own standing instructions, for a provider that reads them from config.
   * `env` is the environment it will be merged into, as for
   * `allowHostTools`. An empty answer (a user's setting that cannot be
   * extended) says they could not go there.
   *
   * Absent, or answering empty, the runtime puts them ahead of the first
   * message of a new session instead: ACP itself has no system prompt.
   */
  instructionsEnv?: (file: string, env: Readonly<Record<string, string>>) => Record<string, string>

  /** What the provider can say about its models outside a session. Both are
   * optional, and independent of each other. */
  models?: {
    /** Per-model facts the ACP catalog cannot carry, answered by the
     * provider's own CLI rather than over the wire. A provider without one
     * reports every model as unknown, and the composer lets images through.
     *
     * Built once per runtime, with the binary the runtime resolved, so the
     * lookup's cache lives as long as the runtime and tests get a fresh one. */
    imageInput?: (deps: ProviderCliDeps) => ModelImageInputLookup
    /** The catalog itself. Without one the provider's models are only known
     * once a session has run, and until then no composer can offer it. */
    catalog?: ModelCatalogSource
    /** Told the catalog a session listed, for a provider whose catalog
     * outside a session is what its last session saw. Never throws. */
    remember?: (listing: ModelListing, deps: { stateDir: string }) => void
    /** What to do with a model id the session does not list (a remembered
     * pick from an older CLI, or one the account lost): `send` it anyway, or
     * `refuse` it with these words. `undefined`: the usual refusal. */
    unlisted?: (
      modelId: string,
      listed: readonly string[],
    ) => { send: true; refuse?: never } | { send?: never; refuse: string } | undefined
    /** A model id that stands for "the agent's own default" before any
     * session has listed the real ones. Asked for, it is not sent: the
     * session keeps the model it opened on, and reports it. */
    placeholderId?: string
  }
}

/** A provider driven in-process through the Anthropic Agent SDK rather than
 * over ACP.
 *
 * There is no `command`/`auth`/`extensions` here because none of it applies:
 * the SDK owns the transport and the credentials, and there is no JSON-RPC
 * surface for an agent to reach back through. `binary` remains because the SDK
 * still shells out to the Claude Code CLI, and the same env-override escape
 * hatch the ACP providers have is what makes a non-PATH install usable. */
export type ClaudeProviderConfig = ProviderConfigBase & {
  kind: 'claude'
  binary: { bin: string; envOverride: string }
  subtasks?: SubtaskAdapter
}

/** A provider driven through `codex app-server`, its own JSON-RPC protocol
 * over a child process's stdio. Like Claude, there is no ACP `command`,
 * `auth` or `extensions`: the app-server owns its credentials (`codex
 * login`), and its protocol is spoken by `CodexAppServerClient`. `binary`
 * keeps the env override every provider has; the rest of the search is
 * `resolveCodexExecutable`'s. */
export type CodexProviderConfig = ProviderConfigBase & {
  kind: 'codex'
  binary: { envOverride: string }
}

export type ProviderConfig = AcpProviderConfig | ClaudeProviderConfig | CodexProviderConfig

/** Look a provider up and prove it speaks ACP.
 *
 * The ACP factories keep taking the whole `configs` record — they are usable
 * standalone, and the registry hands them nothing but a spec — so the narrow
 * has to happen at the one place that resolves an id to a config. Throwing
 * rather than falling through matters: a non-ACP config reaching the ACP
 * transport would spawn whatever `command` it happened to have. */
export function requireAcpConfig(
  configs: Readonly<Record<ProviderId, ProviderConfig>>,
  providerId: ProviderId,
): AcpProviderConfig {
  const config = configs[providerId]
  if (!config) throw new Error(`Unknown provider: ${providerId}`)
  if (config.kind !== 'acp')
    throw new Error(`Provider ${providerId} is not reached over ACP (kind: ${config.kind})`)
  return config
}

/** Whether a provider's own subagents run detached from the turn that
 * started them (`SubtaskAdapter.detached`). False for an unknown provider. */
export function providerSubtasksDetached(providerId: string): boolean {
  const config = (providers as Readonly<Record<string, ProviderConfig | undefined>>)[providerId]
  return !!config && config.kind !== 'codex' && config.subtasks?.detached === true
}

export const providers: Readonly<Record<ProviderId, ProviderConfig>> = {
  cursor,
  opencode,
  claude,
  codex,
  antigravity,
}
export { antigravity, claude, codex, cursor, opencode }
