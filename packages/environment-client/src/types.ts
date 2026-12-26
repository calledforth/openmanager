import type {
  AccessCapability,
  AuthorizedClient,
  AuthorizedClientList,
  BackgroundTask,
  ComposerListing,
  Cursor,
  Draft,
  DraftContent,
  DurableTurnNotice,
  DraftList,
  DraftDeleteInput,
  DraftSaveInput,
  DraftTarget,
  DraftTombstone,
  Environment,
  EnvironmentSettings,
  EnvironmentSettingsPatch,
  ErrorCode,
  FilesystemListing,
  InteractionKind,
  MessageSearchHit,
  InteractionResponse,
  Message,
  PairingLink,
  PairingRedeemResponse,
  ProviderBootstrap,
  ProviderAuthState,
  ProviderLimits,
  ProviderCatalogEntry,
  PullRequestAction,
  PullRequestDetail,
  PullRequestListItem,
  PullRequestListResult,
  PullRequestMergeMethod,
  PullRequestSummary,
  PullRequestThread,
  PullRequestView,
  PullRequestViewResult,
  QueuedMessage,
  Scratchpad,
  ScratchpadSaveResult,
  Session,
  SessionComposerState,
  SessionStatus,
  SessionSubagent,
  SessionTitleSource,
  Subagent,
  SubagentStatus,
  Thread,
  ThreadQueue,
  ThreadQueuePause,
  TransientTurnNotice,
  Turn,
  UploadResult,
  Workspace,
  WorkspaceComposerPreference,
} from '@openmanager/protocol'
import type {
  ActivityRef,
  ReasoningEntry,
  ToolState,
  PendingInteraction,
} from '@agentpack/view/protocol'
export type {
  ActivityRef,
  ReasoningEntry,
  ToolState,
  PendingInteraction,
} from '@agentpack/view/protocol'

export type {
  AuthorizedClient,
  AuthorizedClientList,
  BackgroundTask,
  EnvironmentSettings,
  PairingLink,
  PairingRedeemResponse,
  EnvironmentSettingsPatch,
  FilesystemListing,
  MessageSearchHit,
  ProviderCatalogEntry,
  PullRequestAction,
  PullRequestDetail,
  PullRequestListItem,
  PullRequestListResult,
  PullRequestMergeMethod,
  PullRequestSummary,
  PullRequestThread,
  PullRequestView,
  PullRequestViewResult,
  QueuedMessage,
  Scratchpad,
  ScratchpadSaveResult,
  SessionComposerState,
  SessionStatus,
  SessionSubagent,
  Subagent,
  SubagentStatus,
  ThreadQueue,
  ThreadQueuePause,
  WorkspaceComposerPreference,
}

/** Protocol summary plus the thread IDs this client has already learned. */
export interface SessionSummary extends Session {
  /** Absent until the environment has named the session; see docs/session-titles.md. */
  titleSource?: SessionTitleSource
  status: SessionStatus
  /** Every source names it: `session.created`, listings, snapshots and `session.open`. */
  providerId: string
  updatedAt: string
  /** When the user settled the session; null or absent while it is active. */
  settledAt?: string | null
  /** When the user pinned the session; null or absent while it is not pinned. */
  pinnedAt?: string | null
  /**
   * When the user sent the session cooking; null or absent while it is not.
   * The environment clears it when the session needs the user.
   */
  cookingAt?: string | null
  /**
   * When the last turn completed, while nobody has opened the session since.
   * Null or absent means there is nothing unseen.
   */
  doneAt?: string | null
  /**
   * Work the session still has running in the background, between turns as
   * well as during one. Absent when there is none.
   */
  backgroundTasks?: BackgroundTask[]
  /** What a `waiting` session is waiting on. Absent otherwise, and on older environments. */
  waitingOn?: InteractionKind
  /** A `running` session with no turn in flight, kept going by background work alone. */
  inBackground?: true
  /**
   * The session's own model, mode and config selection, kept current by
   * `session.composer.updated`. Absent until the environment reports one.
   */
  composer?: SessionComposerState
  /**
   * Pull requests linked to the session, oldest link first, as the
   * environment last stated them (snapshots and `session.updated`). Absent
   * when there are none.
   */
  pullRequests?: PullRequestSummary[]
  /**
   * Present on a child session that holds a subagent's work: which subagent,
   * where it came from, and whether a person can prompt it. Kept from
   * `session.created` and snapshots; `session.updated` never states it.
   */
  subagent?: SessionSubagent
  threadIds: string[]
}

/**
 * A user message echoed locally the moment it was sent, before the
 * environment confirmed it. Keyed by the command id the send carries, so the
 * response, the `turn.started` event and a retry all resolve the same row.
 */
export interface OutboxEntry {
  commandId: string
  text: string
  /** Uploaded artifacts the send names, so a retry carries them again. */
  artifactIds?: string[]
  /** `held`: on this device only, waiting for the chat to catch up (`waited`). */
  status: 'held' | 'pending' | 'failed'
  /** Why the send failed. Set only while `status` is `failed`. */
  error?: string
  /**
   * It was held for a catch-up. The row shows it is waiting until the
   * environment takes it, and a reload keeps it: the user has seen this
   * message go, and the composer has let it go.
   */
  waited?: true
}

