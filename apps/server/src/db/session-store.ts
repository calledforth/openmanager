import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { Logger } from '../logger.ts'
import { storedListing } from './composer-rows.ts'
import { readSessionActivity } from './session-activity.ts'
import { createToolOutputStore } from './tool-output.ts'
import { toolIsOpen } from './turn-closure.ts'
import {
  ContentBlockSchema,
  DurableTurnNoticeSchema,
  InteractionSchema,
  ReasoningBlockSchema,
  SessionSummarySchema,
  SubagentSchema,
  SUBAGENTS_PER_THREAD_MAX,
  ToolCallStateSchema,
  TurnSchema,
  TURN_FAILURE_MESSAGES,
  type ActivityRef,
  type ComposerListing,
  type DurableTurnNotice,
  type Interaction,
  type Message,
  type MessagePhase,
  type ReasoningBlock,
  type ToolCallState,
  type SessionStatus,
  type SessionSummary,
  type Subagent,
  type Thread,
  type Turn,
  type TurnFailureReason,
  type TurnStart,
  EMPTY_THREAD_QUEUE,
  QueuedMessageSchema,
  ThreadQueueSchema,
  type ThreadQueue,
} from '@openmanager/protocol/node'
import {
  ALL_SESSIONS_SQL,
  INTERACTION_IN_THREAD_SQL,
  MESSAGE_PARTS_FOR_THREAD_SQL,
  MESSAGE_PARTS_SQL,
  MESSAGES_FOR_THREAD_SQL,
  PENDING_INTERACTIONS_FOR_THREAD_SQL,
  SUBAGENTS_FOR_THREAD_SQL,
  THREAD_IN_SESSION_SQL,
  THREAD_LISTING_SQL,
  THREAD_QUEUE_SQL,
  THREADS_FOR_SESSION_SQL,
  TURN_ACTIVITY_FOR_THREAD_SQL,
  TURN_FOR_COMMAND_ID_SQL,
  TURN_NOTICES_FOR_THREAD_SQL,
  TURNS_FOR_THREAD_SQL,
  USER_MESSAGE_FOR_TURN_SQL,
} from './queries.ts'

export interface CommandTurnQuery {
  sessionId: string
  threadId: string
  commandId: string
}

/** A thread as its snapshot states it (docs/sync-foundations.md §6.2): all of it. */
export interface ThreadState {
  thread: Thread
  turns: Turn[]
  messages: Message[]
  reasoning: ReasoningBlock[]
  tools: ToolCallState[]
  /** Every durable notice. */
  notices: DurableTurnNotice[]
  /** Every message, reasoning block, tool call and notice, in the order they happened. */
  order: ActivityRef[]
  /** Pending requests, each with the turn it belongs to. */
  interactions: Array<{ turnId: string; interaction: Interaction }>
  /** What the provider offers this chat. */
  listing: ComposerListing
  /** The messages the chat holds back. */
  queue: ThreadQueue
  /** Every subagent this thread's agent started, oldest first. */
  subagents: Subagent[]
}

type SessionRow = {
  session_id: string
  workspace_id: string
  parent_session_id: string | null
  provider_id: string
  title_source: string | null
  /** 1 while the title is one the title model wrote; see migration 15. */
  title_generated?: number
  title: string | null
  status: string
  composer_json?: string | null
  background_tasks_json?: string | null
  settled_at?: number | null
  pinned_at?: number | null
  cooking_at?: number | null
  done_at?: number | null
  updated_at: number
  subagent_id?: string | null
  subagent_origin?: string | null
  subagent_promptable?: number | null
}

type ThreadRow = { thread_id: string; session_id: string }
type TurnRow = {
  turn_id: string
  thread_id: string
  state: string
  origin?: string | null
  command_id: string | null
  failure_reason: string | null
  failure_message: string | null
  failure_action: string | null
  failure_resets_at: string | null
  failure_detail: string | null
  interrupted_by: string | null
  started_at: number
  finished_at: number | null
}

