import {
  ACCESS_CAPABILITIES,
  ClientLabelSchema,
  EnvironmentNameSchema,
  ComposerCommandSchemas,
  DRAFT_CHANGED_MESSAGE,
  DRAFT_DELETED_MESSAGE,
  DraftCommandSchemas,
  PAIRING_LINK_LIFETIME_MS,
  PAIRING_TOKEN_ALPHABET,
  PAIRING_TOKEN_LENGTH,
  PairingTokenSchema,
  ProofEventSchemas,
  THREAD_QUEUE_MAX,
  ProofCommandSchemas,
  ProviderCatalogEntrySchema,
  WorkspaceComposerPreferenceSchema,
  isSettledSubagentStatus,
  SEARCH_RESULTS_DEFAULT,
  SCRATCHPAD_MAX_BYTES,
  ScratchpadSchema,
  scratchpadBytes,
  type MessageSearchHit,
  type PullRequestAction,
  type PullRequestDetail,
  type PullRequestListResult,
  type PullRequestSummary,
  type PullRequestView,
  type PullRequestViewResult,
  type Scratchpad,
  type ScratchpadAuthor,
  type AuthorizedClient,
  type AuthorizedClientList,
  type AccessCapability,
  type Draft,
  type DraftTombstone,
  type Environment,
  type EnvironmentSettings,
  type Interaction,
  type InteractionResponse,
  type Message,
  type PairingLink,
  type PairingRejectionReason,
  type ProofEvent,
  type ProviderCatalogEntry,
  type QueuedMessage,
  type Session,
  type SessionSubagent,
  type Subagent,
  type Thread,
  type ThreadQueue,
  type Turn,
  type DurableTurnNotice,
  type TransientTurnNotice,
  type TurnFailure,
  type TurnFailureReason,
  type TurnStart,
  type Workspace,
  type WorkspaceComposerPreference,
  parseGitHubRepository,
} from '@openmanager/protocol'
import type { ProviderAuthState } from '@openmanager/protocol'
import { EnvironmentClientError } from './errors'
import {
  applyActiveSession,
  applyActiveThread,
  applyCatchingUp,
  applyComposerPreference,
  applyConnection,
  applyEnvironment,
  applyProviderAuth,
  applyProviderHealth,
  applyEvent,
  applyProviderCatalog,
  applyProviderProbe,
  applyPullRequestDetail,
  applySessionCreated,
  applySessionOpen,
  applySessionOpening,
  applyThreadHydration,
  applyTurnSendFailed,
  applyTurnSending,
  applyWorkspaceList,
  createInitialState,
  createThreadState,
  deriveSessionStatus,
} from './state'
import {
  cookAnswered,
  dropOverlayEntry,
  pinAnswered,
  settleAnswered,
  updateOverlay,
} from './overlay'
import { applyDraftList } from './draft-state'
import { createDraftSync } from './draft-sync'
import { createEnvironmentStore } from './store'
import type {
  ComposerPreferenceTarget,
  SessionComposerState,
  ConnectionState,
  EnvironmentClient,
  EnvironmentCommandName,
  EnvironmentCommands,
  EnvironmentState,
  QueueMessageInput,
  SendTurnInput,
  SessionStatus,
  ThreadTarget,
} from './types'
import { UPLOAD_TICKET_COMMAND, WIRE_COMMANDS } from './wire'

export interface MockSeedSession {
  session: Session
  /** The subagent this session holds, for a child session. */
  subagent?: SessionSubagent
  status?: SessionStatus
  providerId?: string
  updatedAt?: string
  threads?: Thread[]
  turns?: Turn[]
  messages?: Message[]
  /** What the chat already holds back, by thread id. */
  queues?: Record<string, ThreadQueue>
  /** The subagents each chat's agent started, by thread id. */
  subagents?: Record<string, Subagent[]>
  /** The pull requests linked to it. */
  pullRequests?: PullRequestSummary[]
}

export interface MockSeed {
  environment?: Environment
  workspaces?: Workspace[]
  /** Icon data URLs by workspace ID; workspaces without an entry answer null. */
  workspaceIcons?: Record<string, string>
  /** What `getProviderCatalog` answers. Already in state when the mock advertises it. */
  providers?: ProviderCatalogEntry[]
  /**
   * Preferences the environment remembers, by workspace ID then provider ID.
   * Like the wire, they reach state only once a composer command answers.
   */
  composerPreferences?: Record<string, Record<string, WorkspaceComposerPreference>>
  sessions?: MockSeedSession[]
  /** Sessions the environment can never open again (a sub-agent's chat the agent forgot). */
  unrecoverableSessions?: readonly string[]
  activeSessionId?: string | null
  /** Stored bytes by artifact ID; what `fetchArtifact` and a send's `artifactIds` resolve. */
  artifacts?: Record<string, Blob>
  /**
   * The environment's folders for `browseFolders`: child folder names by
   * absolute folder path. A path with no entry is not there.
   */
  folders?: Record<string, readonly string[]>
  /** What `~` means, and where browsing starts with no setting. Defaults to the first folder. */
  home?: string
  environmentSettings?: Partial<EnvironmentSettings>
  /**
   * The device list. Defaults to a single connected owner, which is this
   * client; `currentClientId` names this client when the list is seeded.
   */
  authorizedClients?: readonly AuthorizedClient[]
  currentClientId?: string
  /** Pairing links, each with the token that opens it, as if another device had made them. */
  pairingLinks?: ReadonlyArray<{ link: PairingLink; token: string }>
}

export interface MockTurnContext extends ThreadTarget {
  turnId: string
  text: string
}

export interface MockEnvironmentClientOptions {
  seed?: MockSeed
  /** Start from this state instead of the seed's, as a reload starts from its cache. */
  restored?: EnvironmentState
  /** Commands the mock advertises. Defaults to all of them. */
  capabilities?: readonly EnvironmentCommandName[]
  /**
   * Whether the mock advertises `upload.ticket.create` and stores uploads.
   * Gated separately from `sendTurn`, as it is on the wire, so an
   * environment that takes turns but not uploads can be modelled. Defaults
   * to following `sendTurn`.
   */
  uploads?: boolean
  /** Pause before a draft edit is saved; defaults to `latencyMs`. */
  draftSaveDebounceMs?: number
  /**
   * Chunks streamed as the assistant reply after `sendTurn`. Return `null` to
   * leave the turn running so a test can script it by hand. Defaults to an echo.
   */
  respond?: ((turn: MockTurnContext) => readonly string[] | null) | null
  /** Delay between streamed chunks. Zero still yields to the event loop. */
  chunkDelayMs?: number
  /**
   * What `getPullRequest` answers for a linked pull request. Defaults to its
   * summary with nothing more read (no body, reviewers or checks).
   */
  pullRequestDetail?: (summary: PullRequestSummary) => PullRequestDetail
  /** What GitHub holds: the list, one in full, and what an action leaves it as. */
  pullRequests?: {
    list?: () => PullRequestListResult
    view?: (input: { repository: string; number: number }) => PullRequestViewResult
    act?: (input: {
      repository: string
      number: number
      action: PullRequestAction
    }) => PullRequestView | null
  }
  /** What `searchMessages` answers. Defaults to nothing found. */
  searchMessages?: (query: string, limit: number) => readonly MessageSearchHit[]
  /** Latency added to every command. Zero still yields to the event loop. */
  latencyMs?: number
  now?: () => string
  nextId?: () => string
  /**
   * Leave a steered message `steering` until `deliverSteering` hands it to
   * the turn, so a test can see it wait. By default the provider takes it at
   * once, as at the agent's next step.
   */
  holdSteering?: boolean
}

export interface MockTurnTarget extends ThreadTarget {
  turnId: string
}

export interface MockCommandCall {
  command: EnvironmentCommandName
  input: unknown
}

/**
 * Drives the same reducers as the WebSocket client, but from in-process
 * protocol-valid events. Anything the mock emits is parsed against the
 * protocol schemas so a test cannot pass with data the wire would reject.
 */
/** A notice as a test writes it: the mock fills in its id and turn. */
export type MockNotice<T extends { noticeId: string; turnId: string }> = Omit<
  T,
  'noticeId' | 'turnId'
> & {
  noticeId?: string
}

export interface MockEnvironmentClient extends EnvironmentClient {
  readonly calls: readonly MockCommandCall[]
  emit(event: ProofEvent): void
  /** Streams text into an assistant message and returns its ID. */
  streamAssistantText(target: MockTurnTarget, text: string, messageId?: string): string
  completeTurn(target: MockTurnTarget): void
  interruptTurn(target: MockTurnTarget): void
  failTurn(
    target: MockTurnTarget,
    reason: TurnFailureReason,
    message: string,
    recovery?: Pick<TurnFailure, 'action' | 'resetsAt' | 'detail'>,
  ): void
  requestInteraction(target: MockTurnTarget, interaction: Interaction): void
  /** A live notice: the provider retrying, or compacting. Over at the turn's next event. */
  notice(target: MockTurnTarget, notice: MockNotice<TransientTurnNotice>): void
  /** A durable notice, placed in the turn where it lands. */
  recordNotice(target: MockTurnTarget, notice: MockNotice<DurableTurnNotice>): void
  /**
   * The provider takes the chat's steered messages into its running turn: each
   * becomes a user message of that turn and leaves the queue.
   */
  deliverSteering(target: ThreadTarget): void
  setConnection(patch: Partial<ConnectionState>): void
  /** A chat's catch-up started or ended, as a transport says. */
  setCatchingUp(threadId: string, catchingUp: boolean): void
  /**
   * Drop, rehydrate the active session from a `session.open` snapshot, and
   * mark the client connected again. Replayed resource IDs do not duplicate.
   */
  reconnect(): void
  /** Resolves once all scheduled streaming has drained. */
  settle(): Promise<void>
  /**
   * Another device trading a pairing token at `POST /pair`: the link is used
   * and a `paired` client joins the device list. Throws with the refusal's
   * reason in `details.reason`, as the environment would answer.
   */
  pairDevice(token: string, label?: string): AuthorizedClient
  /**
   * The scratchpad changed outside this client: an agent's edit, another
   * device, or an editor (the default). Heard by `onScratchpadChanged`.
   */
  editScratchpad(workspaceId: string, content: string, by?: ScratchpadAuthor): Scratchpad
}

const ALL_COMMANDS = Object.keys(WIRE_COMMANDS) as EnvironmentCommandName[]

/** Last path segment, for either separator; the whole path when there is none. */
const workspaceNameFromPath = (path: string) => {
  const trimmed = path.replace(/[\\/]+$/, '')
  return trimmed.split(/[\\/]/).filter(Boolean).pop() ?? trimmed
}

const wireCapabilities = (capabilities: ReadonlySet<EnvironmentCommandName>, uploads: boolean) => [
  ...[...capabilities].map((command) => WIRE_COMMANDS[command]),
  ...(uploads ? [UPLOAD_TICKET_COMMAND] : []),
]

const defaultIds = () => {
  let counter = 0
  return () => `mock-${++counter}`
}

/** A held session as the environment states it: the summary without the client's thread list. */
function withoutThreadIds<T extends { threadIds: readonly string[] }>(
  session: T,
): Omit<T, 'threadIds'> {
  return Object.fromEntries(Object.entries(session).filter(([key]) => key !== 'threadIds')) as Omit<
    T,
    'threadIds'
  >
}

const MOCK_AUTH_IDLE = {
  flowId: null,
  phase: 'idle',
  authorizationUrl: null,
  redirectKind: null,
  message: null,
  detail: null,
  deadline: null,
  ownedByYou: false,
} as const satisfies Omit<ProviderAuthState, 'providerId' | 'signedIn'>

