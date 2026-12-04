import { z } from 'zod'
import { SessionTitleSourceSchema } from './session-title.js'
import { EventEnvelopeSchema } from './envelopes.js'
import {
  EntityIdSchema,
  TimestampSchema,
  EnvironmentScopeSchema,
  SessionScopeSchema,
  ThreadScopeSchema,
  WorkspaceSchema,
  SessionSummarySchema,
  SessionStatusSchema,
  InteractionKindSchema,
  ThreadSchema,
  TurnStartedSchema,
  TurnFailureSchema,
  TransientTurnNoticeSchema,
  DurableTurnNoticeSchema,
  TurnInterruptionSchema,
  BackgroundTaskListSchema,
  ContentBlockSchema,
  MessagePhaseSchema,
  ToolCallUpdateSchema,
  InteractionSchema,
  InteractionResponseSchema,
} from './domains.js'
import {
  ComposerListingSchema,
  ComposerPreferenceTargetSchema,
  PreferenceRevisionSchema,
  ProviderComposerProfileSchema,
  SessionComposerStateSchema,
  WorkspaceComposerPreferenceSchema,
} from './composer.js'
import { DraftSchema, DraftTombstoneSchema } from './drafts.js'
import { ThreadQueueSchema } from './queue.js'
import { PullRequestSummaryListSchema } from './pull-requests.js'
import { SubagentSchema } from './subagents.js'

const event = <N extends string, S extends z.ZodType, P extends z.ZodType>(
  name: N,
  scope: S,
  payload: P,
) =>
  EventEnvelopeSchema.extend({
    name: z.literal(name),
    eventId: EntityIdSchema,
    timestamp: TimestampSchema,
    scope,
    payload,
  })

/**
 * The shape of stored events. Bump it whenever any event schema below
 * changes; `tests/event-format.test.ts` pins a digest per version, and a
 * server whose log was written under an older version raises every stream's
 * replay floor at boot, so no stored event is replayed in a form this
 * version cannot state (docs/sync-foundations.md §4.7.7).
 *
 * 6: `session.updated` carries `pullRequests`.
 * 7: `workspace.updated` carries `kind` ("No project").
 * 8: `session.updated` carries `cookingAt`.
 * 9: `session.updated` carries `workspaceId` (a session moved to another workspace), and
 *    a durable notice carries `move` (where it went, on the turn that resumed it there).
 * 10: `subagent.updated`; a `session.created` summary can carry `subagent`; a turn's
 *     `origin` can be `delegated` or `subagents`; a queued message can carry `origin`.
 * 11: an assistant `message.delta` can carry its message's `phase`.
 *     Same release: `provider.catalog.updated`'s profile can carry `policy`, and its
 *     model rows `upgrade`.
 * 12: a turn's `origin` can be `review` or `compact`; an `info` notice can carry `review`.
 * 13: `provider.catalog.updated`'s model rows and `session.composer.updated`'s
 *     selection can carry `resolvedModel`.
 */
export const EVENT_FORMAT_VERSION = 13 as const

/** A turn's state once an interaction event is applied: still asking, or running again. */
export const InteractionTurnStateSchema = z.enum(['running', 'waiting'])