/** A turn as every read states it: history pages, snapshots and a retried send's answer. */
function turnFromRow(row: TurnRow): Turn {
  return TurnSchema.parse({
    turnId: row.turn_id,
    threadId: row.thread_id,
    state: row.state,
    startedAt: new Date(row.started_at).toISOString(),
    ...(row.finished_at === null ? {} : { finishedAt: new Date(row.finished_at).toISOString() }),
    ...(row.origin ? { origin: row.origin } : {}),
    ...(row.command_id ? { commandId: row.command_id } : {}),
    // A failure recorded before its message was kept says only its reason.
    ...(row.state === 'failed' && row.failure_reason
      ? {
          failure: {
            reason: row.failure_reason,
            message:
              row.failure_message ??
              TURN_FAILURE_MESSAGES[row.failure_reason as TurnFailureReason] ??
              '',
            ...(row.failure_action ? { action: row.failure_action } : {}),
            ...(row.failure_resets_at ? { resetsAt: row.failure_resets_at } : {}),
            ...(row.failure_detail ? { detail: row.failure_detail } : {}),
          },
        }
      : {}),
    ...(row.state === 'interrupted' && row.interrupted_by
      ? { interruptedBy: row.interrupted_by }
      : {}),
  })
}

type TurnActivityRow = {
  activity_id: string
  turn_id: string
  kind: 'reasoning' | 'tool'
  ordinal: number
  state_json: string
}
type TurnNoticeRow = {
  notice_id: string
  turn_id: string
  ordinal: number
  notice_json: string
}
type MessageRow = {
  message_id: string
  thread_id: string
  turn_id: string
  role: 'user' | 'assistant'
  ordinal: number
  /** Selected by the thread's message query; null on a message no provider marked. */
  phase?: MessagePhase | null
}
type PartRow = { content_json: string }
type ThreadPartRow = { message_id: string; content_json: string }
type InteractionRow = {
  turn_id: string
  request_json: string
  state: string
  created_at: number
  resolved_at: number | null
  resolved_by_client_id: string | null
}

function interactionFromRow(row: InteractionRow): Interaction {
  return InteractionSchema.parse({
    ...JSON.parse(row.request_json),
    lifecycle: {
      state: row.state,
      createdAt: new Date(row.created_at).toISOString(),
      resolvedAt: row.resolved_at === null ? null : new Date(row.resolved_at).toISOString(),
      resolvedByClientId: row.resolved_by_client_id,
    },
  })
}

