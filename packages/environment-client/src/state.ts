import { foldProtocolEvent, placeActivity } from '@agentpack/view/protocol'
import {
  EMPTY_THREAD_QUEUE,
  sameEnvironmentDistro,
  sameScope,
  unpackComposerListings,
} from '@openmanager/protocol'
import type {
  BackgroundTask,
  ComposerListing,
  Cursor,
  DurableEvent,
  InteractionKind,
  Message,
  ProofEvent,
  ProofResponse,
  ProviderBootstrap,
  ProviderCatalogEntry,
  ProviderHealth,
  ProviderAuthState,
  ProviderLimits,
  PullRequestDetail,
  PullRequestSummary,
  ScopeSnapshot,
  Session,
  SessionSummary as ProtocolSessionSummary,
  Subagent,
  SubscriptionScope,
  Thread,
  ThreadQueue,
  Turn,
  TurnStart,
  TurnStarted,
  Workspace,
  WorkspaceComposerPreference,
} from '@openmanager/protocol'
import type {
  ActivityRef,
  ConnectionState,
  EnvironmentState,
  OutboxEntry,
  PendingInteraction,
  SessionComposerState,
  SessionStatus,
  SessionSummary,
  ThreadState,
} from './types'
import { emptyOverlay } from './overlay'
import { placeRead } from './placement'
import {
  applyDraftDeleted,
  applyDraftSaved,
  detachWorkspaceEdits,
  removeSessionDrafts,
} from './draft-state'

export const INITIAL_CONNECTION: ConnectionState = {
  phase: 'idle',
  hasConnected: false,
  failure: null,
  capabilities: [],
  attempt: 0,
  retriesExhausted: false,
}

export function createInitialState(): EnvironmentState {
  return {
    environment: null,
    workspaces: {},
    workspaceOrder: [],
    sessions: {},
    sessionOrder: [],
    threads: {},
    providers: {},
    providerOrder: [],
    composerPreferences: {},
    composerRevisions: {},
    composerListings: {},
    drafts: {},
    draftTombstones: {},
    draftEdits: {},
    draftsListed: false,
    cursors: { environment: null, sessions: {} },
    catchingUp: {},
    activeSessionId: null,
    activeThreadId: null,
    connection: INITIAL_CONNECTION,
    pending: emptyOverlay(),
  }
}

export function createThreadState(
  thread: Thread,
  hydration: ThreadState['hydration'] = 'idle',
): ThreadState {
  return {
    thread,
    turns: [],
    messages: [],
    reasoning: [],
    tools: [],
    notices: [],
    order: [],
    interactions: [],
    listing: {},
    queue: EMPTY_THREAD_QUEUE,
    liveNotices: [],
    outbox: [],
    hydration,
  }
}

/**
 * Structural sharing: `next`, except that any part deep-equal to the same part
 * of `previous` is `previous`'s object. A replace that changes nothing hands
 * every reader the objects it already holds, so nothing re-renders and the
 * transcript keeps its scroll anchor (docs/sync-foundations.md §6.2).
 */
function share<T>(previous: T | undefined, next: T): T {
  if (previous === undefined || Object.is(previous, next)) return next
  if (
    typeof previous !== 'object' ||
    typeof next !== 'object' ||
    previous === null ||
    next === null
  ) {
    return next
  }
  if (Array.isArray(previous) !== Array.isArray(next)) return next
  if (Array.isArray(next)) {
    const before = previous as unknown as unknown[]
    let same = before.length === next.length
    const items = next.map((item, index) => {
      const kept = share(before[index], item)
      if (kept !== before[index]) same = false
      return kept
    })
    return same ? previous : (items as unknown as T)
  }
  const before = previous as Record<string, unknown>
  const after = next as Record<string, unknown>
  const keys = Object.keys(after)
  let same = keys.length === Object.keys(before).length
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    const kept = share(before[key], after[key])
    if (kept !== before[key] || !(key in before)) same = false
    out[key] = kept
  }
  return same ? previous : (out as T)
}

/** `next` by id, each entry sharing what it can with the entry of the same id in `previous`. */
function shareById<T>(previous: readonly T[], next: readonly T[], key: (item: T) => string): T[] {
  const held = new Map(previous.map((item) => [key(item), item]))
  const items = next.map((item) => share(held.get(key(item)), item))
  return items.length === previous.length && items.every((item, index) => item === previous[index])
    ? (previous as T[])
    : items
}

const upsertById = <T>(items: readonly T[], id: (item: T) => string, next: T): T[] => {
  const key = id(next)
  const index = items.findIndex((item) => id(item) === key)
  if (index === -1) return [...items, next]
  const copy = items.slice()
  copy[index] = next
  return copy
}

const appendUnique = (order: readonly string[], id: string): string[] =>
  order.includes(id) ? [...order] : [...order, id]

export function deriveSessionStatus(threads: readonly ThreadState[]): SessionStatus {
  let status: SessionStatus = 'idle'
  for (const thread of threads) {
    for (const turn of thread.turns) {
      if (turn.state === 'waiting') return 'waiting'
      if (turn.state === 'running') status = 'running'
    }
    const last = thread.turns.at(-1)
    if (status === 'idle' && last?.state === 'failed') status = 'error'
  }
  return status
}

/**
 * File a session as the environment states it. Every source states the whole
 * summary (a snapshot, `session.created`, `session.open`), so this replaces
 * the held one; `threadIds` are the session's own list when the source names
 * them (`session.open`, a session snapshot), and kept otherwise.
 */
function upsertSession(
  state: EnvironmentState,
  session: ProtocolSessionSummary,
  threadIds?: readonly string[],
): EnvironmentState {
  const existing = state.sessions[session.sessionId]
  const summary = share(existing, {
    ...(session as SessionSummary),
    threadIds: threadIds ? [...threadIds] : (existing?.threadIds ?? []),
  })
  if (existing === summary) return state
  return {
    ...state,
    sessions: { ...state.sessions, [session.sessionId]: summary },
    sessionOrder: appendUnique(state.sessionOrder, session.sessionId),
  }
}

const sameIds = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((id, index) => id === right[index])

/** Field by field; thread lists by their members, since a listing rebuilds them. */
function sameSummary(left: SessionSummary, right: SessionSummary): boolean {
  const keys = Object.keys(left) as (keyof SessionSummary)[]
  if (keys.length !== Object.keys(right).length) return false
  return keys.every((key) =>
    key === 'threadIds'
      ? sameIds(left.threadIds, right.threadIds)
      : Object.is(left[key], right[key]),
  )
}

/**
 * A session's background work after a report of it: the reported roster, or
 * the held one when nothing was said. No work is no key at all, and the held
 * list is kept when nothing changed, so selectors stay stable.
 */
/** Each only means something beside the status it belongs to. */
function activityOf(
  status: SessionStatus,
  waitingOn: InteractionKind | null | undefined,
  inBackground: boolean | undefined,
): Pick<SessionSummary, 'waitingOn' | 'inBackground'> {
  return {
    ...(status === 'waiting' && waitingOn ? { waitingOn } : {}),
    ...(status === 'running' && inBackground ? { inBackground: true as const } : {}),
  }
}

function backgroundOf(
  reported: BackgroundTask[] | undefined,
  held: BackgroundTask[] | undefined,
): Pick<SessionSummary, 'backgroundTasks'> {
  const tasks = reported ?? held
  if (!tasks?.length) return {}
  return { backgroundTasks: held && sameJson(tasks, held) ? held : tasks }
}

/**
 * A session's pull requests after an update: the stated list, or the held one
 * when nothing was said. None is no key at all, and the held list is kept
 * when nothing changed, so selectors stay stable.
 */
function pullRequestsOf(
  reported: PullRequestSummary[] | undefined,
  held: PullRequestSummary[] | undefined,
): Pick<SessionSummary, 'pullRequests'> {
  const list = reported ?? held
  if (!list?.length) return {}
  return { pullRequests: held && sameJson(list, held) ? held : list }
}

function upsertWorkspace(state: EnvironmentState, workspace: Workspace): EnvironmentState {
  return {
    ...state,
    workspaces: { ...state.workspaces, [workspace.workspaceId]: workspace },
    workspaceOrder: appendUnique(state.workspaceOrder, workspace.workspaceId),
  }
}