export const ProofEventSchemas = {
  'workspace.updated': event(
    'workspace.updated',
    EnvironmentScopeSchema,
    z.object({ workspace: WorkspaceSchema }),
  ),
  'workspace.removed': event(
    'workspace.removed',
    EnvironmentScopeSchema,
    z.object({ workspaceId: EntityIdSchema }),
  ),
  /**
   * The whole sidebar row, as the projection writes it: provider, status and
   * time included, in the canonical form a listing reads back (null settle
   * and done times, no activity), so a client that only hears this event
   * holds what a fresh load would (docs/sync-foundations.md §4.7.2).
   */
  'session.created': event(
    'session.created',
    EnvironmentScopeSchema,
    z.object({ session: SessionSummarySchema }),
  ),
  'session.updated': event(
    'session.updated',
    EnvironmentScopeSchema,
    z.object({
      sessionId: EntityIdSchema,
      title: z.string().nullable().optional(),
      titleSource: SessionTitleSourceSchema.optional(),
      status: SessionStatusSchema.optional(),
      /**
       * Present when the session's activity time moved: its place in the
       * list. A title never moves it. The client reads it only from here.
       */
      updatedAt: TimestampSchema.optional(),
      /** Present only when the session was settled (a time) or brought back (null). */
      settledAt: TimestampSchema.nullable().optional(),
      /** Present only when the session was pinned (a time) or unpinned (null). */
      pinnedAt: TimestampSchema.nullable().optional(),
      /** Present only when the session went cooking (a time) or came back (null). */
      cookingAt: TimestampSchema.nullable().optional(),
      /** Present only when a turn completed (a time) or the user acknowledged it (null). */
      doneAt: TimestampSchema.nullable().optional(),
      /** Present only when the session's background work changed: every task still running. */
      backgroundTasks: BackgroundTaskListSchema.optional(),
      /**
       * A status carries these when they apply to it, and a status without
       * them clears them. See `SessionSummary`.
       */
      waitingOn: InteractionKindSchema.nullable().optional(),
      inBackground: z.boolean().optional(),
      /** Present only when the session's linked pull requests changed: every one, as it is now. */
      pullRequests: PullRequestSummaryListSchema.optional(),
      /**
       * Present only when the session moved to another workspace (its agent
       * called `move_session`): the workspace it belongs to from now on. Its
       * sub-agent sessions move with it, each in an event of its own. A client
       * that does not know the field keeps the old one until it reloads.
       */
      workspaceId: EntityIdSchema.optional(),
    }),
  ),
  'session.deleted': event(
    'session.deleted',
    EnvironmentScopeSchema,
    z.object({ sessionId: EntityIdSchema }),
  ),
  /**
   * Composer state is pushed, not refetched: `session.updated` says nothing
   * about a selection, and a refetch cannot be replayed after a reconnect.
   * Each payload is the whole current value, so applying one twice is safe.
   */
  'session.composer.updated': event(
    'session.composer.updated',
    EnvironmentScopeSchema,
    z.object({ sessionId: EntityIdSchema, composer: SessionComposerStateSchema }),
  ),
  /**
   * What a provider last listed in this workspace, which a new chat there
   * offers until it has a session of its own. Names only the fields that
   * changed: settings are relisted on a model switch, commands hardly ever.
   *
   * `sourceSessionId` is the chat that said so. The most recently active chat
   * holds the listing, and the row records it so a less active one cannot
   * overwrite it. A chat that takes over a list it repeats names no field.
   */
  'composer.listing.updated': event(
    'composer.listing.updated',
    EnvironmentScopeSchema,
    ComposerPreferenceTargetSchema.extend(ComposerListingSchema.shape).extend({
      sourceSessionId: EntityIdSchema,
    }),
  ),
  /**
   * The remembered selection a new draft in this workspace opens with, and
   * the revision this change gave it.
   */
  'composer.preferences.updated': event(
    'composer.preferences.updated',
    EnvironmentScopeSchema,
    ComposerPreferenceTargetSchema.extend({
      preference: WorkspaceComposerPreferenceSchema,
      revision: PreferenceRevisionSchema,
    }),
  ),
  /**
   * A composer draft as last saved, by any paired client. The whole draft, so
   * applying one twice is safe and the newest revision wins.
   */
  'draft.saved': event('draft.saved', EnvironmentScopeSchema, z.object({ draft: DraftSchema })),
  /**
   * A draft was sent or discarded. `sessionId` names the session whose draft
   * was cleared; it is null for a new-session draft, which is gone for good.
   */
  'draft.deleted': event(
    'draft.deleted',
    EnvironmentScopeSchema,
    DraftTombstoneSchema.extend({ sessionId: EntityIdSchema.nullable() }),
  ),
  /** A provider's models, modes or defaults as the environment last learned them. */
  'provider.catalog.updated': event(
    'provider.catalog.updated',
    EnvironmentScopeSchema,
    z.object({ profile: ProviderComposerProfileSchema }),
  ),
  'thread.created': event('thread.created', SessionScopeSchema, z.object({ thread: ThreadSchema })),
  /**
   * What the provider offers this chat. Thread scope, so only a browser with
   * the chat open receives it. Names only the fields that changed, each whole,
   * so a model switch does not store the commands again and applying one twice
   * is safe. An empty list is a change like any other.
   */
  'thread.listing.updated': event(
    'thread.listing.updated',
    ThreadScopeSchema,
    ComposerListingSchema,
  ),
  /**
   * The whole of a chat's queue after any change: a message added, removed,
   * handed to the provider, given back or run, or the queue paused or resumed.
   * Whole, so applying one twice is safe and the newest wins.
   */
  'thread.queue.updated': event('thread.queue.updated', ThreadScopeSchema, ThreadQueueSchema),
  'turn.started': event(
    'turn.started',
    ThreadScopeSchema,
    TurnStartedSchema.refine((started) => started.turn.startedAt !== undefined, {
      message: 'The server always says when a turn started.',
      path: ['turn', 'startedAt'],
    }),
  ),
  'turn.completed': event(
    'turn.completed',
    ThreadScopeSchema,
    z.object({ turnId: EntityIdSchema }),
  ),
  'turn.interrupted': event(
    'turn.interrupted',
    ThreadScopeSchema,
    z.object({ turnId: EntityIdSchema, reason: TurnInterruptionSchema }),
  ),
  'turn.failed': event(
    'turn.failed',
    ThreadScopeSchema,
    TurnFailureSchema.extend({ turnId: EntityIdSchema }),
  ),
  /** What the provider is doing about a hiccup right now. Transient: never stored or replayed. */
  'turn.notice': event('turn.notice', ThreadScopeSchema, TransientTurnNoticeSchema),
  /**
   * The server's word that a turn's live notice is over: the provider moved
   * on, or the turn ended. Transient, like the notice it ends.
   */
  'turn.notice.cleared': event(
    'turn.notice.cleared',
    ThreadScopeSchema,
    z.object({ turnId: EntityIdSchema }),
  ),
  /** A notice that stays part of the turn: stored, replayed and placed in its order. */
  'turn.notice.recorded': event('turn.notice.recorded', ThreadScopeSchema, DurableTurnNoticeSchema),
  'message.delta': event(
    'message.delta',
    ThreadScopeSchema,
    z.object({
      messageId: EntityIdSchema,
      turnId: EntityIdSchema,
      role: z.enum(['user', 'assistant']),
      content: ContentBlockSchema,
      /** The assistant message's phase, on every delta of a message that has one. */
      phase: MessagePhaseSchema.optional(),
    }),
  ),
  'message.reasoning': event(
    'message.reasoning',
    ThreadScopeSchema,
    z.object({
      messageId: EntityIdSchema,
      turnId: EntityIdSchema,
      phase: z.enum(['start', 'delta', 'stop']),
      content: ContentBlockSchema.optional(),
      tokens: z.number().int().nonnegative().optional(),
    }),
  ),
  'tool.updated': event('tool.updated', ThreadScopeSchema, ToolCallUpdateSchema),
  /**
   * A subagent this thread's agent started, whole, as it is now: on the
   * parent's thread, so the card in the parent chat follows it. Its child
   * session's own transcript travels on the child's thread. Whole, so
   * applying one twice is safe and the newest wins.
   */
  'subagent.updated': event(
    'subagent.updated',
    ThreadScopeSchema,
    z.object({ subagent: SubagentSchema }),
  ),
  'interaction.requested': event(
    'interaction.requested',
    ThreadScopeSchema,
    z.object({
      turnId: EntityIdSchema,
      interaction: InteractionSchema,
      turnState: InteractionTurnStateSchema,
    }),
  ),
  'interaction.resolved': event(
    'interaction.resolved',
    ThreadScopeSchema,
    z.object({
      turnId: EntityIdSchema,
      response: InteractionResponseSchema,
      resolvedByClientId: EntityIdSchema.nullable().optional(),
      turnState: InteractionTurnStateSchema,
    }),
  ),
  'interaction.expired': event(
    'interaction.expired',
    ThreadScopeSchema,
    z.object({
      turnId: EntityIdSchema,
      response: InteractionResponseSchema.refine(
        (response) =>
          response.outcome.outcome === 'cancelled' && response.outcome.reason === 'timeout',
        'An expired interaction must carry a timeout outcome',
      ),
      turnState: InteractionTurnStateSchema,
    }),
  ),
  /**
   * The server closed a request nobody answered: its turn ended
   * (`turn_ended`) or the server restarted (`server_restarted`). Written
   * before the turn's terminal event, in the same transaction.
   */
  'interaction.cancelled': event(
    'interaction.cancelled',
    ThreadScopeSchema,
    z.object({
      turnId: EntityIdSchema,
      response: InteractionResponseSchema.refine(
        (response) =>
          response.outcome.outcome === 'cancelled' &&
          (response.outcome.reason === 'turn_ended' ||
            response.outcome.reason === 'server_restarted'),
        'A cancelled interaction must say why the server cancelled it',
      ),
      turnState: InteractionTurnStateSchema,
    }),
  ),
} as const