export interface HeldComposerListing {
  listing: ComposerListing
  /** When it last changed, so a workspace with none can borrow the newest. */
  updatedAt: string
}

/**
 * What the provider is doing about a hiccup in a turn right now: retrying a
 * request, or compacting the conversation. Never stored; a thread keeps the
 * latest one per turn until the server says it is over.
 */
export type TurnNotice = TransientTurnNotice

/**
 * `idle` means we only know the thread exists (its scope produced an event
 * before anybody opened it). `ready` means a snapshot or session.history page
 * has replaced the thread state wholesale, so message history is trustworthy.
 */
export type HydrationState = 'idle' | 'loading' | 'ready' | 'failed'

export interface ThreadState {
  thread: Thread
  turns: Turn[]
  messages: Message[]
  reasoning: ReasoningEntry[]
  tools: ToolState[]
  /** Durable notices, placed in `order`; see `ProtocolThreadView.notices`. */
  notices: DurableTurnNotice[]
  /** Messages, reasoning, tools and notices in arrival order; see `ProtocolThreadView.order`. */
  order: ActivityRef[]
  interactions: PendingInteraction[]
  /** What the provider offers this chat. It arrives with the chat. */
  listing: ComposerListing
  /**
   * The messages the chat holds back while a turn runs, as the environment
   * last stated them (`thread.queue.updated`, the thread snapshot). Server
   * state: replaced whole, never edited here. Read it through
   * `selectThreadQueue`, which also covers a copy cached before it existed.
   */
  queue: ThreadQueue
  /**
   * Where this copy stands in the thread's stream: it holds every record up
   * to this cursor and no others. Written in the same store update as what
   * it describes, and gone with the thread, so the two cannot separate.
   * Absent while the client has nothing it can resume from.
   */
  cursor?: Cursor
  /** The live notice of each turn that has one, at most one per turn. */
  liveNotices: TurnNotice[]
  /** Sends still waiting on the environment, oldest first, newest last. */
  outbox: OutboxEntry[]
  /**
   * The user messages that took the place of this client's own echoes: the
   * command id each echo was keyed by, by the id of the message the
   * environment recorded for it. A view uses it to keep showing a sent
   * message as the row it already had, not as a new one. Client-side only and
   * for this page's lifetime; absent from state that predates it.
   */
  confirmedEchoes?: Readonly<Record<string, string>>
  /**
   * The queued messages that were steered into a turn, in queue order: shown
   * in the conversation, not with the queue, from the moment the environment
   * holds one for the agent until it runs, including after the agent gave it
   * back to run next. Derived from what the environment stated
   * (`thread.queue.updated`, the thread snapshot); client-side only, and
   * absent when there are none.
   */
  steeredQueueIds?: readonly string[]
  /**
   * The subagents this thread's agent started, each as `subagent.updated` or
   * the thread snapshot last stated it (the newest `updatedAt` wins), oldest
   * start first. Server state, replaced per record; absent from state that
   * predates subagents. Read it through `selectThreadSubagents`.
   */
  subagents?: readonly Subagent[]
  hydration: HydrationState
}

export type ConnectionPhase = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed'

export interface ConnectionFailure {
  code: ErrorCode
  message: string
  /**
   * The environment closed the socket because it was shutting down. Set only
   * on the failure that close caused; the redials after it say nothing new.
   */
  serverStopped?: true
  /**
   * What answered closed the socket with the revocation code
   * (`CLIENT_REVOKED_CLOSE_CODE`), refusing this client's credential. Only on
   * that close, never on any other `auth` failure.
   *
   * - `revoked`: it had accepted the credential and then revoked it. Only the
   *   environment that issued a credential knows it, so this is that
   *   environment: the credential will never work again.
   * - `unknown`: it does not know the credential. Either the environment
   *   revoked it while this client was away, or the address now leads to a
   *   different environment, which knows no credential of this one's. A host
   *   that would forget the credential asks the address which environment it
   *   is first.
   */
  credentialRefusal?: CredentialRefusal
}

export type CredentialRefusal = 'revoked' | 'unknown'

export interface ConnectionState {
  phase: ConnectionPhase
  /** True once any handshake succeeded, so a later drop reads as "reconnecting". */
  hasConnected: boolean
  failure: ConnectionFailure | null
  /** Command names advertised by the environment; empty until the handshake lands. */
  capabilities: readonly string[]
  /** Failed connection attempts since the last successful handshake. */
  attempt: number
  /**
   * The client has stopped retrying on its own: a terminal failure (auth,
   * protocol, capability) or an exhausted `maxAttempts`. Only `connect()`
   * brings it back. See `docs/connection-retry.md`.
   */
  retriesExhausted: boolean
  /**
   * False from a handshake until the environment's own catch-up has landed:
   * what the sessions say until then may be from before this connection, and
   * the catch-up can move many of them in one update. Hosts that keep no copy
   * across connections leave it unset.
   */
  caughtUp?: boolean
}

/** Normalized, immutable. Every update produces a new root object. */
export type { PendingOverlay } from './overlay'