export function createMockEnvironmentClient(
  options: MockEnvironmentClientOptions = {},
): MockEnvironmentClient {
  const nextId = options.nextId ?? defaultIds()
  const now = options.now ?? (() => new Date().toISOString())
  const chunkDelayMs = options.chunkDelayMs ?? 0
  const latencyMs = options.latencyMs ?? 0
  const artifacts: Record<string, Blob> = { ...options.seed?.artifacts }
  /** A draft's uploads, by artifact id, and the workspace each is held for. */
  const heldArtifacts = new Map<string, string>()
  const respond =
    options.respond === undefined
      ? (turn: MockTurnContext) => splitChunks(`You said: ${turn.text}`)
      : options.respond
  const capabilities = new Set(options.capabilities ?? ALL_COMMANDS)
  const uploads = options.uploads ?? capabilities.has('sendTurn')
  const environment: Environment = options.seed?.environment ?? {
    environmentId: 'mock-environment',
    name: 'Mock environment',
  }
  const store = createEnvironmentStore(
    options.restored ?? seedState(environment, options.seed, capabilities, uploads),
  )
  let settleTickets = 0
  const calls: MockCommandCall[] = []
  let openGeneration = 0
  /** What last overtook an open, as the wire client tracks it (§4.7.5). */
  let overtaker: { sessionId: string; done: Promise<void> } | null = null
  const overtaken = (sessionId: string): Promise<void> =>
    overtaker?.sessionId === sessionId
      ? overtaker.done
      : Promise.reject(
          new EnvironmentClientError('superseded', 'Another session was opened meanwhile.'),
        )
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const drains = new Set<() => void>()
  const pendingCommands = new Set<(error: EnvironmentClientError) => void>()
  let disposed = false

  const drainIfIdle = () => {
    if (timers.size !== 0) return
    for (const resolve of [...drains]) resolve()
    drains.clear()
  }

  const schedule = (fn: () => void, delayMs: number) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      try {
        fn()
      } finally {
        drainIfIdle()
      }
    }, delayMs)
    timers.add(timer)
    return timer
  }

  const settle = () =>
    new Promise<void>((resolve) => {
      if (timers.size === 0) resolve()
      else drains.add(resolve)
    })

  /**
   * What the environment writes before a turn's end (docs/sync-foundations.md
   * §4.3): one close event for every tool, thought and request of the turn
   * still open. The mock plays the server, so it closes them the same way.
   */
  const closeOpenChildren = (
    terminal: Extract<ProofEvent, { name: 'turn.completed' | 'turn.interrupted' | 'turn.failed' }>,
  ) => {
    const { turnId } = terminal.payload
    const thread = store.getState().threads[terminal.scope.threadId]
    if (!thread) return
    const scope = terminal.scope
    for (const tool of thread.tools) {
      if (tool.turnId !== turnId) continue
      if (tool.status && tool.status !== 'pending' && tool.status !== 'in_progress') continue
      emit({
        ...base(),
        name: 'tool.updated',
        scope,
        payload: { toolCallId: tool.toolCallId, turnId, status: 'cancelled' },
      })
    }
    for (const entry of thread.reasoning) {
      if (entry.turnId !== turnId || entry.phase === 'stop') continue
      emit({
        ...base(),
        name: 'message.reasoning',
        scope,
        payload: { messageId: entry.messageId, turnId, phase: 'stop' },
      })
    }
    const pending = thread.interactions.filter((item) => item.turnId === turnId)
    pending.forEach((item, index) => {
      emit({
        ...base(),
        name: 'interaction.cancelled',
        scope,
        payload: {
          turnId,
          response: {
            kind: item.interaction.kind,
            interactionId: item.interaction.interactionId,
            outcome: {
              outcome: 'cancelled',
              reason:
                terminal.name === 'turn.interrupted' &&
                terminal.payload.reason === 'server_restarted'
                  ? 'server_restarted'
                  : 'turn_ended',
            },
          } as InteractionResponse,
          turnState: index < pending.length - 1 ? 'waiting' : 'running',
        },
      })
    })
  }

  /** As the server does: a turn's next event ends its live notice. */
  const endLiveNotice = (event: ProofEvent) => {
    if (event.scope.type !== 'thread' || !('turnId' in event.payload)) return
    if (event.name === 'turn.notice' || event.name === 'turn.notice.cleared') return
    if (event.name === 'message.delta' && event.payload.role === 'user') return
    const { turnId } = event.payload
    const thread = store.getState().threads[event.scope.threadId]
    if (!thread?.liveNotices.some((notice) => notice.turnId === turnId)) return
    store.update((state) =>
      applyEvent(state, {
        type: 'event',
        eventId: nextId(),
        timestamp: now(),
        name: 'turn.notice.cleared',
        scope: event.scope as Extract<ProofEvent, { name: 'turn.notice.cleared' }>['scope'],
        payload: { turnId },
      }),
    )
  }

  const emit = (event: ProofEvent) => {
    const schema = ProofEventSchemas[event.name] as { parse(input: unknown): ProofEvent }
    const parsed = schema.parse(event)
    if (
      parsed.scope.type === 'thread' &&
      (parsed.name === 'turn.completed' ||
        parsed.name === 'turn.interrupted' ||
        parsed.name === 'turn.failed')
    ) {
      closeOpenChildren(parsed)
    }
    store.update((state) => applyEvent(state, parsed))
    endLiveNotice(parsed)
    // The mock plays the server as well as the client. Emit the authoritative
    // summary update explicitly; production reducers never derive it from history.
    if (
      parsed.scope.type === 'thread' &&
      (parsed.name === 'turn.started' ||
        parsed.name === 'turn.completed' ||
        parsed.name === 'turn.interrupted' ||
        parsed.name === 'turn.failed' ||
        parsed.name === 'interaction.requested' ||
        parsed.name === 'interaction.resolved' ||
        parsed.name === 'interaction.expired' ||
        parsed.name === 'interaction.cancelled')
    ) {
      const state = store.getState()
      const session = state.sessions[parsed.scope.sessionId]
      if (session) {
        const working = !!session.backgroundTasks?.length
        const threads = session.threadIds.map((id) => state.threads[id]!)
        const derived = deriveSessionStatus(threads)
        // Like the environment, a session with background work still running
        // rests at running rather than idle.
        const status = derived === 'idle' && working ? 'running' : derived
        // And says what it waits on (a question first, then the oldest
        // request) or that it runs for its background work alone.
        const pending = threads.flatMap((thread) => thread.interactions)
        const waitingOn =
          status === 'waiting'
            ? pending.some((entry) => entry.interaction.kind === 'question')
              ? 'question'
              : (pending[0]?.interaction.kind ?? null)
            : null
        const inBackground = status === 'running' && derived === 'idle'
        const activityChanged =
          (waitingOn ?? undefined) !== session.waitingOn || inBackground !== !!session.inBackground
        // Like the environment, a turn or a question brings a settled session back.
        const unsettle =
          !!session.settledAt &&
          (parsed.name === 'turn.started' || parsed.name === 'interaction.requested')
        // Only a completed turn leaves news, and only once nothing is left
        // running; any other ending or a new turn clears it.
        const doneAt =
          parsed.name === 'turn.completed' && !working
            ? parsed.timestamp
            : parsed.name === 'turn.completed'
              ? null
              : parsed.name === 'turn.started' ||
                  parsed.name === 'turn.interrupted' ||
                  parsed.name === 'turn.failed'
                ? null
                : undefined
        const doneChanged = doneAt !== undefined && doneAt !== (session.doneAt ?? null)
        // And what needs the user brings a cooking session back: a question,
        // a failure, or a turn done with nothing left running.
        const uncook =
          !!session.cookingAt &&
          (parsed.name === 'interaction.requested' ||
            parsed.name === 'turn.failed' ||
            (parsed.name === 'turn.completed' && !working))
        // Each of these events sets the status, so each moves the session's
        // place in the list; the environment announces every move (§4.7.1).
        const moved = parsed.timestamp !== session.updatedAt
        if (
          status !== session.status ||
          unsettle ||
          uncook ||
          doneChanged ||
          activityChanged ||
          moved
        ) {
          emit({
            ...base(),
            name: 'session.updated',
            scope: envScope(),
            payload: {
              sessionId: session.sessionId,
              status,
              updatedAt: parsed.timestamp,
              ...(waitingOn ? { waitingOn } : {}),
              ...(inBackground ? { inBackground } : {}),
              ...(unsettle ? { settledAt: null } : {}),
              ...(uncook ? { cookingAt: null } : {}),
              ...(doneChanged ? { doneAt } : {}),
            },
          })
          announceRecency(session.workspaceId)
        }
      }
    }
    // Last, once the session says the turn is over: the next one may start now.
    if (
      parsed.name === 'turn.completed' ||
      parsed.name === 'turn.interrupted' ||
      parsed.name === 'turn.failed'
    ) {
      afterTurnEnded(parsed)
    }
  }

  /**
   * As the environment does: a workspace's recency is its newest session's
   * time or its own last use, whichever is later, and announced when it moves.
   */
  const announceRecency = (workspaceId: string) => {
    const state = store.getState()
    const workspace = state.workspaces[workspaceId]
    if (!workspace) return
    const times = Object.values(state.sessions)
      .filter((session) => session.workspaceId === workspaceId)
      .map((session) => Date.parse(session.updatedAt))
    if (workspace.lastUsedAt) times.push(Date.parse(workspace.lastUsedAt))
    const lastActivityAt = times.length ? new Date(Math.max(...times)).toISOString() : null
    if (lastActivityAt === workspace.lastActivityAt) return
    emit({
      ...base(),
      name: 'workspace.updated',
      scope: envScope(),
      payload: { workspace: { ...workspace, lastActivityAt } },
    })
  }

  const envScope = () =>
    ({ type: 'environment', environmentId: environment.environmentId }) as const
  const threadScope = (target: ThreadTarget) =>
    ({
      type: 'thread',
      environmentId: environment.environmentId,
      sessionId: target.sessionId,
      threadId: target.threadId,
    }) as const

  const base = () => ({ type: 'event' as const, eventId: nextId(), timestamp: now() })

  const requireThread = (target: ThreadTarget) => {
    const thread = store.getState().threads[target.threadId]
    if (!thread || thread.thread.sessionId !== target.sessionId) {
      throw new EnvironmentClientError('not_found', 'Thread not found.')
    }
    return thread
  }

  // Each project's scratchpad, as the environment would hold the file.
  const scratchpads = new Map<string, Scratchpad>()
  const scratchpadListeners = new Set<(scratchpad: Scratchpad) => void>()
  /** A version that names the text, as the environment's hash does. */
  const scratchpadVersion = (content: string) => {
    let hash = 5381
    for (let i = 0; i < content.length; i += 1) hash = (hash * 33) ^ content.charCodeAt(i)
    return `v${(hash >>> 0).toString(16)}-${content.length}`
  }
  const scratchpadOf = (workspaceId: string): Scratchpad => {
    const workspace = store.getState().workspaces[workspaceId]
    if (!workspace) {
      throw new EnvironmentClientError('not_found', 'That project is not registered.')
    }
    if (workspace.kind === 'scratch') {
      throw new EnvironmentClientError('validation', 'No project has no scratchpad.')
    }
    return (
      scratchpads.get(workspaceId) ?? {
        workspaceId,
        exists: false,
        content: '',
        tooLarge: false,
        version: null,
        modifiedAt: null,
        lastEdit: null,
        shareWithAgents: true,
      }
    )
  }
  const writeScratchpad = (next: Scratchpad) => {
    const parsed = ScratchpadSchema.parse(next)
    scratchpads.set(parsed.workspaceId, parsed)
    for (const listener of [...scratchpadListeners]) listener(parsed)
    return parsed
  }
  const writeScratchpadText = (workspaceId: string, content: string, by: ScratchpadAuthor) => {
    const at = now()
    // Past the cap the environment sends no text, only that it is too large.
    const tooLarge = scratchpadBytes(content) > SCRATCHPAD_MAX_BYTES
    return writeScratchpad({
      ...scratchpadOf(workspaceId),
      exists: true,
      content: tooLarge ? '' : content,
      tooLarge,
      version: scratchpadVersion(content),
      modifiedAt: at,
      lastEdit: { by, at },
    })
  }

  const gate = (command: EnvironmentCommandName) => {
    if (disposed) throw new EnvironmentClientError('unavailable', 'Client is disposed.')
    if (!capabilities.has(command)) throw EnvironmentClientError.unsupported(command)
  }

  // The environment's folders, its own copy: a clone adds one.
  const mockFolders: Record<string, readonly string[]> = { ...options.seed?.folders }

  const registerMockWorkspace = (input: { path: string; name?: string }): Workspace => {
    const workspace: Workspace = {
      workspaceId: input.path,
      name: input.name ?? workspaceNameFromPath(input.path),
      path: input.path,
      lastUsedAt: null,
      lastActivityAt: null,
      capabilities: { git: false },
      exists: true,
    }
    emit({
      ...base(),
      name: 'workspace.updated',
      scope: envScope(),
      payload: { workspace },
    })
    return workspace
  }

  const run = <T>(command: EnvironmentCommandName, input: unknown, work: () => T) =>
    new Promise<T>((resolve, reject) => {
      calls.push({ command, input })
      try {
        gate(command)
      } catch (error) {
        reject(error)
        return
      }
      pendingCommands.add(reject)
      schedule(() => {
        pendingCommands.delete(reject)
        try {
          resolve(work())
        } catch (error) {
          reject(error)
        }
      }, latencyMs)
    })

  const streamAssistantText = (target: MockTurnTarget, text: string, messageId = nextId()) => {
    requireThread(target)
    emit({
      ...base(),
      name: 'message.delta',
      scope: threadScope(target),
      payload: {
        messageId,
        turnId: target.turnId,
        role: 'assistant',
        content: { type: 'text', text },
      },
    })
    return messageId
  }

  const scriptedReplies = new Map<string, ReturnType<typeof setTimeout>[]>()
  const cancelScript = (turnId: string) => {
    for (const timer of scriptedReplies.get(turnId) ?? []) {
      clearTimeout(timer)
      timers.delete(timer)
    }
    scriptedReplies.delete(turnId)
    drainIfIdle()
  }

  /** Cancel every scripted reply for turns that belong to the given threads. */
  const cancelScriptsForThreads = (threadIds: readonly string[]) => {
    const state = store.getState()
    for (const threadId of threadIds) {
      for (const turn of state.threads[threadId]?.turns ?? []) cancelScript(turn.turnId)
    }
  }

  const completeTurn = (target: MockTurnTarget) => {
    requireThread(target)
    cancelScript(target.turnId)
    emit({
      ...base(),
      name: 'turn.completed',
      scope: threadScope(target),
      payload: { turnId: target.turnId },
    })
  }

  const scriptReply = (turn: MockTurnContext, chunks: readonly string[]) => {
    const messageId = nextId()
    const pending: ReturnType<typeof setTimeout>[] = []
    chunks.forEach((chunk, index) => {
      pending.push(
        schedule(() => streamAssistantText(turn, chunk, messageId), chunkDelayMs * (index + 1)),
      )
    })
    pending.push(
      schedule(
        () => {
          scriptedReplies.delete(turn.turnId)
          const current = store.getState().threads[turn.threadId]
          const active = current?.turns.find((item) => item.turnId === turn.turnId)
          if (active?.state === 'running') completeTurn(turn)
        },
        chunkDelayMs * (chunks.length + 1),
      ),
    )
    scriptedReplies.set(turn.turnId, pending)
  }

  /** What each command id already started, keyed like the environment's own. */
  const startedCommands = new Map<string, TurnStart>()
  const commandKey = (target: ThreadTarget, commandId: string) => `${target.threadId}:${commandId}`

  const catalog = (options.seed?.providers ?? []).map((entry) =>
    ProviderCatalogEntrySchema.parse(entry),
  )
  /** The environment's side of the preferences; state only sees answered reads. */
  const preferences = new Map<string, WorkspaceComposerPreference>()
  let environmentSettings: EnvironmentSettings = {
    addProjectStartsIn: '',
    titleGeneration: { provider: 'codex', model: '' },
    ...options.seed?.environmentSettings,
  }
  // The device list, as the environment keeps it for admin holders.
  const seededAt = now()
  let authorizedClients: AuthorizedClient[] = [
    ...(options.seed?.authorizedClients ?? [
      {
        clientId: 'client-owner',
        label: 'Local owner',
        kind: 'owner',
        capabilities: ['read', 'operate', 'agent', 'terminal', 'admin'],
        createdAt: seededAt,
        lastSeenAt: seededAt,
        expiresAt: new Date(Date.parse(seededAt) + 30 * 86_400_000).toISOString(),
        connected: true,
      } satisfies AuthorizedClient,
    ]),
  ]
  let currentClientId =
    options.seed?.currentClientId ?? authorizedClients[0]?.clientId ?? 'client-owner'
  const clientListListeners = new Set<(list: AuthorizedClientList) => void>()
  const clientList = (): AuthorizedClientList => ({
    clients: authorizedClients.map((client) => ({ ...client })),
    currentClientId,
    omitted: 0,
  })
  let mockSignIns = 0
  /** A provider's held sign-in state, or idle for one that can be signed in. */
  const mockAuthState = (providerId: string): ProviderAuthState => {
    const entry = store.getState().providers[providerId]
    if (!entry?.signIn) throw new EnvironmentClientError('not_found', 'Provider not found.')
    return (
      store.getState().providerAuth?.[providerId] ?? {
        providerId,
        ...MOCK_AUTH_IDLE,
        signedIn: entry.health.auth === 'authenticated',
      }
    )
  }
  const putAuth = (next: ProviderAuthState) => {
    store.update((state) => applyProviderAuth(state, next))
    return next
  }
  /** What the environment's health says after a sign-in or sign-out. */
  const putAuthHealth = (providerId: string, signedIn: boolean) => {
    const entry = store.getState().providers[providerId]
    if (!entry) return
    store.update((state) =>
      applyProviderHealth(state, providerId, {
        ...entry.health,
        auth: signedIn ? 'authenticated' : 'unauthenticated',
        summary: signedIn ? 'ready' : 'error',
        available: signedIn,
      }),
    )
  }
  /** The environment's own checks, so a view cannot do here what it could not do there. */
  const requireAdmin = () => {
    const caller = authorizedClients.find((item) => item.clientId === currentClientId)
    if (!caller?.capabilities.includes('admin')) {
      throw new EnvironmentClientError(
        'capability_missing',
        'This command requires the admin capability.',
      )
    }
    return caller
  }
  const announceClients = () => {
    const list = clientList()
    for (const listener of [...clientListListeners]) listener(list)
  }
  // Pairing links, with the token each was created with; the environment
  // keeps only a hash, but the mock has nothing to protect.
  let pairingLinks: Array<{ link: PairingLink; token: string }> = [
    ...(options.seed?.pairingLinks ?? []),
  ]
  const pairingToken = () => {
    let token = ''
    for (let index = 0; index < PAIRING_TOKEN_LENGTH; index += 1) {
      token += PAIRING_TOKEN_ALPHABET[Math.floor(Math.random() * PAIRING_TOKEN_ALPHABET.length)]
    }
    return token
  }
  /** What a link's creator holds now; nothing once it was revoked or expired. */
  const creatorGrant = (link: PairingLink) => {
    const creator = authorizedClients.find((item) => item.clientId === link.createdByClientId)
    return creator && Date.parse(creator.expiresAt) > Date.parse(now())
      ? creator.capabilities
      : undefined
  }
  const linkStatus = (link: PairingLink): PairingLink => {
    if (link.status !== 'waiting') return link
    if (Date.parse(link.expiresAt) <= Date.parse(now())) return { ...link, status: 'expired' }
    return creatorGrant(link) ? link : { ...link, status: 'void' }
  }
  const refusePairing = (reason: PairingRejectionReason, message: string) =>
    new EnvironmentClientError(
      reason === 'already_authorized'
        ? 'conflict'
        : reason === 'grant_exceeds_link' || reason === 'malformed'
          ? 'validation'
          : 'auth',
      message,
      { reason },
    )
  /**
   * The waiting link a token opens and what redeeming it grants, or the
   * refusal the environment would give. The creator is checked again now: a
   * revoked creator's links are void, a narrowed one's narrow.
   */
  const waitingLink = (raw: string, capabilities?: readonly AccessCapability[]) => {
    const token = PairingTokenSchema.safeParse(raw)
    if (!token.success) throw refusePairing('malformed', 'Not a pairing token.')
    const entry = pairingLinks.find((item) => item.token === token.data)
    if (!entry || entry.link.status === 'revoked') {
      throw refusePairing('invalid', 'That pairing link is not valid.')
    }
    const link = linkStatus(entry.link)
    if (link.status === 'expired') throw refusePairing('expired', 'That pairing link expired.')
    if (link.status === 'used') throw refusePairing('used', 'That pairing link was already used.')
    if (link.status === 'void') {
      throw refusePairing('creator_revoked', 'The device that made this link no longer has access.')
    }
    if (capabilities?.some((capability) => !link.capabilities.includes(capability))) {
      throw refusePairing('grant_exceeds_link', 'That asks for more than the link offers.')
    }
    const asked = capabilities ?? link.capabilities
    const creator = creatorGrant(link) ?? []
    const grant = ACCESS_CAPABILITIES.filter(
      (capability) => asked.includes(capability) && creator.includes(capability),
    )
    if (!grant.includes('read')) {
      throw refusePairing('creator_revoked', 'The device that made this link no longer has access.')
    }
    return { entry, grant }
  }
  const consumeLink = (
    entry: { link: PairingLink; token: string },
    clientId: string,
  ): PairingLink => {
    const used: PairingLink = {
      ...entry.link,
      status: 'used',
      usedByClientId: clientId,
      usedAt: now(),
    }
    pairingLinks = pairingLinks.map((item) =>
      item === entry ? { link: used, token: item.token } : item,
    )
    return used
  }

  const liveClient = (clientId: string) => {
    const client = authorizedClients.find((item) => item.clientId === clientId)
    if (!client) throw new EnvironmentClientError('not_found', 'That client is not authorized.')
    return client
  }

  const preferenceKey = (target: ComposerPreferenceTarget) =>
    JSON.stringify([target.workspaceId, target.providerId])
  for (const [workspaceId, byProvider] of Object.entries(options.seed?.composerPreferences ?? {})) {
    for (const [providerId, preference] of Object.entries(byProvider)) {
      preferences.set(
        preferenceKey({ workspaceId, providerId }),
        WorkspaceComposerPreferenceSchema.parse(preference),
      )
    }
  }

  const parseComposerPayload = <N extends keyof typeof ComposerCommandSchemas>(
    name: N,
    payload: unknown,
  ) => {
    const parsed = ComposerCommandSchemas[name].safeParse({
      type: 'command',
      requestId: 'mock-composer',
      name,
      payload,
    })
    if (!parsed.success) throw new EnvironmentClientError('validation', `Invalid ${name} request.`)
  }

  const requireProvider = (providerId: string) => {
    if (!catalog.some((provider) => provider.id === providerId)) {
      throw new EnvironmentClientError('not_found', 'Provider not found.')
    }
  }

  /**
   * Merges like the environment: a patch, where an absent field keeps its
   * value. `known` is false when the client side could not have named the
   * pair, so the answer is returned but, as on the wire, not stored.
   */
  const preferenceRevisions = new Map<string, number>()
  const writePreference = (
    target: ComposerPreferenceTarget,
    patch: WorkspaceComposerPreference,
    known = true,
  ) => {
    const defined = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    )
    const key = preferenceKey(target)
    const next = { ...preferences.get(key), ...defined }
    preferences.set(key, next)
    // Each change counts, as the environment's projection does (§3.2).
    const revision = (preferenceRevisions.get(key) ?? 0) + 1
    preferenceRevisions.set(key, revision)
    if (known) store.update((state) => applyComposerPreference(state, target, next, revision))
    return next
  }
  // The environment snapshot carries every preference (docs/sync-foundations.md
  // §6.2): the mock's store holds the seeded ones from the start, as a
  // connected client does.
  for (const [key, preference] of preferences) {
    const [workspaceId, providerId] = JSON.parse(key) as [string, string]
    preferenceRevisions.set(key, 1)
    store.update((state) =>
      applyComposerPreference(state, { workspaceId, providerId }, preference, 1),
    )
  }

  /**
   * The environment always knows a session's provider; the client only does
   * once a session summary carried it.
   */
  const sessionPreferenceTarget = (sessionId: string) => {
    const session = store.getState().sessions[sessionId]
    if (!session) throw new EnvironmentClientError('not_found', 'Session not found.')
    return {
      target: { workspaceId: session.workspaceId, providerId: session.providerId },
      known: session.providerId !== undefined,
    }
  }

  /** A session setter changes that session alone, and says so as the environment would. */
  const writeSessionComposer = (sessionId: string, patch: SessionComposerState) => {
    emit({
      ...base(),
      name: 'session.composer.updated',
      scope: envScope(),
      payload: {
        sessionId,
        composer: { ...store.getState().sessions[sessionId]?.composer, ...patch },
      },
    })
  }

  /** What a user message says: its text, then the images it names. */
  const promptContent = (input: { text: string; artifactIds?: string[] }): Message['content'] => [
    ...(input.text ? [{ type: 'text' as const, text: input.text }] : []),
    ...[...new Set(input.artifactIds ?? [])].map((artifactId, index) => {
      const blob = artifacts[artifactId]
      if (!blob) {
        throw new EnvironmentClientError('not_found', 'Artifact not found in this session.')
      }
      return {
        type: 'artifact' as const,
        artifactId,
        mimeType: blob.type || 'application/octet-stream',
        name: `image-${index + 1}`,
        sizeBytes: blob.size,
      }
    }),
  ]

  const startTurn = (input: SendTurnInput & { commandId: string }) => {
    const replayed = startedCommands.get(commandKey(input, input.commandId))
    // A retry is answered from what the first send started, and changes nothing.
    if (replayed) return replayed
    const thread = requireThread(input)
    if (thread.turns.some((turn) => turn.state === 'running' || turn.state === 'waiting')) {
      throw new EnvironmentClientError('conflict', 'A turn is already in progress.')
    }
    const turn: Turn = {
      turnId: nextId(),
      threadId: input.threadId,
      state: 'running',
      startedAt: now(),
      ...(input.commandId ? { commandId: input.commandId } : {}),
    }
    const userMessage: Message = {
      messageId: nextId(),
      threadId: input.threadId,
      turnId: turn.turnId,
      role: 'user',
      content: promptContent(input),
    }
    const started: TurnStart = { turn, userMessage, commandId: input.commandId }
    startedCommands.set(commandKey(input, input.commandId), started)
    // The event settles the echo by its command id, as the environment's does.
    emit({ ...base(), name: 'turn.started', scope: threadScope(input), payload: started })
    const context: MockTurnContext = { ...input, turnId: turn.turnId }
    const chunks = respond ? respond(context) : null
    if (chunks) scriptReply(context, chunks)
    return started
  }

  // -------------------------------------------------------------------------
  // The chat queue, played as the environment plays it: a message sent while a
  // turn runs waits, and runs as the next turn when that turn completes or is
  // stopped. A failed turn pauses it until it is resumed. A steered message
  // waits as `steering` until the provider takes it into the running turn.
  // -------------------------------------------------------------------------

  /** Each chat's queue as the environment holds it; clients hear it whole. */
  const queues = new Map<string, ThreadQueue>()
  for (const [threadId, thread] of Object.entries(store.getState().threads)) {
    if (thread.queue.items.length > 0 || thread.queue.pausedBy) queues.set(threadId, thread.queue)
  }
  /** Ids of messages already sent: run as a turn, or taken into one. */
  const sentQueueItems = new Set<string>()
  const queueOf = (threadId: string): ThreadQueue =>
    queues.get(threadId) ?? { items: [], pausedBy: null }
  const writeQueue = (target: ThreadTarget, queue: ThreadQueue) => {
    queues.set(target.threadId, queue)
    emit({ ...base(), name: 'thread.queue.updated', scope: threadScope(target), payload: queue })
  }
  const activeTurnOf = (threadId: string) =>
    store
      .getState()
      .threads[threadId]?.turns.find((turn) => turn.state === 'running' || turn.state === 'waiting')
  const parseFollowUp = (name: 'queue.add' | 'turn.steer', payload: unknown) => {
    const parsed = ProofCommandSchemas[name].safeParse({
      type: 'command',
      requestId: 'mock-queue',
      name,
      payload,
    })
    if (!parsed.success) throw new EnvironmentClientError('validation', `Invalid ${name} request.`)
  }

  /**
   * Hold a message back, as the environment does, or start it at once in a
   * chat with nothing running and nothing waiting. A repeat of an id finds
   * the message where it is. Answers where the message now is.
   */
  const enqueue = (
    input: QueueMessageInput & { commandId: string },
    delivery: QueuedMessage['delivery'],
  ): QueuedMessage['delivery'] => {
    requireThread(input)
    const queue = queueOf(input.threadId)
    const held = queue.items.find((item) => item.queueItemId === input.commandId)
    if (held) return held.delivery
    if (sentQueueItems.has(input.commandId)) return 'queued'
    // Checked now, not when its turn comes: a message the turn could not run
    // is refused while the user still has it.
    promptContent(input)
    if (!activeTurnOf(input.threadId) && queue.items.length === 0 && !queue.pausedBy) {
      sentQueueItems.add(input.commandId)
      startTurn({
        sessionId: input.sessionId,
        threadId: input.threadId,
        text: input.text,
        commandId: input.commandId,
        ...(input.artifactIds?.length ? { artifactIds: input.artifactIds } : {}),
      })
      return 'queued'
    }
    if (queue.items.length >= THREAD_QUEUE_MAX) {
      throw new EnvironmentClientError(
        'conflict',
        `A chat holds up to ${THREAD_QUEUE_MAX} messages at a time.`,
      )
    }
    // The selection it runs with is the session's own as it was sent.
    const composer = store.getState().sessions[input.sessionId]?.composer
    const item: QueuedMessage = {
      queueItemId: input.commandId,
      text: input.text,
      ...(input.artifactIds?.length ? { artifactIds: [...input.artifactIds] } : {}),
      settings: {
        ...(composer?.modelId !== undefined ? { modelId: composer.modelId } : {}),
        ...(composer?.configValues !== undefined ? { configValues: composer.configValues } : {}),
      },
      delivery,
      createdAt: now(),
    }
    writeQueue(input, { ...queue, items: [...queue.items, item] })
    return delivery
  }

  /** The next message runs, when the queue drains and nothing else runs. */
  const drainQueue = (target: ThreadTarget) => {
    const queue = queueOf(target.threadId)
    const next = queue.items[0]
    if (!next || queue.pausedBy || activeTurnOf(target.threadId)) return
    writeQueue(target, { ...queue, items: queue.items.slice(1) })
    sentQueueItems.add(next.queueItemId)
    // It runs with what it was sent with, not with what the composer shows now.
    const composer = store.getState().sessions[target.sessionId]?.composer
    const { modelId, configValues } = next.settings
    if (
      (modelId !== undefined && modelId !== composer?.modelId) ||
      (configValues !== undefined &&
        JSON.stringify(configValues) !== JSON.stringify(composer?.configValues))
    ) {
      writeSessionComposer(target.sessionId, next.settings)
    }
    try {
      startTurn({
        ...target,
        text: next.text,
        commandId: next.queueItemId,
        ...(next.artifactIds?.length ? { artifactIds: next.artifactIds } : {}),
      })
    } catch {
      // It could not start: back at the front, and the queue waits for the user.
      sentQueueItems.delete(next.queueItemId)
      const after = queueOf(target.threadId)
      writeQueue(target, { items: [next, ...after.items], pausedBy: 'failure' })
    }
  }

  /**
   * A turn ended. A steered message the provider never took goes back to
   * waiting where it was; then a completed or stopped turn lets the queue
   * drain, and a failed or restart-cut one pauses it.
   */
  const afterTurnEnded = (
    event: Extract<ProofEvent, { name: 'turn.completed' | 'turn.interrupted' | 'turn.failed' }>,
  ) => {
    if (event.scope.type !== 'thread') return
    const target = { sessionId: event.scope.sessionId, threadId: event.scope.threadId }
    const queue = queues.get(target.threadId)
    if (!queue || queue.items.length === 0) return
    // Given back, a steered message runs ahead of those that were only queued.
    const items = [
      ...queue.items
        .filter((item) => item.delivery === 'steering')
        .map((item) => ({ ...item, delivery: 'queued' as const })),
      ...queue.items.filter((item) => item.delivery !== 'steering'),
    ]
    const pausedBy =
      event.name === 'turn.failed'
        ? 'failure'
        : event.name === 'turn.interrupted' && event.payload.reason === 'server_restarted'
          ? 'restart'
          : queue.pausedBy
    if (pausedBy !== queue.pausedBy || items.some((item, index) => item !== queue.items[index])) {
      writeQueue(target, { items, pausedBy })
    }
    drainQueue(target)
  }

  /** The provider takes every steered message of the chat into its running turn. */
  const deliverSteering = (target: ThreadTarget) => {
    const queue = queues.get(target.threadId)
    const steering = queue?.items.filter((item) => item.delivery === 'steering') ?? []
    const turn = activeTurnOf(target.threadId)
    if (!queue || steering.length === 0 || !turn) return
    for (const item of steering) {
      const messageId = nextId()
      for (const content of promptContent(item)) {
        emit({
          ...base(),
          name: 'message.delta',
          scope: threadScope(target),
          payload: { messageId, turnId: turn.turnId, role: 'user', content },
        })
      }
      sentQueueItems.add(item.queueItemId)
    }
    writeQueue(target, {
      ...queue,
      items: queue.items.filter((item) => item.delivery !== 'steering'),
    })
  }

  /** The environment's draft rows; a deleted one keeps its revision as a tombstone. */
  const draftRows = new Map<
    string,
    { draft: Draft | null; revision: number; sessionId: string | null; deletedRevision: number }
  >()
  const listDraftRows = () => {
    const drafts: Draft[] = []
    const tombstones: DraftTombstone[] = []
    for (const [draftId, row] of draftRows) {
      if (row.draft) drafts.push(row.draft)
      else if (row.sessionId) tombstones.push({ draftId, revision: row.revision })
    }
    const list = { drafts, tombstones }
    store.update((state) => applyDraftList(state, list))
    return list
  }
  const deleteDraftRow = (
    draftId: string,
    baseRevision?: number,
    ifRevision?: number,
  ): DraftTombstone => {
    const row = draftRows.get(draftId)
    if (row && !row.draft) return { draftId, revision: row.revision }
    if (row && baseRevision !== undefined && baseRevision < row.deletedRevision) {
      throw new EnvironmentClientError('conflict', DRAFT_DELETED_MESSAGE, {
        draftId,
        revision: row.deletedRevision,
      })
    }
    // A conditional delete of the draft as it was at exactly that revision.
    if (row && ifRevision !== undefined && row.revision !== ifRevision) {
      throw new EnvironmentClientError('conflict', DRAFT_CHANGED_MESSAGE, {
        draftId,
        revision: row.revision,
        changed: true,
      })
    }
    const sessionId = row?.sessionId ?? (store.getState().sessions[draftId] ? draftId : null)
    const tombstone = { draftId, revision: (row?.revision ?? 0) + 1 }
    draftRows.set(draftId, {
      draft: null,
      revision: tombstone.revision,
      sessionId,
      deletedRevision: tombstone.revision,
    })
    emit({
      ...base(),
      name: 'draft.deleted',
      scope: envScope(),
      payload: { ...tombstone, sessionId },
    })
    return tombstone
  }

  /**
   * Delete sessions as the environment does: every session under them too,
   * deepest first, each after a deletion of its draft.
   */
  const deleteSessionTree = (sessionIds: readonly string[]) => {
    const sessions = Object.values(store.getState().sessions)
    const depth = new Map<string, number>()
    const visit = (sessionId: string, at: number) => {
      if ((depth.get(sessionId) ?? -1) >= at) return
      depth.set(sessionId, at)
      for (const session of sessions) {
        if (session.parentSessionId === sessionId) visit(session.sessionId, at + 1)
      }
    }
    for (const sessionId of sessionIds) visit(sessionId, 0)
    const ordered = [...depth]
      .sort(([left, a], [right, b]) => b - a || left.localeCompare(right))
      .map(([sessionId]) => sessionId)
    cancelScriptsForThreads(
      ordered.flatMap((sessionId) => store.getState().sessions[sessionId]?.threadIds ?? []),
    )
    const workspaces = new Set<string>()
    for (const sessionId of ordered) {
      const workspaceId = store.getState().sessions[sessionId]?.workspaceId
      if (workspaceId) workspaces.add(workspaceId)
      if (draftRows.get(sessionId)?.draft) deleteDraftRow(sessionId)
      // The draft's row, tombstone included, goes with the session.
      draftRows.delete(sessionId)
      emit({ ...base(), name: 'session.deleted', scope: envScope(), payload: { sessionId } })
    }
    return workspaces
  }

  const commands: EnvironmentCommands = {
    getEnvironment: () =>
      run('getEnvironment', null, () => {
        store.update((state) => applyEnvironment(state, environment))
        return environment
      }),
    listWorkspaces: () =>
      run('listWorkspaces', null, () =>
        store.getState().workspaceOrder.map((id) => store.getState().workspaces[id]!),
      ),
    addWorkspace: (input) => run('addWorkspace', input, () => registerMockWorkspace(input)),
    createProjectFolder: (input) =>
      run('createProjectFolder', input, () => {
        const folders = mockFolders
        const home = options.seed?.home ?? Object.keys(folders)[0] ?? '/'
        const path = trimMockPath(
          input.path === '~'
            ? home
            : /^~[\\/]/.test(input.path)
              ? joinMockPath(home, input.path.slice(2))
              : input.path,
        )
        const parent = parentMockPath(path)
        const name = path.slice((parent ?? '').length).replace(/^[\\/]+/, '')
        const children = parent === null ? undefined : folders[parent]
        if (!children || !name) {
          throw new EnvironmentClientError('not_found', `No folder exists at ${parent ?? path}.`)
        }
        if (children.some((child) => child.toLowerCase() === name.toLowerCase())) {
          throw new EnvironmentClientError(
            'conflict',
            `${path} already exists. Add it as a folder instead, or pick another name.`,
          )
        }
        folders[parent!] = [...children, name]
        folders[path] = []
        return registerMockWorkspace({ path })
      }),
    cloneRepository: (input) =>
      run('cloneRepository', input, () => {
        const repository = parseGitHubRepository(input.url)
        if (!repository) {
          throw new EnvironmentClientError(
            'validation',
            'That is not a GitHub repository URL. Paste one like https://github.com/owner/repo.',
          )
        }
        const folders = mockFolders
        const home = options.seed?.home ?? Object.keys(folders)[0] ?? '/'
        const expand = (path: string) =>
          path === '~' ? home : /^~[\\/]/.test(path) ? joinMockPath(home, path.slice(2)) : path
        const startsIn = environmentSettings.addProjectStartsIn
        const start = startsIn && folders[trimMockPath(expand(startsIn))] ? startsIn : home
        const parent = trimMockPath(expand(input.parentPath ?? start))
        const children = folders[parent]
        if (!children)
          throw new EnvironmentClientError('not_found', `No folder exists at ${parent}.`)
        const destination = joinMockPath(parent, repository.repo)
        if (children.some((child) => child.toLowerCase() === repository.repo.toLowerCase())) {
          throw new EnvironmentClientError(
            'conflict',
            `${destination} already exists. Pick another folder to clone into, or add that one as a folder.`,
          )
        }
        // The clone is a new folder there from now on, as on a real machine.
        folders[parent] = [...children, repository.repo]
        folders[destination] = []
        return registerMockWorkspace({ path: destination })
      }),
    resolveWorkspaceIcon: (workspaceId) =>
      run('resolveWorkspaceIcon', workspaceId, () => {
        if (!store.getState().workspaces[workspaceId]) {
          throw new EnvironmentClientError('not_found', 'Workspace not found.')
        }
        return options.seed?.workspaceIcons?.[workspaceId] ?? null
      }),
    removeWorkspace: (workspaceId) =>
      run('removeWorkspace', workspaceId, () => {
        if (!store.getState().workspaces[workspaceId]) {
          throw new EnvironmentClientError('not_found', 'Workspace not found.')
        }
        // As the environment does: its sessions, its drafts detached, then itself.
        deleteSessionTree(
          Object.values(store.getState().sessions)
            .filter((session) => session.workspaceId === workspaceId)
            .map((session) => session.sessionId),
        )
        for (const [draftId, row] of draftRows) {
          const target = row.draft?.target
          if (!row.draft || target?.type !== 'new_session' || target.workspaceId !== workspaceId) {
            continue
          }
          const draft: Draft = {
            ...row.draft,
            target: { ...target, workspaceId: null },
            revision: row.revision + 1,
            updatedAt: now(),
            updatedByClientId: null,
          }
          draftRows.set(draftId, { ...row, draft, revision: draft.revision })
          emit({ ...base(), name: 'draft.saved', scope: envScope(), payload: { draft } })
        }
        emit({ ...base(), name: 'workspace.removed', scope: envScope(), payload: { workspaceId } })
      }),
    createSession: (input) =>
      run('createSession', input, () => {
        if (
          !ProofCommandSchemas['session.create'].safeParse({
            type: 'command',
            requestId: 'mock-create',
            name: 'session.create',
            payload: input,
          }).success ||
          input.environmentId !== environment.environmentId
        ) {
          throw new EnvironmentClientError('validation', 'Invalid session create request.')
        }
        const workspace = store.getState().workspaces[input.workspaceId]
        if (!workspace || !workspace.exists) {
          throw new EnvironmentClientError('not_found', 'Workspace not found.')
        }
        // Like the environment: a provider it does not run is refused. A mock
        // seeded with no catalog runs the providers this product ships.
        const runnable =
          catalog.length > 0 ? catalog.map((entry) => entry.id) : MOCK_RUNNABLE_PROVIDERS
        if (!runnable.includes(input.providerId)) {
          throw new EnvironmentClientError(
            'validation',
            'The workspace does not offer the requested provider.',
          )
        }
        // Checked before anything exists, as the environment does, so a stale
        // id leaves no session behind. A held image goes with the draft to
        // whichever project it is sent from.
        const artifactIds = [...new Set(input.artifactIds ?? [])]
        if (artifactIds.some((artifactId) => !heldArtifacts.has(artifactId))) {
          throw new EnvironmentClientError(
            'not_found',
            'These images are no longer available. Attach them again.',
          )
        }
        // Filed before the session exists, as the environment does, and kept
        // as the new session's own model and config: what the draft showed.
        const target = { workspaceId: input.workspaceId, providerId: input.providerId }
        const launched = input.preference
          ? writePreference(target, input.preference)
          : preferences.get(preferenceKey(target))
        if (input.sessionId !== undefined && store.getState().sessions[input.sessionId]) {
          throw new EnvironmentClientError('conflict', 'A session with this id already exists.')
        }
        if (input.draftId !== undefined && draftRows.get(input.draftId)?.sessionId) {
          throw new EnvironmentClientError(
            'validation',
            "A session's draft cannot start another session.",
          )
        }
        const session: Session = {
          sessionId: input.sessionId ?? nextId(),
          workspaceId: input.workspaceId,
          title: input.title ?? null,
        }
        const thread: Thread = { threadId: nextId(), sessionId: session.sessionId }
        const announcedAt = now()
        // Like the environment: the whole row (§4.7.2).
        emit({
          ...base(),
          name: 'session.created',
          scope: envScope(),
          payload: {
            session: {
              ...session,
              ...(input.title !== undefined ? { titleSource: 'fallback' as const } : {}),
              status: 'idle',
              providerId: input.providerId,
              updatedAt: announcedAt,
              settledAt: null,
              doneAt: null,
            },
          },
        })
        announceRecency(session.workspaceId)
        // Like the environment: the sent draft goes in the same write.
        if (input.draftId !== undefined) deleteDraftRow(input.draftId)
        emit({
          ...base(),
          name: 'thread.created',
          scope: {
            type: 'session',
            environmentId: environment.environmentId,
            sessionId: session.sessionId,
          },
          payload: { thread },
        })
        store.update((state) =>
          applySessionCreated(state, { session, thread, announcedAt }, input.providerId),
        )
        const firstTurn =
          input.firstMessage === undefined
            ? undefined
            : startTurn({
                sessionId: session.sessionId,
                threadId: thread.threadId,
                text: input.firstMessage,
                commandId: nextId(),
                ...(artifactIds.length > 0 ? { artifactIds } : {}),
              })
        // Claimed only once the first turn started: a launch that failed keeps
        // them held for the retry, as the environment hands them back.
        for (const artifactId of artifactIds) heldArtifacts.delete(artifactId)
        if (launched?.modelId !== undefined || launched?.configValues !== undefined) {
          writeSessionComposer(session.sessionId, {
            ...(launched.modelId !== undefined ? { modelId: launched.modelId } : {}),
            ...(launched.configValues !== undefined ? { configValues: launched.configValues } : {}),
          })
        }
        // The first turn runs in the picked mode; the session reports it.
        if (input.modeId !== undefined)
          writeSessionComposer(session.sessionId, { modeId: input.modeId })
        return { session, thread, ...(firstTurn ? { firstTurn } : {}) }
      }),
    openSession: (sessionId) => {
      const generation = ++openGeneration
      // On screen, loading, from the request on, as the wire client shows it.
      store.update((state) => applySessionOpening(state, sessionId))
      const done: Promise<void> = run('openSession', sessionId, (): void | Promise<void> => {
        // Like the wire client: an open overtaken by a newer open of the same
        // session follows it; by anything else, it is superseded.
        if (generation !== openGeneration) return overtaken(sessionId)
        const session = store.getState().sessions[sessionId]
        if (!session) throw new EnvironmentClientError('not_found', 'Session not found.')
        const workspace = store.getState().workspaces[session.workspaceId]
        const availability =
          workspace && (workspace.availability ?? (workspace.exists ? 'available' : 'missing'))
        if (availability && availability !== 'available') {
          const message =
            'The session folder is missing, moved, or inaccessible on this environment. Restore the original folder path or its permissions, then try again. Your session is still listed.'
          store.update((state) => ({
            ...applyActiveSession(state, sessionId),
            sessionOpenFailure: { sessionId, message, code: 'workspace_unavailable', availability },
          }))
          throw new EnvironmentClientError('workspace_unavailable', message, {
            workspaceId: session.workspaceId,
            availability,
          })
        }
        if (options.seed?.unrecoverableSessions?.includes(sessionId)) {
          const message =
            "This chat's history lives in the agent and can't be reopened. Delete it to remove it."
          store.update((state) => ({
            ...applyActiveSession(state, sessionId),
            sessionOpenFailure: { sessionId, message, code: 'session_unrecoverable' },
          }))
          throw new EnvironmentClientError('session_unrecoverable', message)
        }
        store.update((state) => {
          // The whole summary, as the environment states it.
          let next = applySessionOpen(state, {
            session: withoutThreadIds(session),
            threads: session.threadIds
              .map((threadId) => state.threads[threadId]?.thread)
              .filter((thread): thread is Thread => thread !== undefined),
          })
          for (const threadId of session.threadIds) {
            const thread = next.threads[threadId]
            if (!thread) continue
            // The mock's store already holds the whole thread.
            next = applyThreadHydration(next, threadId, 'ready')
          }
          return applyActiveSession(next, sessionId)
        })
      }).then(() => undefined)
      overtaker = { sessionId, done }
      return done
    },
    renameSession: (sessionId, title) =>
      run('renameSession', { sessionId, title }, () => {
        if (!store.getState().sessions[sessionId]) {
          throw new EnvironmentClientError('not_found', 'Session not found.')
        }
        emit({
          ...base(),
          name: 'session.updated',
          scope: envScope(),
          payload: { sessionId, title, titleSource: 'user' },
        })
      }),
    regenerateSessionTitle: (sessionId) =>
      run('regenerateSessionTitle', { sessionId }, () => {
        const session = store.getState().sessions[sessionId]
        if (!session) throw new EnvironmentClientError('not_found', 'Session not found.')
        emit({
          ...base(),
          name: 'session.updated',
          scope: envScope(),
          payload: {
            sessionId,
            title: `Regenerated ${session.title ?? 'session'}`,
            titleSource: 'generated',
          },
        })
      }),
    settleSession: async (sessionId, settled) => {
      // As the client does: the click shows at once (pending.settles).
      const ticket = ++settleTickets
      store.update((state) =>
        updateOverlay(state, 'settles', (entries) => ({
          ...entries,
          [sessionId]: { ticket, settled, inFlight: true, at: now() },
        })),
      )
      try {
        await run('settleSession', { sessionId, settled }, () => {
          const session = store.getState().sessions[sessionId]
          if (!session) throw new EnvironmentClientError('not_found', 'Session not found.')
          // Mirrors the environment: a live session would stay settled after it finishes.
          if (settled && (session.status === 'running' || session.status === 'waiting')) {
            throw new EnvironmentClientError('conflict', 'A live session cannot be settled.')
          }
          const settledAt = settled ? now() : null
          emit({
            ...base(),
            name: 'session.updated',
            scope: envScope(),
            payload: { sessionId, settledAt },
          })
        })
      } catch (error) {
        store.update((state) => dropOverlayEntry(state, 'settles', sessionId, ticket))
        throw error
      }
      store.update((state) => settleAnswered(state, sessionId, ticket))
    },
    pinSession: async (sessionId, pinned) => {
      // As the client does: the click shows at once (pending.pins).
      const ticket = ++settleTickets
      store.update((state) =>
        updateOverlay(state, 'pins', (entries) => ({
          ...entries,
          [sessionId]: { ticket, pinned, inFlight: true, at: now() },
        })),
      )
      try {
        await run('pinSession', { sessionId, pinned }, () => {
          if (!store.getState().sessions[sessionId]) {
            throw new EnvironmentClientError('not_found', 'Session not found.')
          }
          emit({
            ...base(),
            name: 'session.updated',
            scope: envScope(),
            payload: { sessionId, pinnedAt: pinned ? now() : null },
          })
        })
      } catch (error) {
        store.update((state) => dropOverlayEntry(state, 'pins', sessionId, ticket))
        throw error
      }
      store.update((state) => pinAnswered(state, sessionId, ticket))
    },
    cookSession: async (sessionId, cooking) => {
      // As the client does: the click shows at once (pending.cooks).
      const ticket = ++settleTickets
      store.update((state) =>
        updateOverlay(state, 'cooks', (entries) => ({
          ...entries,
          [sessionId]: { ticket, cooking, at: now() },
        })),
      )
      try {
        await run('cookSession', { sessionId, cooking }, () => {
          const session = store.getState().sessions[sessionId]
          if (!session) throw new EnvironmentClientError('not_found', 'Session not found.')
          if (
            cooking &&
            (session.status === 'waiting' || session.status === 'error' || session.doneAt)
          ) {
            throw new EnvironmentClientError(
              'conflict',
              'A session that needs you cannot be sent cooking.',
            )
          }
          emit({
            ...base(),
            name: 'session.updated',
            scope: envScope(),
            payload: { sessionId, cookingAt: cooking ? now() : null },
          })
        })
      } catch (error) {
        store.update((state) => dropOverlayEntry(state, 'cooks', sessionId, ticket))
        throw error
      }
      store.update((state) => cookAnswered(state, sessionId, ticket))
    },
    stopBackgroundTasks: (input) =>
      run('stopBackgroundTasks', input, () => {
        const session = store.getState().sessions[input.sessionId]
        if (!session) throw new EnvironmentClientError('not_found', 'Session not found.')
        const live = session.backgroundTasks ?? []
        const left = input.taskIds
          ? live.filter((task) => !input.taskIds!.includes(task.taskId))
          : []
        if (left.length === live.length) return
        emit({
          ...base(),
          name: 'session.updated',
          scope: envScope(),
          payload: {
            sessionId: input.sessionId,
            backgroundTasks: left,
            // Between turns the roster is all that holds a session at running.
            ...(left.length === 0 &&
            session.status === 'running' &&
            deriveSessionStatus(session.threadIds.map((id) => store.getState().threads[id]!)) ===
              'idle'
              ? { status: 'idle' as const, updatedAt: now() }
              : {}),
          },
        })
        announceRecency(session.workspaceId)
      }),
    stopSubagent: (input) =>
      run('stopSubagent', input, () => {
        const session = store.getState().sessions[input.sessionId]
        if (!session) throw new EnvironmentClientError('not_found', 'Session not found.')
        for (const threadId of session.threadIds) {
          const held = store.getState().threads[threadId]
          const subagent = held?.subagents?.find((item) => item.subagentId === input.subagentId)
          if (!held || !subagent) continue
          if (isSettledSubagentStatus(subagent.status)) return
          if (!subagent.stoppable) {
            throw new EnvironmentClientError('conflict', 'This subagent cannot be stopped.')
          }
          const at = now()
          // Settled: nothing it waits on or is doing any more.
          const stopped: Subagent = {
            ...subagent,
            status: 'cancelled',
            statusReason: 'Stopped by the user.',
            finishedAt: at,
            updatedAt: at,
          }
          delete stopped.waitingOn
          delete stopped.activity
          emit({
            ...base(),
            name: 'subagent.updated',
            scope: threadScope(held.thread),
            payload: { subagent: stopped },
          })
          return
        }
        throw new EnvironmentClientError('not_found', 'Subagent not found.')
      }),
    acknowledgeSession: (sessionId) =>
      run('acknowledgeSession', { sessionId }, () => {
        const session = store.getState().sessions[sessionId]
        if (!session) throw new EnvironmentClientError('not_found', 'Session not found.')
        if (!session.doneAt) return
        emit({
          ...base(),
          name: 'session.updated',
          scope: envScope(),
          payload: { sessionId, doneAt: null },
        })
      }),
    deleteSession: (sessionId) =>
      run('deleteSession', sessionId, () => {
        const session = store.getState().sessions[sessionId]
        if (!session) throw new EnvironmentClientError('not_found', 'Session not found.')
        // Deleting the newest session lowers its workspace's recency.
        for (const workspaceId of deleteSessionTree([sessionId])) announceRecency(workspaceId)
      }),
    sendTurn: (input) => {
      const commandId = input.commandId ?? nextId()
      const thread: Thread = { threadId: input.threadId, sessionId: input.sessionId }
      store.update((state) =>
        applyTurnSending(state, thread, {
          commandId,
          text: input.text,
          artifactIds: input.artifactIds,
        }),
      )
      // Recorded with the id it actually ran under, minted or not.
      const send = { ...input, commandId }
      return run('sendTurn', send, () => startTurn(send)).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        store.update((state) => applyTurnSendFailed(state, thread, commandId, message))
        throw error
      })
    },
    interruptTurn: (input) =>
      run('interruptTurn', input, () => {
        const thread = requireThread(input)
        const turn = thread.turns.find((item) => item.turnId === input.turnId)
        if (!turn || (turn.state !== 'running' && turn.state !== 'waiting')) {
          throw new EnvironmentClientError('conflict', 'Turn is not in progress.')
        }
        cancelScript(input.turnId)
        emit({
          ...base(),
          name: 'turn.interrupted',
          scope: threadScope(input),
          payload: { turnId: input.turnId, reason: 'user' },
        })
      }),
    queueMessage: (input) => {
      const send = { ...input, commandId: input.commandId ?? nextId() }
      return run('queueMessage', send, () => {
        parseFollowUp('queue.add', followUpPayload(send))
        enqueue(send, 'queued')
        return { queueItemId: send.commandId }
      })
    },
    removeQueuedMessage: (input) =>
      run('removeQueuedMessage', input, () => {
        requireThread(input)
        const queue = queueOf(input.threadId)
        const item = queue.items.find((each) => each.queueItemId === input.queueItemId)
        if (!item && sentQueueItems.has(input.queueItemId)) {
          throw new EnvironmentClientError('conflict', 'This message has already been sent.')
        }
        if (!item) throw new EnvironmentClientError('not_found', 'That message is not queued.')
        if (item.delivery === 'steering') {
          throw new EnvironmentClientError('conflict', 'This message is already with the agent.')
        }
        writeQueue(input, { ...queue, items: queue.items.filter((each) => each !== item) })
      }),
    resumeQueue: (input) =>
      run('resumeQueue', input, () => {
        requireThread(input)
        const queue = queueOf(input.threadId)
        if (queue.pausedBy) writeQueue(input, { ...queue, pausedBy: null })
        drainQueue(input)
      }),
    steerTurn: (input) => {
      const send = { ...input, commandId: input.commandId ?? nextId() }
      return run('steerTurn', send, () => {
        parseFollowUp('turn.steer', { ...followUpPayload(send), turnId: send.turnId })
        const session = store.getState().sessions[send.sessionId]
        const provider = catalog.find((entry) => entry.id === session?.providerId)
        // Steered only into the turn named, while it runs, by a provider that
        // can; otherwise it waits for its own turn, as the environment does.
        const steerable =
          provider?.capabilities.canSteer === true &&
          activeTurnOf(send.threadId)?.turnId === send.turnId
        const delivery = enqueue(send, steerable ? 'steering' : 'queued')
        if (delivery === 'steering' && !options.holdSteering) {
          schedule(() => deliverSteering(send), chunkDelayMs)
        }
        return { queueItemId: send.commandId, outcome: delivery }
      })
    },
    sendSteerNow: (input) =>
      run('sendSteerNow', input, () => {
        requireThread(input)
        const item = queueOf(input.threadId).items.find(
          (each) => each.queueItemId === input.queueItemId,
        )
        if (!item || item.delivery !== 'steering') {
          throw new EnvironmentClientError('conflict', 'This message is not waiting for the agent.')
        }
        // The environment stops the step and runs it next; here it simply arrives.
        deliverSteering(input)
      }),
    respondToInteraction: (input) =>
      run('respondToInteraction', input, () => {
        const thread = requireThread(input)
        const pending = thread.interactions.find(
          (item) => item.interaction.interactionId === input.response.interactionId,
        )
        if (!pending) throw new EnvironmentClientError('not_found', 'Interaction not found.')
        if (pending.interaction.kind !== input.response.kind) {
          throw new EnvironmentClientError('validation', 'Response kind does not match.')
        }
        emit({
          ...base(),
          name: 'interaction.resolved',
          scope: threadScope(input),
          payload: {
            turnId: pending.turnId,
            response: input.response as InteractionResponse,
            // Waiting while another request of the turn is still open.
            turnState: thread.interactions.some(
              (item) =>
                item.turnId === pending.turnId &&
                item.interaction.interactionId !== input.response.interactionId,
            )
              ? 'waiting'
              : 'running',
          },
        })
      }),
    getProviderCatalog: () =>
      run('getProviderCatalog', null, () => {
        store.update((state) => applyProviderCatalog(state, catalog))
        return catalog
      }),
    // The mock's providers never change health: a probe answers what is seeded.
    probeProvider: (input) =>
      run('probeProvider', input, () => {
        const entry = catalog.find((provider) => provider.id === input.providerId)
        if (!entry) throw new EnvironmentClientError('not_found', 'Provider not found.')
        if (!store.getState().workspaces[input.workspaceId]) {
          throw new EnvironmentClientError('not_found', 'Workspace not found.')
        }
        const provider = {
          id: entry.id,
          displayName: entry.displayName,
          capabilities: entry.capabilities,
          health: entry.health,
          limits: entry.limits,
        }
        store.update((state) => applyProviderProbe(state, provider))
        return provider
      }),
    // A sign-in that answers at once: the link is a stand-in, any code signs in.
    getProviderAuth: (providerId) =>
      run('getProviderAuth', { providerId }, () => {
        const held = mockAuthState(providerId)
        store.update((state) => applyProviderAuth(state, held))
        return held
      }),
    startProviderSignIn: (providerId) =>
      run('startProviderSignIn', { providerId }, () => {
        requireAdmin()
        const held = mockAuthState(providerId)
        if (held.phase === 'waiting_for_code' || held.phase === 'verifying') return held
        return putAuth({
          ...held,
          flowId: `mock-sign-in-${++mockSignIns}`,
          phase: 'waiting_for_code',
          authorizationUrl:
            'https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=mock',
          redirectKind: 'code',
          message:
            'Open the Google sign-in link, then paste the code from the Antigravity page here.',
          detail: null,
          ownedByYou: true,
        })
      }),
    submitProviderSignInCode: (input) =>
      run('submitProviderSignInCode', input, () => {
        requireAdmin()
        const held = mockAuthState(input.providerId)
        if (held.flowId !== input.flowId || held.phase !== 'waiting_for_code') {
          throw new EnvironmentClientError('not_found', 'This sign-in is no longer active here.')
        }
        if (/\s/.test(input.authorizationCode.trim())) {
          throw new EnvironmentClientError(
            'validation',
            "Paste the code from the Antigravity page, or that page's full address.",
          )
        }
        putAuthHealth(input.providerId, true)
        return putAuth({
          ...held,
          phase: 'signed_in',
          authorizationUrl: null,
          message: 'Signed in with Google.',
          signedIn: true,
        })
      }),
    cancelProviderSignIn: (input) =>
      run('cancelProviderSignIn', input, () => {
        requireAdmin()
        const held = mockAuthState(input.providerId)
        if (held.flowId !== input.flowId) {
          throw new EnvironmentClientError('not_found', 'This sign-in is no longer active here.')
        }
        return putAuth({
          ...held,
          phase: 'cancelled',
          authorizationUrl: null,
          message: 'Google sign-in was cancelled.',
        })
      }),
    signOutProvider: (providerId) =>
      run('signOutProvider', { providerId }, () => {
        requireAdmin()
        const held = mockAuthState(providerId)
        putAuthHealth(providerId, false)
        return putAuth({ ...held, ...MOCK_AUTH_IDLE, signedIn: false })
      }),
    // Seeded limits stand; a mock has no CLI to read them again.
    refreshProviderLimits: (input) =>
      run('refreshProviderLimits', input, () => {
        const entry = store.getState().providers[input.providerId]
        if (!entry) throw new EnvironmentClientError('not_found', 'Provider not found.')
        return entry.limits
      }),
    setComposerPreference: (input) =>
      run('setComposerPreference', input, () => {
        parseComposerPayload('composer.preferences.set', input)
        requireProvider(input.providerId)
        return writePreference(input, input.preference)
      }),
    setSessionModel: (input) =>
      run('setSessionModel', input, () => {
        parseComposerPayload('composer.model.set', input)
        const { target, known } = sessionPreferenceTarget(input.sessionId)
        writeSessionComposer(input.sessionId, { modelId: input.modelId })
        return writePreference(target, { modelId: input.modelId }, known)
      }),
    setSessionMode: (input) =>
      run('setSessionMode', input, () => {
        parseComposerPayload('composer.mode.set', input)
        const { target, known } = sessionPreferenceTarget(input.sessionId)
        writeSessionComposer(input.sessionId, { modeId: input.modeId })
        return writePreference(target, { modeId: input.modeId }, known)
      }),
    setSessionConfigOption: (input) =>
      run('setSessionConfigOption', input, () => {
        parseComposerPayload('composer.config_option.set', input)
        const { target, known } = sessionPreferenceTarget(input.sessionId)
        writeSessionComposer(input.sessionId, {
          configValues: {
            ...store.getState().sessions[input.sessionId]?.composer?.configValues,
            [input.configId]: input.value,
          },
        })
        const configValues = {
          ...preferences.get(preferenceKey(target))?.configValues,
          [input.configId]: input.value,
        }
        return writePreference(target, { configValues }, known)
      }),
    getPullRequest: (input) =>
      run('getPullRequest', input, () => {
        const summary = store
          .getState()
          .sessions[input.sessionId]?.pullRequests?.find(
            (item) => item.repository === input.repository && item.number === input.number,
          )
        if (!summary) {
          throw new EnvironmentClientError(
            'not_found',
            'That pull request is not linked to this session.',
          )
        }
        const detail = options.pullRequestDetail?.(summary) ?? {
          ...summary,
          body: '',
          author: null,
          headRef: null,
          baseRef: null,
          createdAt: null,
          mergedAt: null,
          closedAt: null,
          changedFiles: null,
          commits: null,
          reviewers: [],
          checkRuns: [],
        }
        store.update((state) => applyPullRequestDetail(state, detail))
        return detail
      }),
    listPullRequests: () =>
      run('listPullRequests', null, () => {
        const list = options.pullRequests?.list
        if (!list) throw new EnvironmentClientError('unavailable', 'No pull requests here.')
        return list()
      }),
    viewPullRequest: (input) =>
      run('viewPullRequest', input, () => {
        const view = options.pullRequests?.view
        if (!view) throw new EnvironmentClientError('not_found', 'No pull requests here.')
        return view(input)
      }),
    actOnPullRequest: (input) =>
      run('actOnPullRequest', input, () => {
        const act = options.pullRequests?.act
        if (!act) throw new EnvironmentClientError('not_found', 'No pull requests here.')
        return act(input)
      }),
    searchMessages: (query, limit) =>
      run('searchMessages', limit === undefined ? query : { query, limit }, () => [
        ...(options.searchMessages?.(query, limit ?? SEARCH_RESULTS_DEFAULT) ?? []),
      ]),
    browseFolders: (path, prefix) =>
      run('browseFolders', prefix === undefined ? path : { path, prefix }, () => {
        const folders = mockFolders
        const home = options.seed?.home ?? Object.keys(folders)[0] ?? '/'
        const expand = (input: string) =>
          input === '~' ? home : /^~[\\/]/.test(input) ? joinMockPath(home, input.slice(2)) : input
        // Like the environment: a start folder that has gone falls back home.
        const startsIn = environmentSettings.addProjectStartsIn
        const start = startsIn && folders[trimMockPath(expand(startsIn))] ? startsIn : home
        const folder = trimMockPath(expand(path ?? start))
        const children = folders[folder]?.filter(
          (name) => !prefix || name.toLowerCase().startsWith(prefix.toLowerCase()),
        )
        if (!children) {
          throw new EnvironmentClientError('not_found', `No folder exists at ${folder}.`)
        }
        return {
          path: folder,
          parentPath: parentMockPath(folder),
          entries: [...children]
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
            .map((name) => ({ name, path: joinMockPath(folder, name) })),
          omitted: 0,
          readable: true,
        }
      }),
    listDrafts: () => run('listDrafts', null, listDraftRows),
    saveDraft: (input) =>
      run('saveDraft', input, () => {
        const parsed = DraftCommandSchemas['draft.save'].shape.payload.safeParse(input)
        if (!parsed.success) throw new EnvironmentClientError('validation', 'Invalid draft.')
        const { draftId, baseRevision, target, content } = parsed.data
        if (target.type === 'session' && target.sessionId !== draftId) {
          throw new EnvironmentClientError('validation', "A session's draft is named by its id.")
        }
        const row = draftRows.get(draftId)
        if (row && baseRevision < row.deletedRevision) {
          throw new EnvironmentClientError('conflict', DRAFT_DELETED_MESSAGE, {
            draftId,
            revision: row.deletedRevision,
          })
        }
        const at = now()
        const draft: Draft = {
          draftId,
          target,
          content,
          revision: (row?.revision ?? 0) + 1,
          createdAt: row?.draft?.createdAt ?? at,
          updatedAt: at,
          updatedByClientId: null,
        }
        draftRows.set(draftId, {
          draft,
          revision: draft.revision,
          sessionId: target.type === 'session' ? target.sessionId : null,
          deletedRevision: row?.deletedRevision ?? 0,
        })
        emit({ ...base(), name: 'draft.saved', scope: envScope(), payload: { draft } })
        return draft
      }),
    deleteDraft: (input) =>
      run('deleteDraft', input, () =>
        deleteDraftRow(input.draftId, input.baseRevision, input.ifRevision),
      ),
    listAuthorizedClients: () =>
      run('listAuthorizedClients', null, () => {
        requireAdmin()
        return clientList()
      }),
    renameAuthorizedClient: (clientId, label) =>
      run('renameAuthorizedClient', { clientId, label }, () => {
        const caller = requireAdmin()
        if (liveClient(clientId).kind === 'owner' && caller.kind !== 'owner') {
          throw new EnvironmentClientError(
            'capability_missing',
            'Only the owner can rename itself.',
          )
        }
        const parsed = ClientLabelSchema.safeParse(label)
        if (!parsed.success) {
          throw new EnvironmentClientError('validation', parsed.error.issues[0]!.message)
        }
        const renamed = { ...liveClient(clientId), label: parsed.data }
        authorizedClients = authorizedClients.map((item) =>
          item.clientId === clientId ? renamed : item,
        )
        announceClients()
        return { ...renamed }
      }),
    revokeAuthorizedClient: (clientId) =>
      run('revokeAuthorizedClient', { clientId }, () => {
        requireAdmin()
        if (clientId === currentClientId) {
          throw new EnvironmentClientError('validation', 'A device cannot revoke itself.')
        }
        if (liveClient(clientId).kind === 'owner') {
          throw new EnvironmentClientError('validation', 'The owner cannot be revoked.')
        }
        authorizedClients = authorizedClients.filter((item) => item.clientId !== clientId)
        announceClients()
      }),
    revokeOtherAuthorizedClients: () =>
      run('revokeOtherAuthorizedClients', null, () => {
        requireAdmin()
        const revoked = authorizedClients
          .filter((item) => item.clientId !== currentClientId && item.kind !== 'owner')
          .map((item) => item.clientId)
        authorizedClients = authorizedClients.filter((item) => !revoked.includes(item.clientId))
        if (revoked.length > 0) announceClients()
        return revoked
      }),
    rotateOwnerCredential: () =>
      run('rotateOwnerCredential', null, () => {
        const previous = requireAdmin()
        if (previous.kind !== 'owner') {
          throw new EnvironmentClientError(
            'capability_missing',
            'Only the owner can rotate the owner credential.',
          )
        }
        const client: AuthorizedClient = {
          ...previous,
          clientId: nextId(),
          createdAt: now(),
          lastSeenAt: null,
          connected: false,
        }
        authorizedClients = authorizedClients.map((item) =>
          item.clientId === previous.clientId ? client : item,
        )
        currentClientId = client.clientId
        announceClients()
        return { client: { ...client }, credential: `omc1.${'m'.repeat(43)}` }
      }),
    createPairingLink: (input) =>
      run('createPairingLink', input, () => {
        const caller = requireAdmin()
        const missing = input.capabilities.find(
          (capability) => !caller.capabilities.includes(capability),
        )
        if (missing) {
          throw new EnvironmentClientError(
            'capability_missing',
            `This device cannot offer ${missing}.`,
          )
        }
        const createdAt = now()
        const link: PairingLink = {
          linkId: nextId(),
          label: input.label ?? null,
          capabilities: [...input.capabilities],
          createdByClientId: caller.clientId,
          createdAt,
          expiresAt: new Date(Date.parse(createdAt) + PAIRING_LINK_LIFETIME_MS).toISOString(),
          status: 'waiting',
          usedByClientId: null,
          usedAt: null,
        }
        const token = pairingToken()
        pairingLinks = [...pairingLinks, { link, token }]
        return { link: { ...link }, token }
      }),
    listPairingLinks: () =>
      run('listPairingLinks', null, () => {
        requireAdmin()
        return pairingLinks.map((item) => linkStatus(item.link))
      }),
    revokePairingLink: (linkId) =>
      run('revokePairingLink', { linkId }, () => {
        requireAdmin()
        const entry = pairingLinks.find((item) => item.link.linkId === linkId)
        if (!entry || linkStatus(entry.link).status !== 'waiting') {
          throw new EnvironmentClientError('not_found', 'That link is not waiting.')
        }
        pairingLinks = pairingLinks.map((item) =>
          item === entry ? { ...item, link: { ...item.link, status: 'revoked' } } : item,
        )
      }),
    redeemPairingLink: (input) =>
      run('redeemPairingLink', input, () => {
        const { entry, grant } = waitingLink(input.token, input.capabilities)
        const caller = liveClient(currentClientId)
        if (caller.kind !== 'paired') {
          throw refusePairing('already_authorized', 'This device is already authorized.')
        }
        const grantChanged =
          grant.length !== caller.capabilities.length ||
          grant.some((capability) => !caller.capabilities.includes(capability))
        consumeLink(entry, caller.clientId)
        authorizedClients = authorizedClients.map((item) =>
          item.clientId === caller.clientId ? { ...item, capabilities: grant } : item,
        )
        announceClients()
        return { clientId: caller.clientId, clientLabel: caller.label, grant, grantChanged }
      }),
    getScratchpad: (workspaceId) =>
      run('getScratchpad', { workspaceId }, () => scratchpadOf(workspaceId)),
    saveScratchpad: (input) =>
      run('saveScratchpad', input, () => {
        const current = scratchpadOf(input.workspaceId)
        if (scratchpadBytes(input.content) > SCRATCHPAD_MAX_BYTES) {
          throw new EnvironmentClientError('validation', 'The scratchpad is too large to save.')
        }
        if (current.version !== input.baseVersion || current.tooLarge) {
          return { outcome: 'conflict' as const, scratchpad: current }
        }
        if (!current.exists && input.content === '') {
          return { outcome: 'saved' as const, scratchpad: current }
        }
        return {
          outcome: 'saved' as const,
          scratchpad: writeScratchpadText(input.workspaceId, input.content, { kind: 'you' }),
        }
      }),
    setScratchpadSharing: (input) =>
      run('setScratchpadSharing', input, () =>
        writeScratchpad({
          ...scratchpadOf(input.workspaceId),
          shareWithAgents: input.shareWithAgents,
        }),
      ),
    getEnvironmentSettings: () =>
      run('getEnvironmentSettings', null, () => ({ ...environmentSettings })),
    setEnvironmentSettings: (patch) =>
      run('setEnvironmentSettings', patch, () => {
        environmentSettings = {
          ...environmentSettings,
          ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
        }
        return { ...environmentSettings }
      }),
    renameEnvironment: (label) =>
      run('renameEnvironment', { label }, () => {
        requireAdmin()
        const parsed = EnvironmentNameSchema.safeParse(label)
        if (!parsed.success) {
          throw new EnvironmentClientError(
            'validation',
            parsed.error.issues[0]?.message ?? 'Invalid rename.',
          )
        }
        const current = store.getState().environment ?? environment
        const renamed = { ...current, name: parsed.data }
        store.update((state) => applyEnvironment(state, renamed))
        return renamed
      }),
  }

  const drafts = createDraftSync({
    store,
    // Listing on connect is housekeeping, kept out of `calls` like the
    // handshake; the saves and deletes an edit causes are recorded.
    commands: { ...commands, listDrafts: async () => listDraftRows() },
    supported: () => capabilities.has('saveDraft'),
    debounceMs: options.draftSaveDebounceMs ?? latencyMs,
  })

  return {
    commands,
    drafts,
    calls,
    getState: store.getState,
    subscribe: store.subscribe,
    supports: (command) => capabilities.has(command),
    pairDevice(token, label) {
      const { entry, grant } = waitingLink(token)
      const createdAt = now()
      const client: AuthorizedClient = {
        clientId: nextId(),
        label: entry.link.label ?? label ?? 'Paired device',
        kind: 'paired',
        capabilities: grant,
        createdAt,
        lastSeenAt: null,
        expiresAt: new Date(Date.parse(createdAt) + 30 * 86_400_000).toISOString(),
        connected: false,
      }
      consumeLink(entry, client.clientId)
      authorizedClients = [...authorizedClients, client]
      announceClients()
      return { ...client }
    },
    onAuthorizedClientsChanged(listener) {
      clientListListeners.add(listener)
      return () => {
        clientListListeners.delete(listener)
      }
    },
    onScratchpadChanged(listener) {
      scratchpadListeners.add(listener)
      return () => {
        scratchpadListeners.delete(listener)
      }
    },
    editScratchpad: (workspaceId, content, by = { kind: 'external' }) =>
      writeScratchpadText(workspaceId, content, by),
    fetchToolOutput: async () => 'Output of the mock tool.',
    fetchArtifact: async (input) => {
      await new Promise<void>((resolve) => schedule(resolve, latencyMs))
      const blob = artifacts[input.artifactId]
      if (!blob) throw new EnvironmentClientError('not_found', 'Artifact not found.')
      return blob
    },
    artifactStreamUrl: async (input) => {
      await new Promise<void>((resolve) => schedule(resolve, latencyMs))
      const blob = artifacts[input.artifactId]
      if (!blob) throw new EnvironmentClientError('not_found', 'Artifact not found.')
      // An object URL stands in for the environment's media route.
      if (typeof URL.createObjectURL !== 'function') {
        throw new EnvironmentClientError('unavailable', 'The artifact cannot be streamed.')
      }
      return { url: URL.createObjectURL(blob), expiresAt: Date.now() + 60 * 60_000 }
    },
    uploadArtifact: async (input) => {
      await new Promise<void>((resolve) => schedule(resolve, latencyMs))
      if (!uploads) throw EnvironmentClientError.unsupported(UPLOAD_TICKET_COMMAND)
      // A draft's upload is held for its workspace until a create claims it.
      const workspaceId =
        input.sessionId !== undefined
          ? store.getState().sessions[input.sessionId]?.workspaceId
          : store.getState().workspaces[input.workspaceId!]?.workspaceId
      if (workspaceId === undefined) {
        throw new EnvironmentClientError(
          'not_found',
          input.sessionId !== undefined ? 'Session not found.' : 'Workspace not found.',
        )
      }
      const artifactId = nextId()
      artifacts[artifactId] = input.bytes
      if (input.sessionId === undefined) heldArtifacts.set(artifactId, workspaceId)
      return {
        artifactId,
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        workspaceId,
        name: input.name,
        mimeType: input.mimeType,
        sizeBytes: input.bytes.size,
      }
    },
    setActiveSession: (sessionId) => {
      openGeneration += 1
      overtaker = null
      store.update((state) => applyActiveSession(state, sessionId))
    },
    setActiveThread: (threadId) => store.update((state) => applyActiveThread(state, threadId)),
    connect: () =>
      store.update((state) =>
        applyConnection(state, {
          phase: 'connected',
          hasConnected: true,
          failure: null,
          capabilities: wireCapabilities(capabilities, uploads),
        }),
      ),
    disconnect: () =>
      store.update((state) => applyConnection(state, { phase: 'closed', failure: null })),
    dispose: () => {
      disposed = true
      drafts.dispose()
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      scriptedReplies.clear()
      const error = new EnvironmentClientError('unavailable', 'Client is disposed.')
      for (const reject of [...pendingCommands]) reject(error)
      pendingCommands.clear()
      for (const resolve of drains) resolve()
      drains.clear()
      store.update((state) => applyConnection(state, { phase: 'closed' }))
    },
    emit,
    streamAssistantText,
    completeTurn,
    interruptTurn: (target) => {
      requireThread(target)
      cancelScript(target.turnId)
      emit({
        ...base(),
        name: 'turn.interrupted',
        scope: threadScope(target),
        payload: { turnId: target.turnId, reason: 'user' },
      })
    },
    failTurn: (target, reason, message, recovery = {}) => {
      requireThread(target)
      cancelScript(target.turnId)
      emit({
        ...base(),
        name: 'turn.failed',
        scope: threadScope(target),
        payload: { turnId: target.turnId, reason, message, ...recovery },
      })
    },
    requestInteraction: (target, interaction) => {
      requireThread(target)
      emit({
        ...base(),
        name: 'interaction.requested',
        scope: threadScope(target),
        payload: { turnId: target.turnId, interaction, turnState: 'waiting' },
      })
    },
    notice: (target, notice) => {
      requireThread(target)
      emit({
        ...base(),
        name: 'turn.notice',
        scope: threadScope(target),
        payload: { noticeId: nextId(), ...notice, turnId: target.turnId },
      })
    },
    recordNotice: (target, notice) => {
      requireThread(target)
      emit({
        ...base(),
        name: 'turn.notice.recorded',
        scope: threadScope(target),
        payload: { noticeId: nextId(), ...notice, turnId: target.turnId },
      })
    },
    deliverSteering: (target) => {
      requireThread(target)
      deliverSteering(target)
    },
    setConnection: (patch) => store.update((state) => applyConnection(state, patch)),
    setCatchingUp: (threadId, catchingUp) =>
      store.update((state) => applyCatchingUp(state, threadId, catchingUp)),
    reconnect: () => {
      if (disposed) return
      store.update((state) =>
        applyConnection(state, { phase: 'reconnecting', hasConnected: true, failure: null }),
      )
      const state = store.getState()
      const sessionId = state.activeSessionId
      const summary = sessionId ? state.sessions[sessionId] : undefined
      if (summary) {
        const threadStates = summary.threadIds
          .map((id) => state.threads[id])
          .filter((thread): thread is NonNullable<typeof thread> => thread !== undefined)
        store.update((current) => {
          // The whole summary, as the environment states it.
          let next = applySessionOpen(current, {
            session: withoutThreadIds(summary),
            threads: threadStates.map((item) => item.thread),
          })
          for (const item of threadStates) {
            next = applyThreadHydration(next, item.thread.threadId, 'ready')
          }
          return applyActiveSession(next, sessionId)
        })
      }
      store.update((current) =>
        applyConnection(current, {
          phase: 'connected',
          hasConnected: true,
          failure: null,
          capabilities: wireCapabilities(capabilities, uploads),
        }),
      )
    },
    settle,
  }
}