export function sessionRowToSummary(database: DatabaseSync, row: SessionRow): SessionSummary {
  return SessionSummarySchema.parse({
    sessionId: row.session_id,
    workspaceId: row.workspace_id,
    title: row.title,
    ...(row.title_source !== null
      ? { titleSource: row.title_generated === 1 ? 'generated' : row.title_source }
      : {}),
    ...(row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
    status: row.status as SessionStatus,
    providerId: row.provider_id,
    updatedAt: new Date(row.updated_at).toISOString(),
    settledAt: row.settled_at ? new Date(row.settled_at).toISOString() : null,
    ...(row.pinned_at ? { pinnedAt: new Date(row.pinned_at).toISOString() } : {}),
    ...(row.cooking_at ? { cookingAt: new Date(row.cooking_at).toISOString() } : {}),
    doneAt: row.done_at ? new Date(row.done_at).toISOString() : null,
    ...(row.background_tasks_json
      ? { backgroundTasks: JSON.parse(row.background_tasks_json) }
      : {}),
    ...(row.composer_json ? { composer: JSON.parse(row.composer_json) } : {}),
    ...(row.subagent_id
      ? {
          subagent: {
            subagentId: row.subagent_id,
            origin: row.subagent_origin,
            promptable: row.subagent_promptable === 1,
          },
        }
      : {}),
    ...readSessionActivity(database, row),
    ...readSessionPullRequests(database, row.session_id),
  })
}

const pullRequestStatements = new WeakMap<DatabaseSync, StatementSync>()

/**
 * The session's pull requests as the last `session.updated` naming them
 * stated, oldest link first; nothing when it has none (migration 30).
 */
export function readSessionPullRequests(
  database: DatabaseSync,
  sessionId: string,
): Pick<SessionSummary, 'pullRequests'> {
  let statement = pullRequestStatements.get(database)
  if (!statement) {
    statement = database.prepare(
      `SELECT summary_json FROM session_pull_requests
       WHERE session_id = ? ORDER BY linked_at, rowid`,
    )
    pullRequestStatements.set(database, statement)
  }
  const rows = statement.all(sessionId) as { summary_json: string }[]
  if (rows.length === 0) return {}
  return { pullRequests: rows.map((row) => JSON.parse(row.summary_json)) }
}

/** Every session, newest first: the environment snapshot's sidebar (§6.2). */
export function listAllSessionSummaries(database: DatabaseSync): SessionSummary[] {
  return (database.prepare(ALL_SESSIONS_SQL).all() as SessionRow[]).map((row) =>
    sessionRowToSummary(database, row),
  )
}

export function listThreadsForSession(database: DatabaseSync, sessionId: string): Thread[] {
  return (database.prepare(THREADS_FOR_SESSION_SQL).all(sessionId) as ThreadRow[]).map((row) => ({
    threadId: row.thread_id,
    sessionId: row.session_id,
  }))
}

export function getSessionSummary(
  database: DatabaseSync,
  sessionId: string,
): SessionSummary | undefined {
  const row = database
    .prepare(
      `SELECT session_id, workspace_id, parent_session_id, provider_id, title, title_source, title_generated, status,
              composer_json, background_tasks_json, settled_at, pinned_at, cooking_at, done_at, updated_at,
              subagent_id, subagent_origin, subagent_promptable
       FROM sessions WHERE session_id = ?`,
    )
    .get(sessionId) as SessionRow | undefined
  return row ? sessionRowToSummary(database, row) : undefined
}

/**
 * The provider's own session id, stored when the runtime session first
 * resolved. Resuming needs it to load the provider thread instead of
 * creating a second one for the same session.
 */
export function getProviderSessionId(
  database: DatabaseSync,
  sessionId: string,
): string | undefined {
  const row = database
    .prepare('SELECT provider_session_id FROM sessions WHERE session_id = ?')
    .get(sessionId) as { provider_session_id: string | null } | undefined
  return row?.provider_session_id ?? undefined
}

/**
 * The whole thread, as its snapshot carries it: every turn, message,
 * reasoning block (uncapped), tool call and notice, their order by the
 * thread-wide ordinal those tables draw from, and the pending requests with
 * their turn.
 * One query per table, whatever the thread's length.
 */
export function readThreadState(
  database: DatabaseSync,
  query: { sessionId: string; threadId: string },
  log?: Logger,
): ThreadState | undefined {
  const thread = database.prepare(THREAD_IN_SESSION_SQL).get(query.threadId, query.sessionId) as
    ThreadRow | undefined
  if (!thread) return undefined
  const turns = (database.prepare(TURNS_FOR_THREAD_SQL).all(query.threadId) as TurnRow[]).map(
    turnFromRow,
  )
  const messageRows = database.prepare(MESSAGES_FOR_THREAD_SQL).all(query.threadId) as MessageRow[]
  const parts = new Map<string, Message['content']>()
  for (const row of database
    .prepare(MESSAGE_PARTS_FOR_THREAD_SQL)
    .all(query.threadId) as ThreadPartRow[]) {
    let content = parts.get(row.message_id)
    if (!content) parts.set(row.message_id, (content = []))
    content.push(ContentBlockSchema.parse(JSON.parse(row.content_json)))
  }
  const messages = messageRows.map((row) => ({
    messageId: row.message_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    role: row.role,
    content: parts.get(row.message_id) ?? [],
    ...(row.phase ? { phase: row.phase } : {}),
  }))
  const activityRows = database
    .prepare(TURN_ACTIVITY_FOR_THREAD_SQL)
    .all(query.threadId) as TurnActivityRow[]
  const reasoning: ReasoningBlock[] = []
  const tools: ToolCallState[] = []
  const toolOutput = createToolOutputStore(database)
  for (const row of activityRows) {
    const state: unknown = JSON.parse(row.state_json)
    if (row.kind === 'reasoning') reasoning.push(ReasoningBlockSchema.parse(state))
    else {
      const tool = ToolCallStateSchema.parse(state)
      // Only a running tool's text is part of the chat; a settled one's waits
      // to be asked for, and `outputBytes` says so.
      const output = toolIsOpen(tool) ? toolOutput.read(row.activity_id) : undefined
      tools.push(output === undefined ? tool : { ...tool, output })
    }
  }
  const noticeRows = database
    .prepare(TURN_NOTICES_FOR_THREAD_SQL)
    .all(query.threadId) as TurnNoticeRow[]
  const notices = noticeRows.map((row) =>
    DurableTurnNoticeSchema.parse(JSON.parse(row.notice_json)),
  )
  const order: ActivityRef[] = [
    ...activityRows.map((row) => ({
      ordinal: row.ordinal,
      ref: { kind: row.kind, id: row.activity_id, turnId: row.turn_id },
    })),
    ...messageRows.map((row) => ({
      ordinal: row.ordinal,
      ref: { kind: 'message' as const, id: row.message_id, turnId: row.turn_id },
    })),
    ...noticeRows.map((row) => ({
      ordinal: row.ordinal,
      ref: { kind: 'notice' as const, id: row.notice_id, turnId: row.turn_id },
    })),
    // A subagent stands where the call that started it happened. A runtime
    // claims a native subagent's call, so no tool row holds that place; the
    // ref names the call, and a client puts the subagent's card there.
    ...subagentPlaces(database, query.threadId, activityRows),
  ]
    .sort((left, right) => left.ordinal - right.ordinal)
    .map((item) => item.ref)
  const interactions = (
    database.prepare(PENDING_INTERACTIONS_FOR_THREAD_SQL).all(query.threadId) as InteractionRow[]
  ).map((row) => ({ turnId: row.turn_id, interaction: interactionFromRow(row) }))
  return {
    thread: { threadId: thread.thread_id, sessionId: thread.session_id },
    turns,
    messages,
    reasoning,
    tools,
    notices,
    order,
    interactions,
    listing: readThreadListing(database, query.threadId, log) ?? {},
    queue: readThreadQueue(database, query.threadId, log),
    subagents: readThreadSubagents(database, query.threadId, log),
  }
}

/**
 * The subagents a thread's agent started, as the last `subagent.updated` of
 * each stated it, oldest first: the newest the snapshot can carry. A record
 * that no longer parses is skipped with a log line, never the whole thread.
 */
export function readThreadSubagents(
  database: DatabaseSync,
  threadId: string,
  log?: Logger,
): Subagent[] {
  const rows = database
    .prepare(SUBAGENTS_FOR_THREAD_SQL)
    .all(threadId, SUBAGENTS_PER_THREAD_MAX) as { record_json: string }[]
  return rows.reverse().flatMap((row) => {
    const parsed = SubagentSchema.safeParse(JSON.parse(row.record_json))
    if (parsed.success) return [parsed.data]
    log?.('warn', 'a stored subagent does not read; skipping it', { threadId })
    return []
  })
}

/**
 * Where each subagent of a thread was started, as order refs naming the call
 * that started it: the place a client shows its card. Only the subagents no
 * tool row already places (a runtime claims a native subagent's call; our own
 * spawn tool's call keeps its row), and only those with a place.
 */
function subagentPlaces(
  database: DatabaseSync,
  threadId: string,
  activityRows: readonly TurnActivityRow[],
): Array<{ ordinal: number; ref: ActivityRef }> {
  const tools = new Set(
    activityRows.filter((row) => row.kind === 'tool').map((row) => row.activity_id),
  )
  const rows = database
    .prepare(
      `SELECT ordinal,
         json_extract(record_json, '$.toolCallId') AS tool_call_id,
         json_extract(record_json, '$.turnId') AS turn_id
       FROM subagents
       WHERE thread_id = ? AND ordinal IS NOT NULL
         AND json_extract(record_json, '$.toolCallId') IS NOT NULL`,
    )
    .all(threadId) as { ordinal: number; tool_call_id: string; turn_id: string }[]
  return rows
    .filter((row) => !tools.has(row.tool_call_id))
    .map((row) => ({
      ordinal: row.ordinal,
      ref: { kind: 'tool' as const, id: row.tool_call_id, turnId: row.turn_id },
    }))
}

/** A subagent as stored, with the thread it is filed on and the runtime's key for it. */
export type StoredSubagent = {
  record: Subagent
  threadId: string
  ownerSessionId: string
  taskId: string
}

type SubagentRow = {
  record_json: string
  thread_id: string
  owner_session_id: string
  task_id: string
}

const storedSubagent = (row: SubagentRow | undefined): StoredSubagent | undefined => {
  if (!row) return undefined
  const parsed = SubagentSchema.safeParse(JSON.parse(row.record_json))
  return parsed.success
    ? {
        record: parsed.data,
        threadId: row.thread_id,
        ownerSessionId: row.owner_session_id,
        taskId: row.task_id,
      }
    : undefined
}

/**
 * The subagent a runtime already reported under this key, if any. The
 * runtime repeats a subagent across updates, revivals and restarts, so a
 * report is looked up here before a new record and child are filed.
 */
export function findSubagentByTask(
  database: DatabaseSync,
  ownerSessionId: string,
  taskId: string,
): StoredSubagent | undefined {
  return storedSubagent(
    database
      .prepare(
        `SELECT record_json, thread_id, owner_session_id, task_id
         FROM subagents WHERE owner_session_id = ? AND task_id = ?`,
      )
      .get(ownerSessionId, taskId) as SubagentRow | undefined,
  )
}

/**
 * The subagent a thread's runtime reported under the provider's own id for
 * it: how a process that never saw it start finds it when the provider
 * continues it (`HostDeps.knownSubtask`).
 */
export function findSubagentByProviderTask(
  database: DatabaseSync,
  threadId: string,
  providerTaskId: string,
): StoredSubagent | undefined {
  return storedSubagent(
    database
      .prepare(
        `SELECT record_json, subagents.thread_id, owner_session_id, task_id
         FROM subagents
         JOIN threads ON threads.session_id = subagents.owner_session_id
         WHERE threads.thread_id = ? AND subagents.provider_task_id = ?
         ORDER BY subagents.created_at DESC LIMIT 1`,
      )
      .get(threadId, providerTaskId) as SubagentRow | undefined,
  )
}

export function getStoredSubagent(
  database: DatabaseSync,
  subagentId: string,
): StoredSubagent | undefined {
  return storedSubagent(
    database
      .prepare(
        `SELECT record_json, thread_id, owner_session_id, task_id
         FROM subagents WHERE subagent_id = ?`,
      )
      .get(subagentId) as SubagentRow | undefined,
  )
}

/** The child session that holds a subagent's work, while it has one. */
export function findSubagentSessionId(
  database: DatabaseSync,
  subagentId: string,
): string | undefined {
  const row = database
    .prepare('SELECT session_id FROM sessions WHERE subagent_id = ?')
    .get(subagentId) as { session_id: string } | undefined
  return row?.session_id
}

/**
 * The messages a chat holds back, as its last `thread.queue.updated` said.
 * A row that no longer parses (a format this build does not know) reads as an
 * empty queue and is logged, rather than refusing the whole chat.
 */
export function readThreadQueue(
  database: DatabaseSync,
  threadId: string,
  log?: Logger,
): ThreadQueue {
  const row = database.prepare(THREAD_QUEUE_SQL).get(threadId) as
    { queue_json: string | null } | undefined
  if (!row?.queue_json) return EMPTY_THREAD_QUEUE
  // Item by item, and past today's cap: a message that does not read is
  // dropped with a log line, never the whole queue.
  const stored = JSON.parse(row.queue_json) as { items?: unknown; pausedBy?: unknown }
  const pausedBy = ThreadQueueSchema.shape.pausedBy.safeParse(stored.pausedBy)
  const items = (Array.isArray(stored.items) ? stored.items : []).flatMap((item) => {
    const parsed = QueuedMessageSchema.safeParse(item)
    if (!parsed.success) {
      log?.('warn', 'a stored queued message does not read; skipping it', { threadId })
      return []
    }
    return [parsed.data]
  })
  return { items, pausedBy: pausedBy.success ? pausedBy.data : 'failure' }
}

/** What the provider last listed for this chat, if the thread exists and it has. */
export function readThreadListing(
  database: DatabaseSync,
  threadId: string,
  log?: Logger,
): ComposerListing | undefined {
  const row = database.prepare(THREAD_LISTING_SQL).get(threadId) as
    { listing_json: string | null } | undefined
  return row?.listing_json
    ? storedListing(JSON.parse(row.listing_json), { threadId }, log)
    : undefined
}

function messageFromRow(database: DatabaseSync, row: MessageRow): Message {
  const parts = database.prepare(MESSAGE_PARTS_SQL).all(row.message_id) as PartRow[]
  return {
    messageId: row.message_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    role: row.role,
    content: parts.map((part) => ContentBlockSchema.parse(JSON.parse(part.content_json))),
    ...(row.phase ? { phase: row.phase } : {}),
  }
}

/**
 * Whether the log holds this interaction for the thread. One that memory has
 * forgotten — a restart ends every turn — can only be settled by now.
 */
export function hasInteraction(
  database: DatabaseSync,
  query: { sessionId: string; threadId: string; interactionId: string },
): boolean {
  return !!database
    .prepare(INTERACTION_IN_THREAD_SQL)
    .get(query.interactionId, query.threadId, query.sessionId)
}

/** The requests of a turn its rows say were cancelled (by its end, or a restart). */
export function cancelledInteractionIds(database: DatabaseSync, turnId: string): Set<string> {
  const rows = database
    .prepare("SELECT interaction_id FROM interactions WHERE turn_id = ? AND state = 'cancelled'")
    .all(turnId) as { interaction_id: string }[]
  return new Set(rows.map((row) => row.interaction_id))
}

/**
 * The turn a thread of this session still holds open in its rows, if any.
 * After a boot whose recovery of that turn failed (db/boot-reconcile.ts),
 * the rows hold an open turn no process is running.
 */
export function findOpenTurnId(
  database: DatabaseSync,
  query: { sessionId: string; threadId: string },
): string | undefined {
  const row = database
    .prepare(
      `SELECT turns.turn_id FROM turns JOIN threads ON threads.thread_id = turns.thread_id
       WHERE turns.thread_id = ? AND threads.session_id = ? AND turns.state IN ('running', 'waiting')
       LIMIT 1`,
    )
    .get(query.threadId, query.sessionId) as { turn_id: string } | undefined
  return row?.turn_id
}

/**
 * The turn a command id already started in this thread, with the prompt it
 * recorded. A retry of that id answers with this turn rather than starting a
 * second one, including after a restart when nothing is left in memory.
 */
export function findTurnByCommandId(
  database: DatabaseSync,
  query: CommandTurnQuery,
): TurnStart | undefined {
  const thread = database.prepare(THREAD_IN_SESSION_SQL).get(query.threadId, query.sessionId) as
    ThreadRow | undefined
  if (!thread) return undefined
  const turn = database.prepare(TURN_FOR_COMMAND_ID_SQL).get(query.threadId, query.commandId) as
    TurnRow | undefined
  if (!turn) return undefined
  const message = database.prepare(USER_MESSAGE_FOR_TURN_SQL).get(turn.turn_id) as
    MessageRow | undefined
  if (!message) return undefined
  return {
    turn: turnFromRow(turn),
    userMessage: messageFromRow(database, message),
    commandId: query.commandId,
  }
}