export interface EnvironmentState {
  environment: Environment | null
  workspaces: Record<string, Workspace>
  workspaceOrder: string[]
  sessions: Record<string, SessionSummary>
  sessionOrder: string[]
  threads: Record<string, ThreadState>
  /**
   * Providers and their health, seeded by the handshake and kept current by
   * `provider_health_changed`. The composer profile (models, modes, defaults)
   * is absent on an entry until `getProviderCatalog` has read it.
   */
  providers: Record<string, ProviderCatalogEntry>
  providerOrder: string[]
  /**
   * Remembered composer choices, by workspace ID and then provider ID. An
   * entry exists only once a composer command has answered for that pair, so
   * a missing entry means "not loaded", never "no preference".
   */
  composerPreferences: Record<string, Record<string, WorkspaceComposerPreference>>
  /**
   * The server's revision of each held preference, by workspace ID and then
   * provider ID. A preference is replaced only by a newer revision, whether
   * an event or a read answer brings it.
   */
  composerRevisions: Record<string, Record<string, number>>
  /**
   * What each provider last listed in each workspace, by workspace ID and then
   * provider ID. A new chat has no session of its own, so it offers these.
   */
  composerListings: Record<string, Record<string, HeldComposerListing>>
  /**
   * Composer drafts as the environment last reported them, by draft id.
   * Displayed through `draftEdits` first: an edit not saved yet is newer.
   */
  drafts: Record<string, Draft>
  /**
   * Drafts known to be sent or deleted, with the revision of that deletion.
   * A session's next draft is saved on top of it; anything older is refused.
   */
  draftTombstones: Record<string, number>
  /**
   * Edits this client has not saved to the environment yet. Part of the
   * state so a host that caches it keeps them across a reload.
   */
  draftEdits: Record<string, DraftEdit>
  /** Whether `drafts` was listed since the client last caught up with the environment. */
  draftsListed: boolean
  /**
   * Pull requests read in full with `getPullRequest`, by `repository#number`
   * (`pullRequestDetailKey`): the environment's answer, kept so a reload or
   * a reopened panel shows it at once. A summary whose `syncedAt` moves past
   * a detail's says the detail is out of date. Absent until one is read; a
   * host's cache keeps only those some session still links.
   */
  pullRequestDetails?: Record<string, PullRequestDetail>
  /**
   * Each provider's sign-in state, by provider ID, as `getProviderAuth`, the
   * sign-in commands and `provider_auth_changed` last stated it. Absent until
   * one is read.
   */
  providerAuth?: Record<string, ProviderAuthState>
  /**
   * Threads with a catch-up under way: asked for, or the server said the
   * subscription is lagging. The transport's own state, for the UI alone. Read
   * it through `selectOpenChatCatchingUp`.
   */
  catchingUp: Record<string, true>
  /**
   * Where the held copy of the environment and of each session stands (a
   * thread keeps its own, on `ThreadState.cursor`). Same promise: the copy
   * holds every record up to the cursor. A session's goes with the session.
   */
  cursors: {
    environment: Cursor | null
    sessions: Record<string, Cursor>
  }
  activeSessionId: string | null
  activeThreadId: string | null
  /**
   * Last failed open, including sessions whose threads have not loaded yet.
   * `code` lets the UI branch without matching prose: `workspace_unavailable`
   * means the project folder is gone or unreadable, so the fix is on disk and
   * the only moves are retrying after restoring it or deleting the session.
   * `availability` is the cause the environment reported with that error, so
   * the pane names it even before the workspace list catches up.
   */
  sessionOpenFailure?: {
    sessionId: string
    message: string
    code: ErrorCode
    availability?: 'missing' | 'inaccessible'
  } | null
  connection: ConnectionState
  /** The user's own unconfirmed actions, composed over server state for display (overlay.ts). */
  pending: import('./overlay').PendingOverlay
}

/** A local change to a draft, waiting to be saved. */
export interface DraftEdit {
  target: DraftTarget
  content: DraftContent
  /** The revision the edit was made on top of; 0 for a draft never saved. */
  baseRevision: number
  /** When it was last changed, on this client's clock. */
  editedAt: number
  /**
   * Set while `session.create` sends this draft. Nothing is saved meanwhile:
   * the environment deletes the draft with the session it creates.
   */
  launching?: true
  /**
   * What the send carries, while `launching`: taken as the send began, since
   * the composer empties the box (and so `content`) before the launch is
   * held. Goes with `launching`.
   */
  sent?: DraftContent
  /**
   * Made after a deletion this client asked for: put back after a failed
   * send, or typed while a clear was being deleted. The environment's
   * announcement of that deletion (and of a failed send's restore) rebases
   * it instead of dropping it, and it is saved on top. Cleared once a write
   * of the draft has been answered, by which time those announcements have
   * arrived.
   */
  outlivesDeletion?: true
  /**
   * Why the last attempt to save it did not reach the environment. Kept
   * across later edits of the draft and cleared once a write is answered, so
   * an unsynced draft stays marked until the environment has its latest text.
   */
  stalled?: DraftStall
  /**
   * Set by a conditional discard: the revision it was made on. The delete
   * this edit carries is refused if the draft has been written since by
   * anyone but this client. A later edit of the draft drops it.
   */
  deleteIf?: number
  /**
   * Set by `discard`, with or without `ifRevision`: the delete this edit
   * carries is the user's, not a draft emptied by typing, so nothing holds it
   * back and nothing on its way (an image) may write the draft again. A later
   * edit of the draft drops it.
   */
  discarding?: true
}