function seedState(
  environment: Environment,
  seed: MockSeed | undefined,
  capabilities: ReadonlySet<EnvironmentCommandName>,
  uploads: boolean,
): EnvironmentState {
  let state = applyEnvironment(createInitialState(), environment)
  state = applyConnection(state, {
    phase: 'connected',
    hasConnected: true,
    capabilities: wireCapabilities(capabilities, uploads),
  })
  state = applyWorkspaceList(state, seed?.workspaces ?? [])
  if (capabilities.has('getProviderCatalog')) {
    state = applyProviderCatalog(
      state,
      (seed?.providers ?? []).map((entry) => ProviderCatalogEntrySchema.parse(entry)),
    )
  }
  for (const [index, entry] of (seed?.sessions ?? []).entries()) {
    const threads = entry.threads ?? [
      { threadId: `${entry.session.sessionId}-thread`, sessionId: entry.session.sessionId },
    ]
    // A seed is what the environment already holds: listed as a fresh load
    // would list it, with no recency of its own.
    state = applySessionOpen(state, {
      session: {
        ...entry.session,
        status: entry.status ?? 'idle',
        providerId: entry.providerId ?? 'opencode',
        ...(entry.subagent ? { subagent: entry.subagent } : {}),
        ...(entry.pullRequests ? { pullRequests: entry.pullRequests } : {}),
        updatedAt: entry.updatedAt ?? new Date(1_700_000_000_000 + index * 1_000).toISOString(),
      },
      threads,
    })
    for (const thread of threads) {
      state = {
        ...state,
        threads: {
          ...state.threads,
          [thread.threadId]: {
            ...createThreadState(thread, 'ready'),
            turns: (entry.turns ?? []).filter((turn) => turn.threadId === thread.threadId),
            messages: (entry.messages ?? []).filter(
              (message) => message.threadId === thread.threadId,
            ),
            ...(entry.queues?.[thread.threadId] ? { queue: entry.queues[thread.threadId]! } : {}),
            ...(entry.subagents?.[thread.threadId]
              ? { subagents: entry.subagents[thread.threadId]! }
              : {}),
          },
        },
      }
    }
  }
  for (const session of Object.values(state.sessions)) {
    const threads = session.threadIds.map((id) => state.threads[id]!)
    const status =
      seed?.sessions?.find((entry) => entry.session.sessionId === session.sessionId)?.status ??
      deriveSessionStatus(threads)
    if (status !== session.status) {
      state = {
        ...state,
        sessions: { ...state.sessions, [session.sessionId]: { ...session, status } },
      }
    }
  }
  if (seed?.activeSessionId) state = applyActiveSession(state, seed.activeSessionId)
  return state
}