export const ProofEventSchema = z.discriminatedUnion('name', [
  ProofEventSchemas['workspace.updated'],
  ProofEventSchemas['workspace.removed'],
  ProofEventSchemas['session.created'],
  ProofEventSchemas['session.updated'],
  ProofEventSchemas['session.deleted'],
  ProofEventSchemas['session.composer.updated'],
  ProofEventSchemas['composer.listing.updated'],
  ProofEventSchemas['composer.preferences.updated'],
  ProofEventSchemas['provider.catalog.updated'],
  ProofEventSchemas['draft.saved'],
  ProofEventSchemas['draft.deleted'],
  ProofEventSchemas['thread.created'],
  ProofEventSchemas['thread.listing.updated'],
  ProofEventSchemas['thread.queue.updated'],
  ProofEventSchemas['turn.started'],
  ProofEventSchemas['turn.completed'],
  ProofEventSchemas['turn.interrupted'],
  ProofEventSchemas['turn.failed'],
  ProofEventSchemas['turn.notice'],
  ProofEventSchemas['turn.notice.cleared'],
  ProofEventSchemas['turn.notice.recorded'],
  ProofEventSchemas['message.delta'],
  ProofEventSchemas['message.reasoning'],
  ProofEventSchemas['tool.updated'],
  ProofEventSchemas['subagent.updated'],
  ProofEventSchemas['interaction.requested'],
  ProofEventSchemas['interaction.resolved'],
  ProofEventSchemas['interaction.expired'],
  ProofEventSchemas['interaction.cancelled'],
])
export type ProofEvent = z.infer<typeof ProofEventSchema>