/**
 * Why an edit has not reached the environment: it cannot be reached, it is
 * reached but does not keep drafts, the draft is too big for one message, or
 * the save failed and is being tried again.
 */
export type DraftStall = 'offline' | 'unsupported' | 'too_large' | 'failed'

/**
 * Where a draft stands against the environment: `synced` when the
 * environment has its latest edit (or a send has it), `saving` while an edit
 * waits out the pause in typing or is on the wire, otherwise why it is stuck.
 */
export type DraftSyncStatus = 'synced' | 'saving' | DraftStall

export interface CreateSessionInput {
  environmentId: string
  workspaceId: string
  providerId: string
  firstMessage?: string
  title?: string
  /** Picks made in the draft; the environment files them before it starts the provider. */
  preference?: WorkspaceComposerPreference
  /** The mode the first message runs in. Needs `firstMessage`. */
  modeId?: string
  /** Images the draft uploaded for this workspace; they ride the first message. */
  artifactIds?: string[]
  /** The id the session gets: the one minted with the draft. */
  sessionId?: string
  /** The draft this sends; the environment deletes it with the session's creation. */
  draftId?: string
}

export interface CreateProjectFolderInput {
  /** The new folder's path on the environment; its parent must exist and it must not. */
  path: string
}

export interface CloneRepositoryInput {
  /** The GitHub repository as pasted: a URL, an SSH remote or `owner/repo`. */
  url: string
  /** The folder the clone goes inside; omitted, where Add project starts. */
  parentPath?: string
}

export interface AddWorkspaceInput {
  /** Environment-local absolute path; the environment validates and canonicalizes it. */
  path: string
  /** Display name; the environment derives one from the folder when omitted. */
  name?: string
}

export interface ThreadTarget {
  sessionId: string
  threadId: string
}

export interface SendTurnInput extends ThreadTarget {
  text: string
  /** Artifacts already uploaded to this session that the prompt attaches. */
  artifactIds?: string[]
  /**
   * Identity of this send, stable across retries. Retrying with the same id
   * reuses the optimistic row and never produces a second message. Generated
   * by the client when omitted.
   */
  commandId?: string
}

/**
 * An artifact is addressed inside what owns it: the session it was sent or
 * made in, or, for an image held for a new-session draft, the draft that
 * names it.
 */
/** A tool call, addressed inside the session it belongs to. */
export type ToolOutputTarget = { sessionId: string; toolCallId: string }

export type ArtifactTarget =
  | { sessionId: string; draftId?: never; artifactId: string }
  | { draftId: string; sessionId?: never; artifactId: string }

/**
 * Where a client keeps the images it has read, so each one crosses the
 * network once. An artifact's bytes never change after it is stored, so a
 * kept copy is never stale; it is keyed by artifact ID alone, inside the one
 * environment the cache belongs to. Both methods may fail: the client then
 * reads from the environment as if nothing were kept.
 */
export interface ArtifactCache {
  read(artifactId: string): Promise<Blob | undefined>
  write(artifactId: string, bytes: Blob): Promise<void>
}

/** A file the composer attaches. The environment stores it under the session. */
/**
 * One file for one session, or for a draft's workspace: a draft has no
 * session yet, so its upload is held there until the `createSession` that
 * launches it names it in `artifactIds`. Exactly one of the two.
 */
export type UploadArtifactInput = (
  { sessionId: string; workspaceId?: never } | { workspaceId: string; sessionId?: never }
) & {
  /** Display name only; it never becomes a path on the environment. */
  name: string
  mimeType: string
  bytes: Blob
}

/** What a stored upload is known as; `sendTurn` attaches it by `artifactId`. */
export type UploadedArtifact = UploadResult

export interface InterruptTurnInput extends ThreadTarget {
  turnId: string
}

/**
 * A message for later. Never echoed in the transcript: it shows as the chat's
 * queue says, and becomes a turn (carrying `commandId`) when its turn comes.
 */
export interface QueueMessageInput extends ThreadTarget {
  text: string
  /** Artifacts already uploaded to this session that the message attaches. */
  artifactIds?: string[]
  /**
   * The queued message's id (`queueItemId`), stable across retries: a retry
   * finds the message, or the turn it became. Generated when omitted.
   */
  commandId?: string
}

/** A message for the running turn `turnId`, joining it at the agent's next step. */
export interface SteerTurnInput extends QueueMessageInput {
  turnId: string
}

export interface RemoveQueuedMessageInput extends ThreadTarget {
  queueItemId: string
}

/** A steered message, still `steering`, to send without waiting for the agent's step. */
export interface SendSteerNowInput extends ThreadTarget {
  queueItemId: string
}

/** How a steer was taken: waiting for the agent's next step, or queued instead. */
export interface SteerTurnResult {
  queueItemId: string
  outcome: 'steering' | 'queued'
}