function ensureThread(state: EnvironmentState, thread: Thread): EnvironmentState {
  let next = state
  if (!next.threads[thread.threadId]) {
    next = { ...next, threads: { ...next.threads, [thread.threadId]: createThreadState(thread) } }
  }
  const session = next.sessions[thread.sessionId]
  if (session && !session.threadIds.includes(thread.threadId)) {
    next = {
      ...next,
      sessions: {
        ...next.sessions,
        [thread.sessionId]: { ...session, threadIds: [...session.threadIds, thread.threadId] },
      },
    }
  }
  return next
}

function patchThread(
  state: EnvironmentState,
  thread: Thread,
  update: (current: ThreadState) => ThreadState,
): EnvironmentState {
  const withThread = ensureThread(state, thread)
  const current = withThread.threads[thread.threadId]!
  const updated = update(current)
  if (updated === current) return withThread
  return { ...withThread, threads: { ...withThread.threads, [thread.threadId]: updated } }
}

/**
 * The state of a turn the thread holds, as an interaction event states it
 * (`turnState`). The server says it; the client never derives it from the
 * requests it holds. A turn the thread does not hold is left alone: the
 * transport recovers the scope (`namesUnknownTurn`).
 */
function setTurnState(thread: ThreadState, turnId: string, turnState: Turn['state']): ThreadState {
  const index = thread.turns.findIndex((turn) => turn.turnId === turnId)
  if (index === -1 || thread.turns[index]!.state === turnState) return thread
  const turns = thread.turns.slice()
  turns[index] = { ...turns[index]!, state: turnState }
  return { ...thread, turns }
}

/** Drop a pending interaction; the turn's state is the event's to say. */
function dropInteraction(current: ThreadState, interactionId: string): ThreadState {
  if (!current.interactions.some((item) => item.interaction.interactionId === interactionId)) {
    return current
  }
  return {
    ...current,
    interactions: current.interactions.filter(
      (item) => item.interaction.interactionId !== interactionId,
    ),
  }
}

/**
 * Drop one session, its threads and its draft. The environment announces
 * every session a deletion takes, each child before its parent, so the
 * client mirrors no cascade (docs/sync-foundations.md §3.6 row 12).
 */
function removeSession(state: EnvironmentState, sessionId: string): EnvironmentState {
  const removed = new Set([sessionId])
  if (!(sessionId in state.sessions)) return removeSessionDrafts(state, removed)
  const sessionCursors = { ...state.cursors.sessions }
  delete sessionCursors[sessionId]
  const sessions = { ...state.sessions }
  const threads = { ...state.threads }
  for (const id of removed) {
    for (const threadId of sessions[id]?.threadIds ?? []) delete threads[threadId]
    delete sessions[id]
  }
  const clearActive = state.activeSessionId !== null && removed.has(state.activeSessionId)
  return {
    ...removeSessionDrafts(state, removed),
    sessions,
    sessionOrder: state.sessionOrder.filter((id) => !removed.has(id)),
    threads,
    cursors: { ...state.cursors, sessions: sessionCursors },
    activeSessionId: clearActive ? null : state.activeSessionId,
    activeThreadId: clearActive ? null : state.activeThreadId,
    sessionOpenFailure:
      state.sessionOpenFailure && removed.has(state.sessionOpenFailure.sessionId)
        ? null
        : state.sessionOpenFailure,
  }
}

/**
 * Fold one live event into the state. Branches keyed by resource ID
 * (sessions, turns, tools, interactions) are idempotent, so a replayed event
 * cannot double-apply. Delta events (`message.delta`, `message.reasoning`)
 * append and are not; the transport de-duplicates those by cursor at the
 * snapshot/replay boundary.
 */