/** A queued or steered message as `queue.add` and `turn.steer` name it. */
const followUpPayload = (input: QueueMessageInput & { commandId: string }) => ({
  sessionId: input.sessionId,
  threadId: input.threadId,
  text: input.text,
  commandId: input.commandId,
  ...(input.artifactIds?.length ? { artifactIds: input.artifactIds } : {}),
})

/** The providers an environment of this product can run, for a mock seeded with no catalog. */
const MOCK_RUNNABLE_PROVIDERS: readonly string[] = [
  'opencode',
  'cursor',
  'claude',
  'codex',
  'antigravity',
]

/** Every effort level Codex's frontier models accept, cheapest first. */
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh']

/**
 * Codex as a signed-in environment reports it after its probe: the catalog
 * `model/list` returned, each model with its own efforts and image support,
 * and no session run yet. Capabilities are as the runtime registers Codex
 * today: off until the change that delivers each one.
 */
export const MOCK_CODEX_PROVIDER: ProviderCatalogEntry = {
  id: 'codex',
  displayName: 'Codex',
  capabilities: {
    canSetModel: false,
    canSetMode: false,
    canSetConfigOption: false,
    canDeleteSession: false,
    canLoadSession: false,
    canListSessions: false,
    canCancelPrompt: false,
    canSteer: false,
    supportsPlans: false,
    supportsAvailableCommands: false,
    supportsUsage: false,
    supportsPermissionRequests: false,
    supportsAuthentication: false,
    supportsThoughtStreaming: false,
    supportsSubtasks: false,
    supportsExtensions: false,
    supportsQuestions: false,
  },
  health: {
    summary: 'ready',
    available: true,
    refreshing: false,
    install: 'installed',
    auth: 'authenticated',
    runtime: { state: 'never_started', liveProcesses: 0, activeTurns: 0 },
    // Checked as the module loads, so it reads as a fresh probe rather than a stale one.
    lastProbe: { outcome: 'ok', at: new Date().toISOString(), durationMs: 1_840 },
    update: 'current',
  },
  limits: { supported: false, reading: null, refreshing: false, lastRefresh: null },
  profile: {
    providerId: 'codex',
    agentInfo: { name: 'Codex', version: '0.170.0' },
    availableModels: [
      {
        modelId: 'gpt-6.2-sol',
        name: 'gpt-6.2-sol',
        description: 'Latest frontier agentic coding model.',
        effortLevels: CODEX_EFFORTS,
        supportsImageInput: true,
      },
      {
        modelId: 'gpt-6-luna',
        name: 'gpt-6-luna',
        description: 'Smaller and faster, for quick everyday edits.',
        effortLevels: CODEX_EFFORTS,
        supportsImageInput: true,
      },
    ],
    defaultModelId: 'gpt-6.2-sol',
    updatedAt: 1_700_000_000_000,
  },
}

function splitChunks(text: string, size = 12): string[] {
  const chunks: string[] = []
  for (let index = 0; index < text.length; index += size) {
    chunks.push(text.slice(index, index + size))
  }
  return chunks.length ? chunks : ['']
}

/** A mock path's separator: backslash when the path already uses one. */
const mockSeparator = (path: string) => (path.includes('\\') ? '\\' : '/')

/** Drop a trailing separator, except the one a root needs (`/`, `C:\`). */
function trimMockPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  if (trimmed === '') return '/'
  return /^[a-z]:$/i.test(trimmed) ? `${trimmed}\\` : trimmed
}

function joinMockPath(parent: string, name: string): string {
  const separator = mockSeparator(parent)
  return /[\\/]$/.test(parent) ? `${parent}${name}` : `${parent}${separator}${name}`
}

function parentMockPath(path: string): string | null {
  const cut = path.replace(/[\\/]+$/, '').search(/[\\/][^\\/]*$/)
  if (cut === -1) return null
  const parent = trimMockPath(path.slice(0, cut + 1))
  return parent === path ? null : parent
}