export interface RespondToInteractionInput extends ThreadTarget {
  response: InteractionResponse
  /** Accept and implement a plan using its provider's continuation rule. */
  build?: { text: string; modeId?: string }
  /**
   * Identity of this answer, stable across retries. The environment treats a
   * repeat of the id that settled the interaction as success, and any other
   * answer to a settled interaction as a conflict. Generated when omitted.
   */
  commandId?: string
}

export interface ComposerPreferenceTarget {
  workspaceId: string
  providerId: string
}

export interface SetComposerPreferenceInput extends ComposerPreferenceTarget {
  /** A patch: fields left out keep the value the environment already holds. */
  preference: WorkspaceComposerPreference
}

export interface ProbeProviderInput {
  providerId: string
  /** Probes run in a registered workspace; the environment resolves its folder. */
  workspaceId: string
}

export interface SubmitProviderSignInCodeInput {
  providerId: string
  flowId: string
  authorizationCode: string
}

export interface CancelProviderSignInInput {
  providerId: string
  flowId: string
}

export interface RefreshProviderLimitsInput {
  providerId: string
  /** Keep a reading younger than this. The environment holds its own floor
   * (a minute), so asking often is cheap. */
  maxAgeMs?: number
}

export interface SetSessionModelInput {
  sessionId: string
  modelId: string
}

export interface SetSessionModeInput {
  sessionId: string
  modeId: string
}

export interface SetSessionConfigOptionInput {
  sessionId: string
  configId: string
  value: string | boolean
}

/**
 * Everything React may ask an environment to do. Reads return data; writes
 * also fold their result into the store so callers rarely need the value.
 */