export function applyEvent(state: EnvironmentState, event: ProofEvent): EnvironmentState {
  switch (event.name) {
    case 'workspace.updated':
      return upsertWorkspace(state, event.payload.workspace)
    case 'workspace.removed':
      // Its sessions went, and its drafts were detached, on events before it (row 13).
      return detachWorkspaceEdits(
        applyWorkspaceRemoved(state, event.payload.workspaceId),
        event.payload.workspaceId,
      )
    case 'session.created':
      // The whole row, provider and time included (§4.7.2). Its workspace's
      // recency comes on the environment's own `workspace.updated` (§4.7.1).
      return upsertSession(state, event.payload.session)
    case 'session.updated': {
      const session = state.sessions[event.payload.sessionId]
      if (!session) return state
      const {
        title,
        status,
        updatedAt,
        settledAt,
        pinnedAt,
        cookingAt,
        doneAt,
        backgroundTasks,
        pullRequests,
        workspaceId,
      } = event.payload
      const {
        backgroundTasks: heldTasks,
        pullRequests: heldPullRequests,
        waitingOn: heldWaitingOn,
        inBackground: heldInBackground,
        ...held
      } = session
      // A status event says what goes with its status, so one that leaves
      // these out (an older environment) clears them.
      const restated = status !== undefined
      const next: SessionSummary = {
        ...held,
        ...backgroundOf(backgroundTasks, heldTasks),
        ...pullRequestsOf(pullRequests, heldPullRequests),
        ...activityOf(
          status ?? session.status,
          event.payload.waitingOn !== undefined
            ? event.payload.waitingOn
            : restated
              ? null
              : heldWaitingOn,
          event.payload.inBackground !== undefined
            ? event.payload.inBackground
            : restated
              ? false
              : heldInBackground,
        ),
        ...(event.payload.titleSource ? { titleSource: event.payload.titleSource } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(settledAt !== undefined ? { settledAt } : {}),
        ...(pinnedAt !== undefined ? { pinnedAt } : {}),
        ...(cookingAt !== undefined ? { cookingAt } : {}),
        ...(doneAt !== undefined ? { doneAt } : {}),
        // A session its agent moved to another project now lists under it.
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        // The session's place moves only when the environment says so (§4.7.1).
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      }
      // An event that restates what the client already holds (the echo of a
      // command whose answer it applied) must not hand every reader a new
      // session: the whole sidebar would render again for nothing.
      return sameSummary(session, next)
        ? state
        : { ...state, sessions: { ...state.sessions, [session.sessionId]: next } }
    }
    case 'session.composer.updated': {
      // Announced only through the sidebar list: a session this client has
      // not listed yet picks its selection up with the listing.
      const session = state.sessions[event.payload.sessionId]
      if (!session || (session.composer && sameJson(session.composer, event.payload.composer))) {
        return state
      }
      return {
        ...state,
        sessions: {
          ...state.sessions,
          [session.sessionId]: { ...session, composer: event.payload.composer },
        },
      }
    }
    case 'composer.listing.updated': {
      // Which chat said so is the server's, for deciding the next report.
      const { workspaceId, providerId, sourceSessionId: _source, ...changed } = event.payload
      if (!state.workspaces[workspaceId]) return state
      const held = state.composerListings[workspaceId]
      return {
        ...state,
        composerListings: {
          ...state.composerListings,
          [workspaceId]: {
            ...held,
            [providerId]: {
              listing: { ...held?.[providerId]?.listing, ...changed },
              updatedAt: event.timestamp,
            },
          },
        },
      }
    }
    case 'composer.preferences.updated':
      // A workspace this client no longer lists must not get a preference back.
      return state.workspaces[event.payload.workspaceId]
        ? applyComposerPreference(
            state,
            event.payload,
            event.payload.preference,
            event.payload.revision,
          )
        : state
    case 'provider.catalog.updated': {
      // Only a loaded catalog is patched; an unloaded one reads the profile
      // with `provider.catalog.get`, which also brings the health it needs.
      const profile = event.payload.profile
      const provider = state.providers[profile.providerId]
      if (!provider || (provider.profile && sameJson(provider.profile, profile))) return state
      return {
        ...state,
        providers: { ...state.providers, [profile.providerId]: { ...provider, profile } },
      }
    }
    case 'session.deleted':
      return removeSession(state, event.payload.sessionId)
    case 'draft.saved':
      return applyDraftSaved(state, event.payload.draft)
    case 'draft.deleted':
      return applyDraftDeleted(state, event.payload)
    case 'thread.created':
      return ensureThread(state, event.payload.thread)
    default:
      break
  }

  const scope = event.scope
  if (scope.type !== 'thread') return state
  const thread: Thread = { threadId: scope.threadId, sessionId: scope.sessionId }

  switch (event.name) {
    case 'turn.started':
      return patchThread(state, thread, (current) => applyStart(current, event.payload))
    case 'message.delta':
      return patchThread(state, thread, (current) =>
        foldSteeredMessage(foldProtocolEvent(current, event), event.payload),
      )
    case 'turn.completed':
    case 'turn.interrupted':
    case 'turn.failed':
    case 'message.reasoning':
    case 'tool.updated':
    case 'turn.notice.recorded':
      return patchThread(state, thread, (current) => foldProtocolEvent(current, event))
    case 'turn.notice':
      // The newest says where the provider has got to; one per turn.
      return patchThread(state, thread, (current) => ({
        ...current,
        liveNotices: [
          ...current.liveNotices.filter((notice) => notice.turnId !== event.payload.turnId),
          event.payload,
        ],
      }))
    case 'turn.notice.cleared':
      return patchThread(state, thread, (current) =>
        current.liveNotices.some((notice) => notice.turnId === event.payload.turnId)
          ? {
              ...current,
              liveNotices: current.liveNotices.filter(
                (notice) => notice.turnId !== event.payload.turnId,
              ),
            }
          : current,
      )
    case 'interaction.requested':
      return patchThread(state, thread, (current) => {
        if (!current.turns.some((turn) => turn.turnId === event.payload.turnId)) return current
        const pending: PendingInteraction = {
          sessionId: thread.sessionId,
          threadId: thread.threadId,
          turnId: event.payload.turnId,
          interaction: event.payload.interaction,
        }
        const updated = setTurnState(current, event.payload.turnId, event.payload.turnState)
        return {
          ...updated,
          interactions: upsertById(
            updated.interactions,
            (item) => item.interaction.interactionId,
            pending,
          ),
        }
      })
    case 'interaction.resolved':
    case 'interaction.expired':
    case 'interaction.cancelled':
      return patchThread(state, thread, (current) =>
        setTurnState(
          dropInteraction(current, event.payload.response.interactionId),
          event.payload.turnId,
          event.payload.turnState,
        ),
      )
    case 'thread.listing.updated':
      // A field the event does not name stays as held.
      return patchThread(state, thread, (current) => {
        const listing = share(current.listing, { ...current.listing, ...event.payload })
        return listing === current.listing ? current : { ...current, listing }
      })
    case 'subagent.updated':
      // Whole every time: the newest wins, so a repeat or a late arrival changes nothing.
      return patchThread(state, thread, (current) => {
        const subagents = fileSubagent(current.subagents, event.payload.subagent)
        if (subagents === current.subagents) return current
        const order = placeSubagent(current, event.payload.subagent)
        return { ...current, subagents, ...(order ? { order } : {}) }
      })
    case 'thread.queue.updated':
      // The whole queue every time: replaced, so a repeat changes nothing.
      return patchThread(state, thread, (current) => {
        const queue = share(current.queue, event.payload)
        return queue === current.queue ? current : withQueue(current, queue)
      })
    default:
      return state
  }
}

/**
 * Replace a scope with its snapshot (docs/sync-foundations.md §6.2). Only the
 * server-owned part is replaced: drafts, selection, connection and the
 * pending overlay stay, and unchanged objects keep their identity.
 *
 * - **Environment:** the environment, workspaces, sessions and their orders,
 *   composer preferences, provider profiles and workspace listings. Threads
 *   of sessions that no longer exist go, with their cursors.
 * - **Session:** its summary and its thread list.
 * - **Thread:** turns, messages, reasoning, tools, notices, order, pending
 *   requests, listing and queue. The client's own echoes are settled against it; live
 *   notices start over (the transport places held transients after it).
 *
 * The scope's cursor moves here too, in the same update as what it describes.
 */
export function applySnapshot(state: EnvironmentState, snapshot: ScopeSnapshot): EnvironmentState {
  const scope = snapshot.cursor.scope
  if (scope.type === 'environment') {
    return applyCursor(
      replaceEnvironment(
        state,
        (snapshot as Extract<ScopeSnapshot, { cursor: { scope: { type: 'environment' } } }>).state,
      ),
      scope,
      snapshot.cursor,
    )
  }
  if (scope.type === 'session') {
    const { session, threads } = (
      snapshot as Extract<ScopeSnapshot, { cursor: { scope: { type: 'session' } } }>
    ).state
    let next = upsertSession(
      state,
      session,
      threads.map((thread) => thread.threadId),
    )
    for (const thread of threads) next = ensureThread(next, thread)
    return applyCursor(next, scope, snapshot.cursor)
  }
  const snapshotState = (
    snapshot as Extract<ScopeSnapshot, { cursor: { scope: { type: 'thread' } } }>
  ).state
  const thread = snapshotState.thread
  const withThread = ensureThread(state, thread)
  const existing = withThread.threads[thread.threadId]!
  const messages = shareById(existing.messages, snapshotState.messages, (item) => item.messageId)
  const replaced: ThreadState = {
    ...createThreadState(share(existing.thread, thread), 'ready'),
    // Which messages were this client's echoes is the client's own
    // knowledge, settled by the turns the snapshot holds.
    ...reconcileOutbox(existing, snapshotState.turns, snapshotState.messages, snapshotState.order),
    cursor: share(existing.cursor, snapshot.cursor),
    turns: shareById(existing.turns, snapshotState.turns, (item) => item.turnId),
    messages,
    reasoning: shareById(existing.reasoning, snapshotState.reasoning, (item) => item.messageId),
    tools: shareById(existing.tools, snapshotState.tools, (item) => item.toolCallId),
    notices: shareById(existing.notices, snapshotState.notices, (item) => item.noticeId),
    order: share(existing.order, snapshotState.order),
    interactions: shareById(
      existing.interactions,
      snapshotState.interactions.map((item) => ({
        sessionId: thread.sessionId,
        threadId: thread.threadId,
        turnId: item.turnId,
        interaction: item.interaction,
      })),
      (item) => item.interaction.interactionId,
    ),
    listing: share(existing.listing, snapshotState.listing),
    queue: share(existing.queue, snapshotState.queue),
  }
  const subagents = subagentsStated(existing.subagents, snapshotState.subagents)
  if (subagents) replaced.subagents = subagents
  const steered = steeredIn(existing.steeredQueueIds, replaced.queue)
  if (steered) replaced.steeredQueueIds = steered
  return { ...withThread, threads: { ...withThread.threads, [thread.threadId]: replaced } }
}

type EnvironmentSnapshotState = Extract<
  ScopeSnapshot,
  { cursor: { scope: { type: 'environment' } } }
>['state']

function replaceEnvironment(
  state: EnvironmentState,
  snapshot: EnvironmentSnapshotState,
): EnvironmentState {
  const workspaces: EnvironmentState['workspaces'] = {}
  for (const workspace of snapshot.workspaces) {
    workspaces[workspace.workspaceId] = share(state.workspaces[workspace.workspaceId], workspace)
  }
  const sessions: EnvironmentState['sessions'] = {}
  for (const session of snapshot.sessions) {
    const existing = state.sessions[session.sessionId]
    sessions[session.sessionId] = share(existing, {
      ...(session as SessionSummary),
      threadIds: existing?.threadIds ?? [],
    })
  }
  const threads: EnvironmentState['threads'] = {}
  for (const [threadId, thread] of Object.entries(state.threads)) {
    if (sessions[thread.thread.sessionId]) threads[threadId] = thread
  }
  const sessionCursors: EnvironmentState['cursors']['sessions'] = {}
  for (const [sessionId, cursor] of Object.entries(state.cursors.sessions)) {
    if (sessions[sessionId]) sessionCursors[sessionId] = cursor
  }
  const composerPreferences: EnvironmentState['composerPreferences'] = {}
  const composerRevisions: EnvironmentState['composerRevisions'] = {}
  for (const entry of snapshot.preferences) {
    composerPreferences[entry.workspaceId] = {
      ...composerPreferences[entry.workspaceId],
      [entry.providerId]: share(
        state.composerPreferences[entry.workspaceId]?.[entry.providerId],
        entry.preference,
      ),
    }
    composerRevisions[entry.workspaceId] = {
      ...composerRevisions[entry.workspaceId],
      [entry.providerId]: entry.revision,
    }
  }
  const composerListings: EnvironmentState['composerListings'] = {}
  for (const { workspaceId, providerId, listing, updatedAt } of unpackComposerListings(
    snapshot.listings,
  )) {
    composerListings[workspaceId] = {
      ...composerListings[workspaceId],
      [providerId]: { listing, updatedAt },
    }
  }
  const profiles = new Map(
    snapshot.providerProfiles.map((profile) => [profile.providerId, profile]),
  )
  const providers: EnvironmentState['providers'] = {}
  for (const [providerId, provider] of Object.entries(state.providers)) {
    const profile = profiles.get(providerId)
    const { profile: held, ...rest } = provider
    providers[providerId] = share(
      provider,
      profile ? { ...rest, profile: share(held, profile) } : rest,
    )
  }
  const activeGone = state.activeSessionId !== null && !sessions[state.activeSessionId]
  return {
    ...state,
    environment: share(state.environment ?? undefined, snapshot.environment),
    workspaces: share(state.workspaces, workspaces),
    workspaceOrder: share(
      state.workspaceOrder,
      snapshot.workspaces.map((workspace) => workspace.workspaceId),
    ),
    sessions: share(state.sessions, sessions),
    sessionOrder: share(
      state.sessionOrder,
      snapshot.sessions.map((session) => session.sessionId),
    ),
    threads:
      Object.keys(threads).length === Object.keys(state.threads).length ? state.threads : threads,
    cursors: { ...state.cursors, sessions: share(state.cursors.sessions, sessionCursors) },
    composerPreferences: share(state.composerPreferences, composerPreferences),
    composerRevisions: share(state.composerRevisions, composerRevisions),
    composerListings: share(state.composerListings, composerListings),
    providers: share(state.providers, providers),
    activeSessionId: activeGone ? null : state.activeSessionId,
    activeThreadId: activeGone ? null : state.activeThreadId,
  }
}

/** The cursor kept for a scope. Never another scope's, or another environment's. */
export function selectCursor(state: EnvironmentState, scope: SubscriptionScope): Cursor | null {
  const cursor =
    scope.type === 'environment'
      ? state.cursors.environment
      : scope.type === 'session'
        ? state.cursors.sessions[scope.sessionId]
        : state.threads[scope.threadId]?.cursor
  return cursor && sameScope(cursor.scope, scope) ? cursor : null
}

/**
 * Keep a scope's cursor, or forget it (`null`). A cursor is a promise that the
 * copy holds everything up to it, so it is kept only beside the copy it
 * describes: with no such session or thread there is nothing to write on.
 * An unchanged cursor keeps the state's identity.
 */
export function applyCursor(
  state: EnvironmentState,
  scope: SubscriptionScope,
  cursor: Cursor | null,
): EnvironmentState {
  const held = selectCursor(state, scope)
  if (held?.epoch === cursor?.epoch && held?.sequence === cursor?.sequence) return state
  if (scope.type === 'environment') {
    return { ...state, cursors: { ...state.cursors, environment: cursor } }
  }
  if (scope.type === 'session') {
    if (!state.sessions[scope.sessionId]) return state
    const sessions = { ...state.cursors.sessions }
    if (cursor) sessions[scope.sessionId] = cursor
    else delete sessions[scope.sessionId]
    return { ...state, cursors: { ...state.cursors, sessions } }
  }
  const thread = state.threads[scope.threadId]
  if (!thread) return state
  const next = { ...thread }
  if (cursor) next.cursor = cursor
  else delete next.cursor
  return { ...state, threads: { ...state.threads, [scope.threadId]: next } }
}

/** One durable record and the cursor it moves, in one update. */
export function applyRecord(state: EnvironmentState, record: DurableEvent): EnvironmentState {
  return applyCursor(applyEvent(state, record.event), record.cursor.scope, record.cursor)
}

/**
 * Live notices are never stored, so a catch-up starts them over whichever way
 * it answers: a chat caught up by replay shows what a fresh load shows, none,
 * and the transport places held transients after the answer. One whose end was
 * missed in a gap goes here too.
 */
export function applyLiveNoticesCleared(
  state: EnvironmentState,
  threadId: string,
): EnvironmentState {
  const thread = state.threads[threadId]
  if (!thread || thread.liveNotices.length === 0) return state
  return { ...state, threads: { ...state.threads, [threadId]: { ...thread, liveNotices: [] } } }
}

/** A thread's catch-up started or ended. Nothing else moves, so no chat renders for it. */
export function applyCatchingUp(
  state: EnvironmentState,
  threadId: string,
  catchingUp: boolean,
): EnvironmentState {
  if ((state.catchingUp[threadId] === true) === catchingUp) return state
  const threads = { ...state.catchingUp }
  if (catchingUp) threads[threadId] = true
  else delete threads[threadId]
  return { ...state, catchingUp: threads }
}

/**
 * `session.open` loads identities only; the thread's snapshot brings the
 * transcript. The answer is a read with a stated position, on two streams: its
 * summary changes on the environment's, its thread list on the session's. Each
 * part applies unless its stream is already past the read, in which case what
 * is held includes everything the read saw and more. A session the
 * environment's stream has moved past and no longer holds was deleted since.
 * Hosts with no streams state no position, and always apply.
 */
export function applySessionOpen(
  state: EnvironmentState,
  payload: Omit<ProofResponse<'session.open'>['payload'], 'at'> & {
    at?: ProofResponse<'session.open'>['payload']['at']
  },
): EnvironmentState {
  const { session, at } = payload
  const threadIds = payload.threads.map((thread) => thread.threadId)
  const summary = !at || placeRead(state.cursors.environment, at.environment) === 'apply'
  const list = !at || placeRead(state.cursors.sessions[session.sessionId], at.session) === 'apply'
  const held = state.sessions[session.sessionId]
  if (!summary && !held) return state
  let next = state
  if (summary) next = upsertSession(next, session, list ? threadIds : undefined)
  else if (list && !sameIds(held!.threadIds, threadIds)) {
    next = {
      ...next,
      sessions: { ...next.sessions, [session.sessionId]: { ...held!, threadIds } },
    }
  }
  for (const thread of payload.threads) {
    const current = next.threads[thread.threadId]
    next = {
      ...next,
      threads: {
        ...next.threads,
        [thread.threadId]: current
          ? { ...current, thread, hydration: current.hydration === 'ready' ? 'ready' : 'loading' }
          : createThreadState(thread, 'loading'),
      },
    }
  }
  // The server summary is authoritative while history is still loading.
  return next
}

/**
 * Settle the echoes whose turns the environment has, by command id
 * (`Turn.commandId`; docs/sync-foundations.md §3.6 rows 21 and 22). A send
 * whose connection dropped is reported as failed although its turn may well
 * have started; a snapshot or history page that brings that turn back ends
 * the echo, pending or failed, and records which message took its place, the
 * way a `turn.started` does.
 */
function reconcileOutbox(
  current: ThreadState,
  turns: readonly Turn[],
  messages: readonly Message[],
  order: readonly ActivityRef[],
): Pick<ThreadState, 'outbox' | 'confirmedEchoes'> {
  const unchanged = {
    outbox: current.outbox,
    ...(current.confirmedEchoes ? { confirmedEchoes: current.confirmedEchoes } : {}),
  }
  if (current.outbox.length === 0) return unchanged
  const started = new Map<string, Turn>()
  for (const turn of turns) if (turn.commandId) started.set(turn.commandId, turn)
  const confirmedEchoes = { ...current.confirmedEchoes }
  const outbox = current.outbox.filter((entry) => {
    const turn = started.get(entry.commandId)
    if (!turn) return true
    // The prompt, not a message steered into the turn after it.
    const prompt = selectTurnPrompt(messages, turn.turnId, order)
    if (prompt) confirmedEchoes[prompt.messageId] = entry.commandId
    return false
  })
  return outbox.length === current.outbox.length ? unchanged : { outbox, confirmedEchoes }
}

/**
 * A turn's start, as `turn.started` states it: the turn, its prompt, and the
 * echo its command id settles, with the message recorded as that echo's (see
 * `confirmedEchoes`). A start the thread already holds (a replayed tail) is
 * no change: the turn may have moved on since.
 */
function applyStart(current: ThreadState, payload: TurnStarted): ThreadState {
  const commandId = payload.commandId ?? payload.turn.commandId
  const outbox = commandId
    ? current.outbox.filter((entry) => entry.commandId !== commandId)
    : current.outbox
  const known = current.turns.some((turn) => turn.turnId === payload.turn.turnId)
  const turns = known ? current.turns : [...current.turns, payload.turn]
  // A turn the provider began by itself has no prompt: a background task
  // finished and the agent is acting on the result.
  const { userMessage } = payload
  const settled = outbox.length !== current.outbox.length
  if (!userMessage) {
    return known && !settled ? current : { ...current, turns, ...(settled ? { outbox } : {}) }
  }
  // A steered message's own turn, or one given back and run next: its prompt
  // takes the row the message already had in the conversation.
  const steered = !!commandId && !!current.steeredQueueIds?.includes(commandId)
  return {
    ...current,
    turns,
    messages: upsertById(current.messages, (message) => message.messageId, userMessage),
    order: placeActivity(current.order, {
      kind: 'message',
      id: userMessage.messageId,
      turnId: payload.turn.turnId,
    }),
    ...(settled ? { outbox } : {}),
    ...(settled || steered
      ? { confirmedEchoes: { ...current.confirmedEchoes, [userMessage.messageId]: commandId! } }
      : {}),
  }
}

/**
 * The steered ones among `queue`'s messages, given those already known: each
 * one the environment holds for the agent, and each known one still waiting.
 * Undefined when there are none; `previous` itself when nothing changed.
 */
function steeredIn(
  previous: readonly string[] | undefined,
  queue: ThreadQueue,
): readonly string[] | undefined {
  const ids = queue.items
    .filter((item) => item.delivery === 'steering' || previous?.includes(item.queueItemId))
    .map((item) => item.queueItemId)
  if (ids.length === 0) return undefined
  return previous && shallowEqualArray(previous, ids) ? previous : ids
}

const NO_SUBAGENTS: readonly Subagent[] = []

const instant = (iso: string) => {
  const at = Date.parse(iso)
  return Number.isNaN(at) ? 0 : at
}

/** Oldest start first, then by id, so every client lists a thread's subagents alike. */
function byStart(left: Subagent, right: Subagent): number {
  return (
    instant(left.startedAt) - instant(right.startedAt) ||
    (left.subagentId < right.subagentId ? -1 : left.subagentId > right.subagentId ? 1 : 0)
  )
}

/**
 * The order with a newly filed subagent placed where its call happened, as the
 * environment places it when it files the record: a runtime claims a native
 * subagent's call, so no tool row holds that place. Undefined when the order
 * needs nothing: a record already held, one with no call, or one whose call
 * has its own row (our spawn tool's).
 */
function placeSubagent(current: ThreadState, subagent: Subagent): ActivityRef[] | undefined {
  const callId = subagent.toolCallId
  if (!callId) return undefined
  if (current.subagents?.some((item) => item.subagentId === subagent.subagentId)) return undefined
  if (current.tools.some((tool) => tool.toolCallId === callId)) return undefined
  const order = placeActivity(current.order, { kind: 'tool', id: callId, turnId: subagent.turnId })
  return order === current.order ? undefined : order
}

/**
 * A thread's subagents with `next` filed by its id. A record older than the
 * one held is ignored (they travel whole, so the newest says everything), and
 * one that says what is held changes nothing: the list a reader holds stays.
 */
export function fileSubagent(
  held: readonly Subagent[] | undefined,
  next: Subagent,
): readonly Subagent[] {
  const list = held ?? NO_SUBAGENTS
  const index = list.findIndex((item) => item.subagentId === next.subagentId)
  if (index === -1) return [...list, next].sort(byStart)
  const current = list[index]!
  if (instant(next.updatedAt) < instant(current.updatedAt)) return list
  const shared = share(current, next)
  if (shared === current) return list
  const copy = list.slice()
  copy[index] = shared
  return copy.sort(byStart)
}

/**
 * The subagents a thread snapshot states, each kept as held when what is held
 * is newer. Undefined when the snapshot says nothing (an older environment)
 * and nothing is held.
 */
function subagentsStated(
  held: readonly Subagent[] | undefined,
  stated: readonly Subagent[] | undefined,
): readonly Subagent[] | undefined {
  if (!stated) return held
  const heldById = new Map((held ?? NO_SUBAGENTS).map((item) => [item.subagentId, item]))
  const merged = stated
    .map((item) => {
      const current = heldById.get(item.subagentId)
      return current && instant(current.updatedAt) > instant(item.updatedAt)
        ? current
        : share(current, item)
    })
    .sort(byStart)
  return held && shallowEqualArray(held, merged) ? held : merged
}

/** The thread with `queue` as its queue, and its steered messages followed. */
function withQueue(current: ThreadState, queue: ThreadQueue): ThreadState {
  const steered = steeredIn(current.steeredQueueIds, queue)
  const next: ThreadState = { ...current, queue }
  if (steered) next.steeredQueueIds = steered
  else delete next.steeredQueueIds
  return next
}

/**
 * A steered message the agent took into the running turn arrives as a user
 * message carrying the message's id: it keeps the row it already had.
 */
function foldSteeredMessage(
  current: ThreadState,
  payload: { messageId: string; role: string },
): ThreadState {
  const { messageId } = payload
  if (payload.role !== 'user' || !current.steeredQueueIds?.includes(messageId)) return current
  if (current.confirmedEchoes?.[messageId] === messageId) return current
  return { ...current, confirmedEchoes: { ...current.confirmedEchoes, [messageId]: messageId } }
}

/**
 * A created session's chat as its `session.create` answer described it:
 * shown by the overlay until the chat itself holds the first turn
 * (overlay.ts). Built over what the client holds of the thread, if anything.
 */
export function provisionalThread(
  thread: Thread,
  firstTurn: TurnStart,
  held?: ThreadState,
): ThreadState {
  const base = held ?? createThreadState(thread, 'ready')
  const turns = upsertById(base.turns, (item) => item.turnId, firstTurn.turn)
  const { userMessage } = firstTurn
  return {
    ...base,
    hydration: 'ready',
    turns,
    ...(userMessage
      ? {
          messages: upsertById(base.messages, (message) => message.messageId, userMessage),
          order: placeActivity(base.order, {
            kind: 'message',
            id: userMessage.messageId,
            turnId: firstTurn.turn.turnId,
          }),
        }
      : {}),
  }
}

/** A session as `upsertSession` files it, for the overlay's created sessions. */
export const withSessionUpserted = (
  state: EnvironmentState,
  session: ProtocolSessionSummary,
  threadIds?: readonly string[],
) => upsertSession(state, session, threadIds)

/**
 * Echo a send locally before the environment has answered. A repeat of a
 * command id — a retry — reuses its row and clears the previous failure
 * instead of adding a second one.
 */
export function applyTurnSending(
  state: EnvironmentState,
  thread: Thread,
  send: { commandId: string; text: string; artifactIds?: string[]; held?: boolean },
): EnvironmentState {
  return patchThread(state, thread, (current) => {
    // A retry of a send whose turn this client already holds: the answer
    // comes from the environment's log and no event follows, so there is
    // nothing to echo.
    if (current.turns.some((turn) => turn.commandId === send.commandId)) return current
    const waited =
      send.held || current.outbox.some((item) => item.commandId === send.commandId && item.waited)
    const entry: OutboxEntry = {
      commandId: send.commandId,
      text: send.text,
      ...(send.artifactIds?.length ? { artifactIds: send.artifactIds } : {}),
      status: send.held ? 'held' : 'pending',
      ...(waited ? { waited: true as const } : {}),
    }
    return { ...current, outbox: upsertById(current.outbox, (item) => item.commandId, entry) }
  })
}

/** A held send leaves the device. Its row keeps showing it waits until it is taken. */
export function applyTurnSendReleased(
  state: EnvironmentState,
  thread: Thread,
  commandId: string,
): EnvironmentState {
  if (!state.threads[thread.threadId]) return state
  return patchThread(state, thread, (current) => {
    const entry = current.outbox.find((item) => item.commandId === commandId)
    if (entry?.status !== 'held') return current
    return {
      ...current,
      outbox: upsertById(current.outbox, (item) => item.commandId, {
        ...entry,
        status: 'pending',
      }),
    }
  })
}

/** Mark an echoed send failed, keeping it on screen with the reason. */
export function applyTurnSendFailed(
  state: EnvironmentState,
  thread: Thread,
  commandId: string,
  message: string,
): EnvironmentState {
  // A chat deleted meanwhile took its sends with it; a failure names no thread to bring back.
  if (!state.threads[thread.threadId]) return state
  return patchThread(state, thread, (current) => {
    const entry = current.outbox.find((item) => item.commandId === commandId)
    if (!entry) return current
    return {
      ...current,
      outbox: upsertById(current.outbox, (item) => item.commandId, {
        ...entry,
        status: 'failed',
        error: message,
      }),
    }
  })
}

/**
 * A created session, from the command's answer. That answer arrives before the
 * `session.created` event, so it carries the announcement time: without it the
 * session would be listed as the oldest, at the bottom of the sidebar, and move
 * to the top once the event came. With it the event restates what is held.
 *
 * The answer is a bare `Session`; the caller fills the summary's required
 * fields from what it already has, the provider it asked for and the
 * announcement time, until the `pending.creates` overlay replaces this writer
 * (docs/sync-foundations.md §4.7.2, decision D7).
 */
export function applySessionCreated(
  state: EnvironmentState,
  payload: { session: Session; thread: Thread; announcedAt: string },
  providerId: string,
): EnvironmentState {
  const { announcedAt } = payload
  const existing = state.sessions[payload.session.sessionId]
  const upserted = upsertSession(
    state,
    {
      ...payload.session,
      providerId,
      // An event that already arrived is newer than this answer: keep what it said.
      ...(existing
        ? {
            status: existing.status,
            updatedAt: existing.updatedAt,
            settledAt: existing.settledAt ?? null,
            ...(existing.pinnedAt ? { pinnedAt: existing.pinnedAt } : {}),
            ...(existing.cookingAt ? { cookingAt: existing.cookingAt } : {}),
            doneAt: existing.doneAt ?? null,
            ...(existing.backgroundTasks ? { backgroundTasks: existing.backgroundTasks } : {}),
            ...(existing.pullRequests ? { pullRequests: existing.pullRequests } : {}),
            ...(existing.subagent ? { subagent: existing.subagent } : {}),
            ...(existing.waitingOn ? { waitingOn: existing.waitingOn } : {}),
            ...(existing.inBackground ? { inBackground: existing.inBackground } : {}),
          }
        : { status: 'idle' as const, updatedAt: announcedAt, settledAt: null, doneAt: null }),
    },
    [payload.thread.threadId],
  )
  const withSession = upserted
  if (withSession.threads[payload.thread.threadId]) return withSession
  return {
    ...withSession,
    threads: {
      ...withSession.threads,
      [payload.thread.threadId]: createThreadState(payload.thread, 'ready'),
    },
  }
}

export function applyWorkspaceList(
  state: EnvironmentState,
  workspaces: readonly Workspace[],
): EnvironmentState {
  let next = state
  for (const workspace of workspaces) next = upsertWorkspace(next, workspace)
  return next
}

/**
 * Drop a workspace and what is read per workspace. Its sessions and drafts
 * are not touched here: the environment announces each change to them.
 */
export function applyWorkspaceRemoved(
  state: EnvironmentState,
  workspaceId: string,
): EnvironmentState {
  if (!state.workspaces[workspaceId]) return state
  const workspaces = { ...state.workspaces }
  delete workspaces[workspaceId]
  const composerPreferences = { ...state.composerPreferences }
  delete composerPreferences[workspaceId]
  const composerRevisions = { ...state.composerRevisions }
  delete composerRevisions[workspaceId]
  const composerListings = { ...state.composerListings }
  delete composerListings[workspaceId]
  return {
    ...state,
    workspaces,
    workspaceOrder: state.workspaceOrder.filter((id) => id !== workspaceId),
    composerPreferences,
    composerRevisions,
    composerListings,
  }
}

const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

/**
 * The catalog is a whole read, not a patch: a provider the environment no
 * longer lists is dropped. Unchanged entries keep their identity so a refresh
 * does not re-render every picker.
 */
export function applyProviderCatalog(
  state: EnvironmentState,
  catalog: readonly ProviderCatalogEntry[],
): EnvironmentState {
  const providers: Record<string, ProviderCatalogEntry> = {}
  for (const entry of catalog) {
    const existing = state.providers[entry.id]
    providers[entry.id] = existing && sameJson(existing, entry) ? existing : entry
  }
  const providerOrder = Object.keys(providers)
  const unchanged =
    shallowEqualArray(providerOrder, state.providerOrder) &&
    providerOrder.every((id) => providers[id] === state.providers[id])
  return unchanged ? state : { ...state, providers, providerOrder }
}

/**
 * The handshake's provider list: who exists and how healthy they are, without
 * composer profiles. A profile this client already read is kept, so a
 * reconnect does not blank the pickers until the next catalog read lands.
 */
export function applyProviderBootstrap(
  state: EnvironmentState,
  bootstrap: readonly ProviderBootstrap[],
): EnvironmentState {
  return applyProviderCatalog(
    state,
    bootstrap.map((entry) => {
      const profile = state.providers[entry.id]?.profile
      return profile ? { ...entry, profile } : entry
    }),
  )
}

/** One provider's health moved. A provider this client does not list is ignored. */
export function applyProviderHealth(
  state: EnvironmentState,
  providerId: string,
  health: ProviderHealth,
): EnvironmentState {
  const provider = state.providers[providerId]
  if (!provider || sameJson(provider.health, health)) return state
  return { ...state, providers: { ...state.providers, [providerId]: { ...provider, health } } }
}

/** One provider's usage limits moved. A provider this client does not list is ignored. */
export function applyProviderLimits(
  state: EnvironmentState,
  providerId: string,
  limits: ProviderLimits,
): EnvironmentState {
  const provider = state.providers[providerId]
  if (!provider || sameJson(provider.limits, limits)) return state
  return { ...state, providers: { ...state.providers, [providerId]: { ...provider, limits } } }
}

/** A provider's sign-in state as the environment stated it: the whole state
 * each time, so the newest statement simply replaces the held one. */
export function applyProviderAuth(
  state: EnvironmentState,
  auth: ProviderAuthState,
): EnvironmentState {
  const held = state.providerAuth?.[auth.providerId]
  if (held && sameJson(held, auth)) return state
  return { ...state, providerAuth: { ...state.providerAuth, [auth.providerId]: auth } }
}

/** Where `state.pullRequestDetails` keeps a pull request. */
export const pullRequestDetailKey = (pullRequest: { repository: string; number: number }) =>
  `${pullRequest.repository}#${pullRequest.number}`

/** `getPullRequest`'s answer: the environment stating the pull request in full (I10). */
export function applyPullRequestDetail(
  state: EnvironmentState,
  detail: PullRequestDetail,
): EnvironmentState {
  const key = pullRequestDetailKey(detail)
  const held = state.pullRequestDetails?.[key]
  if (held && sameJson(held, detail)) return state
  return { ...state, pullRequestDetails: { ...state.pullRequestDetails, [key]: detail } }
}

/**
 * Whether a held detail still says what the summary says. The summary's
 * `syncedAt` moves only when the environment read something new, so a
 * detail read at or after it is current.
 */
export function pullRequestDetailIsCurrent(
  summary: PullRequestSummary,
  detail: PullRequestDetail | undefined,
): boolean {
  if (!detail) return false
  // Never read yet: the detail holds all there is until a read lands.
  if (summary.syncedAt === null) return true
  if (detail.syncedAt === null) return false
  return Date.parse(detail.syncedAt) >= Date.parse(summary.syncedAt)
}

/** A probe answers with the whole provider entry, minus the composer profile. */
export function applyProviderProbe(
  state: EnvironmentState,
  probed: ProviderBootstrap,
): EnvironmentState {
  const existing = state.providers[probed.id]
  const next: ProviderCatalogEntry = existing?.profile
    ? { ...probed, profile: existing.profile }
    : probed
  if (existing && sameJson(existing, next)) return state
  return {
    ...state,
    providers: { ...state.providers, [probed.id]: next },
    providerOrder: existing ? state.providerOrder : [...state.providerOrder, probed.id],
  }
}

/** Replaces the remembered choice for one workspace and provider. */
/**
 * A preference as the server stated it at `revision`, from an event or a read
 * answer. Ordered by the server's number, never by arrival: an older or equal
 * revision changes nothing (docs/sync-foundations.md §3.2, §4.7.10).
 */
export function applyComposerPreference(
  state: EnvironmentState,
  target: { workspaceId: string; providerId: string },
  preference: WorkspaceComposerPreference,
  revision: number,
): EnvironmentState {
  const held = state.composerRevisions[target.workspaceId]?.[target.providerId]
  if (held !== undefined && held >= revision) return state
  const workspace = state.composerPreferences[target.workspaceId]
  const same = workspace?.[target.providerId] && sameJson(workspace[target.providerId], preference)
  return {
    ...state,
    composerPreferences: same
      ? state.composerPreferences
      : {
          ...state.composerPreferences,
          [target.workspaceId]: { ...workspace, [target.providerId]: preference },
        },
    composerRevisions: {
      ...state.composerRevisions,
      [target.workspaceId]: {
        ...state.composerRevisions[target.workspaceId],
        [target.providerId]: revision,
      },
    },
  }
}

export function applySessionRemoved(state: EnvironmentState, sessionId: string): EnvironmentState {
  return removeSession(state, sessionId)
}

export function applySessionTitle(
  state: EnvironmentState,
  sessionId: string,
  title: string | null,
  titleSource: 'user' | 'generated' = 'user',
): EnvironmentState {
  const session = state.sessions[sessionId]
  if (!session || (session.title === title && session.titleSource === titleSource)) return state
  return {
    ...state,
    sessions: { ...state.sessions, [sessionId]: { ...session, title, titleSource } },
  }
}

export function applyThreadHydration(
  state: EnvironmentState,
  threadId: string,
  hydration: ThreadState['hydration'],
): EnvironmentState {
  const thread = state.threads[threadId]
  if (!thread || thread.hydration === hydration) return state
  return { ...state, threads: { ...state.threads, [threadId]: { ...thread, hydration } } }
}

/**
 * A session this client may select: listed by the server, or just created
 * and shown by the overlay until it is (pending.creates). Selection is the
 * client's own state, so it may follow either.
 */
function selectableSession(
  state: EnvironmentState,
  sessionId: string,
): { threadIds: readonly string[] } | undefined {
  const created = state.pending?.creates[sessionId]
  return (
    state.sessions[sessionId] ?? (created ? { threadIds: [created.thread.threadId] } : undefined)
  )
}

export function applyActiveSession(
  state: EnvironmentState,
  sessionId: string | null,
): EnvironmentState {
  const session = sessionId ? selectableSession(state, sessionId) : undefined
  const nextSessionId = session ? sessionId : null
  const nextThreadId = session?.threadIds[0] ?? null
  if (
    state.activeSessionId === nextSessionId &&
    state.activeThreadId === nextThreadId &&
    !state.sessionOpenFailure
  ) {
    return state
  }
  return {
    ...state,
    activeSessionId: nextSessionId,
    activeThreadId: nextThreadId,
    sessionOpenFailure: null,
  }
}

/**
 * A session being opened. It goes on screen now rather than when
 * `session.open` answers: the threads already known read as loading, and
 * with none known yet the view waits for the first. Leaving the selection
 * empty in between showed the new-session landing for as long as the open
 * took. Opening the session already shown keeps its thread, and a failure
 * stays up while that same session is retried.
 */
export function applySessionOpening(state: EnvironmentState, sessionId: string): EnvironmentState {
  const session = selectableSession(state, sessionId)
  let next = state
  for (const threadId of session?.threadIds ?? []) {
    next = applyThreadHydration(next, threadId, 'loading')
  }
  if (session && next.activeSessionId !== sessionId) next = applyActiveSession(next, sessionId)
  const failure =
    state.sessionOpenFailure?.sessionId === sessionId ? state.sessionOpenFailure : null
  return (next.sessionOpenFailure ?? null) === failure
    ? next
    : { ...next, sessionOpenFailure: failure }
}

export function applyActiveThread(
  state: EnvironmentState,
  threadId: string | null,
): EnvironmentState {
  const thread = threadId ? state.threads[threadId] : undefined
  if (threadId && !thread) return state
  const sessionId = thread?.thread.sessionId ?? state.activeSessionId
  if (state.activeThreadId === threadId && state.activeSessionId === sessionId) return state
  return { ...state, activeThreadId: thread ? threadId : null, activeSessionId: sessionId }
}

export function applyConnection(
  state: EnvironmentState,
  patch: Partial<ConnectionState>,
): EnvironmentState {
  return { ...state, connection: { ...state.connection, ...patch } }
}

export function applyEnvironment(
  state: EnvironmentState,
  environment: EnvironmentState['environment'],
): EnvironmentState {
  const current = state.environment
  // Every reconnect re-announces the same environment; keep the state
  // identity so subscribers do not re-render for it.
  if (
    current === environment ||
    (current &&
      environment &&
      current.environmentId === environment.environmentId &&
      current.name === environment.name &&
      current.platform === environment.platform &&
      sameEnvironmentDistro(current.distro, environment.distro))
  ) {
    return state
  }
  return { ...state, environment }
}

// ---------------------------------------------------------------------------
// Selectors. Pure and cheap; React bindings memoize by state identity.
// ---------------------------------------------------------------------------

export function selectWorkspaces(state: EnvironmentState): Workspace[] {
  return state.workspaceOrder
    .map((id) => state.workspaces[id])
    .filter((workspace): workspace is Workspace => workspace !== undefined)
}

/**
 * Workspaces with recorded session activity, most recent first, for the
 * new-chat surface. Missing folders and never-used workspaces are left out:
 * a recent is a place you can go back to. Ties keep listing order.
 */
export function selectRecentWorkspaces(state: EnvironmentState, limit = 5): Workspace[] {
  return selectWorkspaces(state)
    .filter((workspace) => workspace.exists && workspace.lastActivityAt !== null)
    .sort((a, b) => Date.parse(b.lastActivityAt!) - Date.parse(a.lastActivityAt!))
    .slice(0, Math.max(0, limit))
}

export function selectProviderCatalog(state: EnvironmentState): ProviderCatalogEntry[] {
  return state.providerOrder
    .map((id) => state.providers[id])
    .filter((provider): provider is ProviderCatalogEntry => provider !== undefined)
}

/** Null until the environment has reported a selection for this session. */
export function selectSessionComposer(
  state: EnvironmentState,
  sessionId: string,
): SessionComposerState | null {
  return state.sessions[sessionId]?.composer ?? null
}

/** What the provider offers a chat; empty until the chat has loaded. */
export function selectSessionListing(
  state: EnvironmentState,
  sessionId: string,
): ComposerListing | null {
  const threadId = state.sessions[sessionId]?.threadIds[0]
  return (threadId && state.threads[threadId]?.listing) || null
}

/**
 * What a new chat offers: what the provider last listed in this workspace, or
 * failing that its newest listing anywhere. An empty command list is the
 * provider offering none, so it is an answer; empty settings are not.
 */
export function selectDraftListing<K extends keyof ComposerListing>(
  state: EnvironmentState,
  field: K,
  workspaceId: string,
  providerId: string,
): NonNullable<ComposerListing[K]> | undefined {
  const own = state.composerListings[workspaceId]?.[providerId]?.listing[field]
  if (own) return own
  let newest: { at: string; listed: NonNullable<ComposerListing[K]> } | undefined
  for (const byProvider of Object.values(state.composerListings)) {
    const held = byProvider[providerId]
    const listed = held?.listing[field]
    if (held && listed && (!newest || held.updatedAt > newest.at)) {
      newest = { at: held.updatedAt, listed }
    }
  }
  return newest?.listed
}

/** Null until a composer command has answered for this workspace and provider. */
export function selectComposerPreference(
  state: EnvironmentState,
  workspaceId: string,
  providerId: string,
): WorkspaceComposerPreference | null {
  return state.composerPreferences[workspaceId]?.[providerId] ?? null
}

/**
 * Newest first, on the same `(updatedAt, sessionId)` key the environment
 * lists by. `sessionOrder` is arrival order and cannot be trusted for the
 * sidebar: a session created after the first listing is appended at the end,
 * and one that becomes active again never moves. Ties, and sessions with no
 * timestamp (which sort as the epoch), fall back to the id so the order is
 * stable across renders.
 */
export function selectSessionList(state: EnvironmentState, workspaceId?: string): SessionSummary[] {
  // Every store update runs this for the sidebar, a streamed token included;
  // only a change to the sessions themselves sorts them again.
  let cached = sessionLists.get(state.sessions)
  if (!cached || cached.order !== state.sessionOrder) {
    cached = { order: state.sessionOrder, lists: new Map() }
    sessionLists.set(state.sessions, cached)
  }
  const key = workspaceId ?? ''
  const listed = cached.lists.get(key)
  if (listed) return listed
  const all = cached.lists.get('') ?? sortNewestFirst(state)
  cached.lists.set('', all)
  const list = workspaceId ? all.filter((session) => session.workspaceId === workspaceId) : all
  cached.lists.set(key, list)
  return list
}

/** Sorted lists by the sessions they were read from, per workspace (`''` for all). */
const sessionLists = new WeakMap<
  EnvironmentState['sessions'],
  { order: EnvironmentState['sessionOrder']; lists: Map<string, SessionSummary[]> }
>()

function sortNewestFirst(state: EnvironmentState): SessionSummary[] {
  const keyed: { session: SessionSummary; at: number }[] = []
  for (const id of state.sessionOrder) {
    const session = state.sessions[id]
    if (session)
      keyed.push({ session, at: Date.parse(session.updatedAt ?? '1970-01-01T00:00:00.000Z') })
  }
  return keyed
    .sort((left, right) => {
      const time = right.at - left.at
      if (time !== 0) return time
      const a = left.session.sessionId
      const b = right.session.sessionId
      return b < a ? -1 : b > a ? 1 : 0
    })
    .map(({ session }) => session)
}

export function selectActiveSession(state: EnvironmentState): SessionSummary | null {
  return state.activeSessionId ? (state.sessions[state.activeSessionId] ?? null) : null
}

export function selectActiveThread(state: EnvironmentState): ThreadState | null {
  return state.activeThreadId ? (state.threads[state.activeThreadId] ?? null) : null
}

/**
 * The message a turn was sent with: its first user message. A message steered
 * into the turn is a user message of it too, written later, so where `order`
 * places them decides; without an order, the first one held.
 */
export function selectTurnPrompt(
  messages: readonly Message[],
  turnId: string,
  order?: readonly ActivityRef[],
): Message | undefined {
  const prompts = messages.filter((message) => message.turnId === turnId && message.role === 'user')
  if (prompts.length < 2 || !order) return prompts[0]
  let first = prompts[0]!
  let firstAt = placeOf(order, first.messageId)
  for (const message of prompts.slice(1)) {
    const at = placeOf(order, message.messageId)
    if (at < firstAt) {
      first = message
      firstAt = at
    }
  }
  return first
}

const placeOf = (order: readonly ActivityRef[], messageId: string) => {
  const index = order.findIndex((ref) => ref.kind === 'message' && ref.id === messageId)
  return index === -1 ? Number.POSITIVE_INFINITY : index
}

/** The prompt a turn was sent with, as a retry would send it again. */
export function resendablePrompt(
  messages: readonly Message[],
  turnId: string,
  order?: readonly ActivityRef[],
): { text: string; artifactIds: string[] } | undefined {
  const prompt = selectTurnPrompt(messages, turnId, order)
  if (!prompt) return undefined
  const text = prompt.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
  const artifactIds = prompt.content.flatMap((block) =>
    block.type === 'artifact' ? [block.artifactId] : [],
  )
  return text || artifactIds.length > 0 ? { text, artifactIds } : undefined
}

/**
 * A send of the chat on screen is on its way: echoed and not yet started,
 * waiting behind a catch-up included. The turn that settles it arrives in the
 * same update, so a turn that starts and ends at once leaves nothing pending.
 */
export function selectActiveSendPending(state: EnvironmentState): boolean {
  return !!selectActiveThread(state)?.outbox.some((entry) => entry.status !== 'failed')
}

export function selectActiveTurn(state: EnvironmentState): Turn | null {
  const thread = selectActiveThread(state)
  if (!thread) return null
  return thread.turns.find((turn) => turn.state === 'running' || turn.state === 'waiting') ?? null
}

/**
 * The chat on screen is a saved copy that is out of date and on its way to
 * current: being opened (`hydration`), recovering after a reconnect, or
 * lagging (`catchingUp`). UI state only; server data never depends on it.
 *
 * Connected only: with no link nothing is catching up, and the connection's
 * own status says so. With no messages on screen it is a first open, which has
 * the empty loading state instead. A copy whose cursor was forgotten is still
 * a copy on screen, downloading whole.
 */
export function selectOpenChatCatchingUp(state: EnvironmentState): boolean {
  return state.activeThreadId !== null && selectChatCatchingUp(state, state.activeThreadId)
}

/** The same question, of the chat a send is for. Only the open chat ever is. */
export function selectChatCatchingUp(state: EnvironmentState, threadId: string): boolean {
  if (state.connection.phase !== 'connected' || state.activeThreadId !== threadId) return false
  // A session being created has its first message from the answer, not a copy.
  if (state.activeSessionId && state.pending.creates[state.activeSessionId]) return false
  const thread = state.threads[threadId]
  if (!thread?.messages.length) return false
  return thread.hydration === 'loading' || state.catchingUp[threadId] === true
}

export function selectPendingInteractions(
  state: EnvironmentState,
  threadId: string | null = state.activeThreadId,
): PendingInteraction[] {
  if (threadId) return state.threads[threadId]?.interactions ?? []
  return Object.values(state.threads).flatMap((thread) => thread.interactions)
}

/**
 * What a chat holds back, as the environment last said: the open chat's by
 * default. Empty for a chat not held, and for a copy cached before chats had
 * a queue, until its snapshot arrives.
 */
export function selectThreadQueue(
  state: EnvironmentState,
  threadId: string | null = state.activeThreadId,
): ThreadQueue {
  return (threadId && state.threads[threadId]?.queue) || EMPTY_THREAD_QUEUE
}

/**
 * The subagents a thread's agent started, oldest first: the open chat's by
 * default. Empty for a chat not held, and for one with none.
 */
export function selectThreadSubagents(
  state: EnvironmentState,
  threadId: string | null = state.activeThreadId,
): readonly Subagent[] {
  return (threadId && state.threads[threadId]?.subagents) || NO_SUBAGENTS
}

/** One subagent of a thread by its id, or null when the thread holds no such record. */
export function selectSubagent(
  state: EnvironmentState,
  threadId: string,
  subagentId: string,
): Subagent | null {
  return (
    selectThreadSubagents(state, threadId).find((item) => item.subagentId === subagentId) ?? null
  )
}

/**
 * The record of the subagent a child session holds, read from the thread it
 * travels on: its parent session's. Null while that thread is not held (the
 * child page then reads what the child's own summary says), and for a session
 * that holds no subagent.
 */
export function selectSubagentOfSession(
  state: EnvironmentState,
  sessionId: string | null | undefined,
): Subagent | null {
  const session = sessionId ? state.sessions[sessionId] : undefined
  const parent = session?.parentSessionId ? state.sessions[session.parentSessionId] : undefined
  if (!session || !parent) return null
  const subagentId = session.subagent?.subagentId
  for (const threadId of parent.threadIds) {
    const found = state.threads[threadId]?.subagents?.find((item) =>
      subagentId ? item.subagentId === subagentId : item.childSessionId === session.sessionId,
    )
    if (found) return found
  }
  return null
}

export function selectConnection(state: EnvironmentState): ConnectionState {
  return state.connection
}

export function shallowEqualArray<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  return left.every((item, index) => Object.is(item, right[index]))
}