export interface EnvironmentCommands {
  getEnvironment(): Promise<Environment>
  listWorkspaces(): Promise<Workspace[]>
  addWorkspace(input: AddWorkspaceInput): Promise<Workspace>
  /**
   * Clone a GitHub repository into a new folder named after it and add the
   * clone as a project. Settles once the clone is registered, which can take
   * a while for a big repository.
   */
  cloneRepository(input: CloneRepositoryInput): Promise<Workspace>
  /** Make a new, empty folder on the environment and add it as a project. */
  createProjectFolder(input: CreateProjectFolderInput): Promise<Workspace>
  removeWorkspace(workspaceId: string): Promise<void>
  /** The workspace's icon as a data URL, or null when the folder has none. Not stored. */
  resolveWorkspaceIcon(workspaceId: string): Promise<string | null>
  createSession(
    input: CreateSessionInput,
  ): Promise<{ session: Session; thread: Thread; firstTurn?: { turn: Turn; userMessage: Message } }>
  /**
   * Loads thread identities, then each whole thread (its snapshot, or a
   * replay from the cursor the client holds).
   */
  openSession(sessionId: string): Promise<void>
  renameSession(sessionId: string, title: string | null): Promise<void>
  /**
   * Name the session again from its conversation with the environment's
   * title model. Settles once the new title is saved; fails `unavailable`
   * when titles are turned off there or the model could not answer.
   */
  regenerateSessionTitle(sessionId: string): Promise<void>
  /**
   * Move a session out of the active list (`true`) or back into it (`false`).
   * The state shows the move at once; if the environment refuses, the session
   * goes back to what it last confirmed and this rejects.
   */
  settleSession(sessionId: string, settled: boolean): Promise<void>
  /**
   * Keep a session at the top of the active list (`true`) or let it go
   * (`false`), on every client of this environment. The state shows the move
   * at once; if the environment refuses, it goes back and this rejects.
   */
  pinSession(sessionId: string, pinned: boolean): Promise<void>
  /**
   * Send a session cooking (`true`): out of the active list while it works,
   * back by itself when it finishes, asks or fails. `false` brings it back.
   * The state shows the move at once; if the environment refuses, it goes
   * back and this rejects.
   */
  cookSession(sessionId: string, cooking: boolean): Promise<void>
  /** The user has looked at a finished session; every client stops showing it as done. */
  acknowledgeSession(sessionId: string): Promise<void>
  /**
   * Stop background work the session still has running: the tasks named, or
   * all of them. Settles once the environment has asked the provider; the
   * tasks leave `backgroundTasks` when the provider reports them gone.
   */
  stopBackgroundTasks(input: StopBackgroundTasksInput): Promise<void>
  /**
   * Stop one running subagent of the session's agent, from its card. One
   * that already settled is not an error. Settles once the environment has
   * asked; the card follows the subagent's own `subagent.updated`.
   */
  stopSubagent(input: StopSubagentInput): Promise<void>
  deleteSession(sessionId: string): Promise<void>
  sendTurn(input: SendTurnInput): Promise<{ turn: Turn; userMessage: Message }>
  interruptTurn(input: InterruptTurnInput): Promise<void>
  /**
   * Hold a message until the running turn ends; it then runs as the next turn
   * with the composer selection it was sent with. To a chat with nothing
   * running and nothing waiting, it starts the turn at once. Nothing is echoed:
   * the chat's `queue` shows it once the environment has it.
   */
  queueMessage(input: QueueMessageInput): Promise<{ queueItemId: string }>
  /** Take a queued message out before it runs. One already with the provider is a `conflict`. */
  removeQueuedMessage(input: RemoveQueuedMessageInput): Promise<void>
  /** Let a paused queue drain again: at once when nothing is running. */
  resumeQueue(input: ThreadTarget): Promise<void>
  /**
   * Add a message to the running turn. It waits in the queue as `steering`
   * until the provider takes it, and is queued instead when the turn has
   * ended or its provider cannot steer; the answer says which.
   */
  steerTurn(input: SteerTurnInput): Promise<SteerTurnResult>
  /**
   * Send a `steering` message without waiting for the agent's current step:
   * the environment stops the turn, as Stop does, and runs the message next.
   * One the provider already started simply arrives. Check
   * `supports('sendSteerNow')` before offering it.
   */
  sendSteerNow(input: SendSteerNowInput): Promise<void>
  respondToInteraction(input: RespondToInteractionInput): Promise<void>
  getProviderCatalog(): Promise<ProviderCatalogEntry[]>
  /** Re-checks one provider now; resolves with its entry once the probe settles. */
  probeProvider(input: ProbeProviderInput): Promise<ProviderBootstrap>
  /**
   * Ask the environment to read a provider's usage limits again. Resolves at
   * once with the current state (`refreshing` while a read runs); the result
   * lands on the provider entry when `provider_limits_changed` arrives.
   */
  refreshProviderLimits(input: RefreshProviderLimitsInput): Promise<ProviderLimits>
  /**
   * A provider's sign-in state (`provider.auth.*`), and this connection told
   * of every later change until it closes. Kept in `state.providerAuth`. The
   * link is only in the state of the client that started the sign-in.
   */
  getProviderAuth(providerId: string): Promise<ProviderAuthState>
  /**
   * Start signing a provider in (`signIn` on its entry). The environment
   * stops the provider's live sessions first. Asking again from the same
   * client answers with the same sign-in. Needs `admin`.
   */
  startProviderSignIn(providerId: string): Promise<ProviderAuthState>
  /** Send the code (or the page address) the provider's sign-in page showed.
   * Only the client that started the sign-in may. Needs `admin`. */
  submitProviderSignInCode(input: SubmitProviderSignInCodeInput): Promise<ProviderAuthState>
  /** Stop a running sign-in, wherever it was started. Needs `admin`. */
  cancelProviderSignIn(input: CancelProviderSignInInput): Promise<ProviderAuthState>
  /** Sign the provider out; its live sessions stop first. Needs `admin`. */
  signOutProvider(providerId: string): Promise<ProviderAuthState>
  setComposerPreference(input: SetComposerPreferenceInput): Promise<WorkspaceComposerPreference>
  /**
   * The session setters change the live session and remember the choice for
   * the session's workspace and provider; each resolves with that preference.
   */
  setSessionModel(input: SetSessionModelInput): Promise<WorkspaceComposerPreference>
  setSessionMode(input: SetSessionModeInput): Promise<WorkspaceComposerPreference>
  setSessionConfigOption(input: SetSessionConfigOptionInput): Promise<WorkspaceComposerPreference>
  /**
   * The child folders of a folder on the environment's machine, for picking a
   * project. `~` is its home folder; no path lists where Add project starts.
   * A `prefix` lists only folders whose names start with it, ignoring case:
   * how a listing too large to send whole (`omitted` > 0) is reached.
   */
  browseFolders(path?: string, prefix?: string): Promise<FilesystemListing>
  /**
   * Sessions whose messages hold every word of `query` (each as the start of
   * a word), best first, one per session at its best message. A turn is
   * searchable once it ends. Not stored: each call asks the environment.
   */
  searchMessages(query: string, limit?: number): Promise<MessageSearchHit[]>
  /**
   * One pull request linked to a session, in full, from the environment's
   * copy (it reads GitHub first only for one it never read). The answer is
   * kept in `state.pullRequestDetails`.
   */
  getPullRequest(input: {
    sessionId: string
    repository: string
    number: number
  }): Promise<PullRequestDetail>
  /** Every pull request of the environment's projects, read from GitHub. Not stored. */
  listPullRequests(): Promise<PullRequestListResult>
  /** One of those in full, as GitHub has it now. Not stored. */
  viewPullRequest(input: { repository: string; number: number }): Promise<PullRequestViewResult>
  /**
   * Merge it, run its checks again, and the like, as the account `gh` is
   * signed in to on the environment. GitHub refusing is `conflict`, in its
   * own words. Resolves with the pull request as it is afterwards; null when
   * it was done and could not be read again.
   */
  actOnPullRequest(input: {
    repository: string
    number: number
    action: PullRequestAction
  }): Promise<PullRequestView | null>
  /**
   * A project's scratchpad, and this connection told of every later change
   * to it (`onScratchpadChanged`) until the connection closes: a client that
   * reconnects asks again. Not stored. "No project" has none (`validation`).
   */
  getScratchpad(workspaceId: string): Promise<Scratchpad>
  /**
   * Write the scratchpad, if it is still at `baseVersion` (null: no file
   * yet). Otherwise nothing is written and the answer is `conflict`, with
   * the scratchpad as it is now to merge into.
   */
  saveScratchpad(input: SaveScratchpadInput): Promise<ScratchpadSaveResult>
  /** Turn telling the project's agents about its scratchpad on or off. */
  setScratchpadSharing(input: SetScratchpadSharingInput): Promise<Scratchpad>
  /** Settings the environment shares with every client. Not stored. */
  getEnvironmentSettings(): Promise<EnvironmentSettings>
  /** A patch: settings left out keep their value. Resolves with all of them. */
  setEnvironmentSettings(patch: EnvironmentSettingsPatch): Promise<EnvironmentSettings>
  /**
   * Give the environment a new name; every connected device hears it. The
   * environment trims it and refuses a blank one. Needs `admin`. Resolves
   * with the environment as it now reads, already in `state.environment`.
   */
  renameEnvironment(label: string): Promise<Environment>
  /** Every draft the environment keeps; replaces the held ones. */
  listDrafts(): Promise<DraftList>
  /**
   * Save a draft. The newest save wins, except that one based on a revision
   * from before a send or delete is refused with `conflict`, its details
   * naming the deletion's revision. Views edit through `EnvironmentClient.drafts`.
   */
  saveDraft(input: DraftSaveInput): Promise<Draft>
  /** Delete a draft, refused like a save when its base is from before the last deletion. */
  deleteDraft(input: DraftDeleteInput): Promise<DraftTombstone>
  /**
   * The clients authorized to reach the environment, and which one this is.
   * Needs `admin`; without it this rejects with `capability_missing`.
   */
  listAuthorizedClients(): Promise<AuthorizedClientList>
  /** Name a client. The environment trims the name and refuses a blank one. */
  renameAuthorizedClient(clientId: string, label: string): Promise<AuthorizedClient>
  /** Revoke a client: its credential stops working and its connections close. */
  revokeAuthorizedClient(clientId: string): Promise<void>
  /** Revoke every client but this one and the owner. Resolves with the revoked IDs. */
  revokeOtherAuthorizedClients(): Promise<string[]>
  /**
   * Replace the owner credential (only the owner may ask). Resolves with the
   * new credential, which must be saved before reconnecting: this connection
   * closes once it has been sent, and the old credential no longer works.
   */
  rotateOwnerCredential(): Promise<{ client: AuthorizedClient; credential: string }>
  /**
   * Create a single-use pairing link offering `capabilities`, each of which
   * this client must hold. The token is answered once, here; build the link
   * or QR code from it with `encodePairingLink`. Needs `admin`.
   */
  createPairingLink(input: CreatePairingLinkInput): Promise<{ link: PairingLink; token: string }>
  /** Links still waiting, and those that stopped within the last hour. Needs `admin`. */
  listPairingLinks(): Promise<PairingLink[]>
  /** Withdraw a link before it is used. Needs `admin`. */
  revokePairingLink(linkId: string): Promise<void>
  /**
   * Redeem a pairing link as this device, over the socket the device already
   * trusts. It keeps its identity and credential and takes the link's grant;
   * when the grant changed, the connection closes and redials under it.
   * Refusals carry `details.reason` (see `PAIRING_REJECTION_REASONS`).
   */
  redeemPairingLink(input: RedeemPairingLinkInput): Promise<PairingRedeemResponse>
}

export interface CreatePairingLinkInput {
  capabilities: AccessCapability[]
  /** The name the paired device gets. Omitted lets the device suggest one. */
  label?: string | null
}

export interface RedeemPairingLinkInput {
  token: string
  /** A subset of the link's capabilities; omitted takes all of them. */
  capabilities?: AccessCapability[]
}

export interface SaveScratchpadInput {
  workspaceId: string
  content: string
  baseVersion: string | null
}

export interface SetScratchpadSharingInput {
  workspaceId: string
  shareWithAgents: boolean
}

export interface StopBackgroundTasksInput {
  sessionId: string
  /** Omit to stop every task. */
  taskIds?: string[]
}

export interface StopSubagentInput {
  /** The parent session: the one whose agent started the subagent. */
  sessionId: string
  subagentId: string
}

export type EnvironmentCommandName = keyof EnvironmentCommands

export type Unsubscribe = () => void

/**
 * The single seam between visual components and any environment. Reads are
 * external-store style (`getState` + `subscribe`) so React can bind them with
 * `useSyncExternalStore`; writes go through `commands`.
 */
export interface EnvironmentClient {
  readonly commands: EnvironmentCommands
  getState(): EnvironmentState
  subscribe(listener: () => void): Unsubscribe
  /** Whether the environment advertises the command. Unknown before handshake. */
  supports(command: EnvironmentCommandName): boolean
  /**
   * Read an artifact's bytes over the environment's authorized HTTP route.
   * Bytes never travel on the command channel. Clients that have no such
   * route leave this out, and views show the image as unavailable.
   */
  fetchArtifact?(
    input: ArtifactTarget,
    init?: {
      signal?: AbortSignal
      /**
       * Read the image's preview (`artifact.preview`): scaled to fit a phone's
       * screen, a fraction of the bytes. Asked of an environment without
       * previews, the original is read.
       */
      preview?: boolean
    },
  ): Promise<Blob>
  /**
   * Where to read an artifact's bytes, and the headers to send, for a reader
   * that writes them straight to a file (a phone's native download) rather
   * than through `fetchArtifact`. Throws while no handshake holds, as
   * `fetchArtifact` does: the credential goes only where one is held now.
   * `preview` is honoured only where the environment has previews; the
   * answer's `preview` says whether the URL leads to one or to the original.
   */
  artifactRequest?(
    input: ArtifactTarget,
    options?: { preview?: boolean },
  ): { url: string; headers: Record<string, string>; preview: boolean }
  /**
   * A URL a media player can stream a session's artifact from, in byte
   * ranges, with no headers of its own: a `<video>` element, or a phone's
   * player. It works until `expiresAt`; ask again for a new one. Clients
   * whose environment has no such route leave this out, or it rejects, and a
   * view falls back to `fetchArtifact`.
   */
  artifactStreamUrl?(
    input: { sessionId: string; artifactId: string },
    init?: { signal?: AbortSignal },
  ): Promise<{
    url: string
    expiresAt: number
    posterUrl?: string
    width?: number
    height?: number
    durationSeconds?: number
  }>
  /**
   * Read a settled tool's output over the same authorized HTTP route family.
   * The text is the environment's and never changes once a tool has settled,
   * so what comes back is shown as it is and kept by nobody but the view.
   * Clients with no such route leave this out.
   */
  fetchToolOutput?(input: ToolOutputTarget, init?: { signal?: AbortSignal }): Promise<string>
  /**
   * Store a prompt attachment on the environment: a ticket on the command
   * channel, then the bytes over the same authorized HTTP route family as
   * `fetchArtifact`. Clients with no such route leave this out, and the
   * composer offers no image upload.
   */
  uploadArtifact?(
    input: UploadArtifactInput,
    init?: { signal?: AbortSignal },
  ): Promise<UploadedArtifact>
  /**
   * Composer drafts kept by the environment: edits land in the state at once
   * and are saved after a pause. Absent where the client keeps no drafts.
   */
  readonly drafts?: DraftSync
  /**
   * Hear the device list whenever the environment says it changed. Only
   * clients holding `admin` are told. Absent where the client cannot listen.
   */
  onAuthorizedClientsChanged?(listener: (list: AuthorizedClientList) => void): Unsubscribe
  /**
   * Hear a scratchpad this connection read (`getScratchpad`) whenever it
   * changes, whoever changed it. Absent where the client cannot listen.
   */
  onScratchpadChanged?(listener: (scratchpad: Scratchpad) => void): Unsubscribe
  /** Local selection; does not hydrate. Use `commands.openSession` for that. */
  setActiveSession(sessionId: string | null): void
  setActiveThread(threadId: string | null): void
  connect(): void
  disconnect(): void
  /** Releases timers and sockets. The client is unusable afterwards. */
  dispose(): void
}

/** Keeps a client's draft edits and the environment's drafts in step. */
/** How a draft's send ended; see `DraftSync.endLaunch`. */
export type DraftLaunchOutcome = 'sent' | 'refused' | 'aborted'

export interface DraftSync {
  /**
   * Record an edit now and save it after a pause. Content with nothing in it
   * deletes the draft. While the environment cannot be reached, edits wait.
   */
  edit(draftId: string, target: DraftTarget, content: DraftContent): void
  /**
   * Delete a draft now, as discarding it does. Does nothing to a draft being
   * sent. With `ifRevision` (the revision the discard was made on), only the
   * draft as it was then is deleted: the delete names that revision, raised
   * by the answers to this client's own saves since, and the environment
   * refuses it if anyone else has written the draft. Refused, the draft stays.
   */
  discard(draftId: string, options?: { ifRevision?: number }): void
  /**
   * Keep what this client knows of its own writes of the draft (the revision
   * its latest save was answered with) until the returned release, for a
   * discard waiting out its undo window: a busy sync must not forget it and
   * have the discard refused. The delete itself keeps it until it is answered.
   */
  pinAnswer(draftId: string): () => void
  /**
   * Keep the draft from being deleted for being empty until the returned
   * release: something it will hold (an image on its way) still counts as
   * content. An emptied draft waits; once the last hold goes it is saved, or
   * deleted if it is still empty. A discard is not held.
   */
  holdEmpty(draftId: string): () => void
  /**
   * Whether `holdEmpty` holds the draft: an image is on its way into it.
   * Optional, for syncs that came before it; absent reads as none.
   */
  holdsImage?(draftId: string): boolean
  /**
   * Hold the draft's saves while a `session.create` sends it. `sent` is what
   * the send carries, when the composer has already emptied the draft;
   * readers (the sidebar's card) show it instead of the emptied content.
   */
  beginLaunch(draftId: string, sent?: DraftContent): void
  /**
   * The send finished:
   * - `sent`: the session was created, and the environment deleted the draft
   *   with it. Anything typed meanwhile already went to the project's next draft.
   * - `refused`: `session.create` failed. Saving resumes, and the edit
   *   outlives the deletion and restore the environment may still announce.
   * - `aborted`: it stopped before `session.create` was asked (an upload or
   *   a provider check failed). Saving resumes as if nothing happened.
   * Does nothing once the launch has ended.
   */
  endLaunch(draftId: string, outcome: DraftLaunchOutcome): void
  /** Save every waiting edit now, as when the page is hidden. */
  flush(): void
}
