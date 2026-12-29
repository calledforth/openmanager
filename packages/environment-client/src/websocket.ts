import {
  PLAN_BUILD_CAPABILITY,
  CLIENT_REVOKED_CLOSE_CODE,
  CLIENT_REVOKED_CLOSE_REASON,
  ClientListChangedEventSchema,
  ScratchpadChangedEventSchema,
  ErrorEnvelopeSchema,
  PROTOCOL_VERSION,
  SESSION_CREATE_EXPLICIT_CAPABILITY,
  STEER_SEND_NOW_CAPABILITY,
  SERVER_SHUTDOWN_CLOSE_CODE,
  SERVER_SHUTDOWN_CLOSE_REASON,
  ProviderHealthChangedEventSchema,
  ProviderAuthChangedEventSchema,
  ProviderLimitsChangedEventSchema,
  FLOW_POLICY,
  FragmentAssembler,
  ServerMessageSchema,
  SubscriptionCatchupSchema,
  SubscriptionEventSchema,
  SubscriptionLaggingSchema,
  SubscriptionTransientSchema,
  advanceClientLiveness,
  ARTIFACT_PREVIEW_CAPABILITY,
  artifactPath,
  artifactPreviewPath,
  artifactStreamPath,
  ArtifactStreamGrantSchema,
  createClientLivenessState,
  draftArtifactPath,
  toolOutputPath,
  parseProtocolHandshakeResult,
  parseReplayResult,
  utf8Length,
  type AuthorizedClientList,
  type Scratchpad,
  type ClientLivenessState,
  type ReplayResponse,
  type Cursor,
  type DurableEvent,
  type ErrorCode,
  type ProofEvent,
  type ProtocolHandshakeCommand,
  type ReplayCommand,
  type SubscriptionScope,
  type Thread,
  type TransientEvent,
  UploadResultSchema,
  EnvironmentChangedEventSchema,
  EnvironmentPlatformSchema,
  parseEnvironmentDistro,
  WorkspaceUnavailableDetailsSchema,
} from '@openmanager/protocol'
import { z } from 'zod'
import { namesUnknownTurn } from '@agentpack/view/protocol'
import { EnvironmentClientError, isEnvironmentClientError } from './errors'
import { applyDraftList, applyDraftsUnlisted } from './draft-state'
import { createDraftSync, draftAnswersOf } from './draft-sync'
import { placeRecord, placeTransient } from './placement'
import {
  applyActiveSession,
  applyActiveThread,
  applyCatchingUp,
  applyConnection,
  applyCursor,
  applyEnvironment,
  applyEvent,
  applyProviderBootstrap,
  applyProviderCatalog,
  applyProviderHealth,
  applyProviderAuth,
  applyProviderLimits,
  applyPullRequestDetail,
  applyProviderProbe,
  applyLiveNoticesCleared,
  applyRecord as applyRecordToState,
  applySessionOpen,
  applySessionOpening,
  applySessionRemoved,
  applySnapshot,
  applyThreadHydration,
  applyTurnSendFailed,
  applyTurnSendReleased,
  applyTurnSending,
  applyWorkspaceList,
  applyWorkspaceRemoved,
  selectChatCatchingUp,
  selectCursor,
  selectSessionList,
} from './state'
import {
  dropOverlayEntry,
  dropPreferenceRequest,
  preferenceKey as overlayPreferenceKey,
  cookAnswered,
  pinAnswered,
  settleAnswered,
  updateOverlay,
} from './overlay'
import { createEnvironmentStore, type EnvironmentStore } from './store'
import type {
  ArtifactCache,
  ArtifactTarget,
  ComposerPreferenceTarget,
  ConnectionFailure,
  EnvironmentClient,
  EnvironmentCommandName,
  EnvironmentCommands,
  QueueMessageInput,
  WorkspaceComposerPreference,
} from './types'
import {
  UPLOAD_TICKET_COMMAND,
  WIRE_COMMANDS,
  WIRE_RESPONSES,
  type WireCommandName,
  type WireResponsePayload,
} from './wire'

/** The subset of the WHATWG WebSocket surface the client relies on. */
export interface WebSocketLike {
  readonly readyState: number
  /**
   * Set to `'arraybuffer'` so binary fragments arrive as `ArrayBuffer`
   * (protocol v19 framing). Optional for fakes that never send binary.
   */
  binaryType?: string
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: (event: { code: number; reason: string }) => void): void
  addEventListener(type: 'error', listener: () => void): void
}

export type WebSocketConstructor = new (url: string, protocols?: string[]) => WebSocketLike

export interface ReconnectPolicy {
  initialDelayMs: number
  maxDelayMs: number
  multiplier: number
  /** Undefined retries forever while the failure is retryable. */
  maxAttempts?: number
  /**
   * Fraction of each backoff window that is randomized, 0 to 1. `1` is full
   * jitter (`random() * window`), `0` disables jitter. Optional: an omitted
   * value keeps the default, so older policies stay valid.
   */
  jitter?: number
}

export interface WebSocketEnvironmentClientOptions {
  /** `ws://` or `wss://` URL of the environment's `/ws` endpoint. */
  url: string
  /** Client token; sent as a subprotocol because browsers cannot set headers. */
  credential?: string
  /** When set, a handshake that reports a different environment is refused. */
  environmentId?: string
  /** Environment-owned data survives transport replacement. Requires its identity. */
  store?: EnvironmentStore
  WebSocket?: WebSocketConstructor
  /** Used for artifact reads; defaults to the global `fetch`. */
  fetch?: typeof globalThis.fetch
  /**
   * Images this environment's artifacts were read as, kept by the host so a
   * chat opened again shows them without asking the environment.
   */
  artifactCache?: ArtifactCache
  reconnect?: Partial<ReconnectPolicy>
  now?: () => number
  requestId?: () => string
  /** Jitter source in `[0, 1)`. Injectable so reconnect tests are deterministic. */
  random?: () => number
  timers?: {
    setTimeout: (fn: () => void, delayMs: number) => unknown
    clearTimeout: (handle: unknown) => void
  }
}

/**
 * Full jitter over an exponential window: attempt N waits a random delay in
 * `[0, min(500ms * 2^N, 15s))`, forever, until the failure is terminal. The
 * randomization is what keeps every client of a restarted environment from
 * re-dialing in the same millisecond. See `docs/connection-retry.md`.
 */
export const DEFAULT_RECONNECT: ReconnectPolicy = {
  initialDelayMs: 500,
  maxDelayMs: 15_000,
  multiplier: 2,
  jitter: 1,
}

/**
 * How long a closing socket may take to say it closed. On a dead link the
 * peer never answers the close, and the platform's own `close` event can take
 * a minute or never come (React Native); past this the client moves on.
 */
export const CLOSE_GRACE_MS = 1_000

/**
 * `window = min(initialDelayMs * multiplier ** attempt, maxDelayMs)`, then
 * `delay = window * (1 - jitter) + random() * window * jitter`. The delay never
 * exceeds the window, so `maxDelayMs` stays a real ceiling.
 */
export function reconnectDelayMs(
  policy: ReconnectPolicy,
  attempt: number,
  random: () => number,
): number {
  const window = Math.min(policy.initialDelayMs * policy.multiplier ** attempt, policy.maxDelayMs)
  const jitter = Math.min(Math.max(policy.jitter ?? 0, 0), 1)
  if (jitter === 0) return window
  const roll = Math.min(Math.max(random(), 0), 1)
  return Math.round(window * (1 - jitter) + roll * window * jitter)
}

/** The largest image a host's `artifactCache` is handed: the most one upload may be. */
export const MAX_CACHED_ARTIFACT_BYTES = 25 * 1024 * 1024
const OPEN = 1
const HANDSHAKE_NAME = 'protocol.handshake'
const SUBSCRIBE_NAME = 'subscription.subscribe'
const UNSUBSCRIBE_NAME = 'subscription.unsubscribe'
const REPLAY_NAME = 'subscription.replay'
const SubscribeResponseSchema = z.object({
  payload: z.object({ subscriptionId: z.string(), scope: z.any() }),
})
/** The one thing any successful replay answer is known to carry. */
const GrantedSubscriptionSchema = z.object({
  type: z.literal('response'),
  payload: z.object({ subscriptionId: z.string() }),
})

type Pending = {
  name: string
  resolve: (raw: unknown) => void
  reject: (error: EnvironmentClientError) => void
}

/** One frame of a scope, as the server sent it. */
type Frame =
  | { kind: 'record'; record: DurableEvent }
  | { kind: 'transient'; after: Cursor; event: TransientEvent }

/** A frame waiting for a catch-up; `trigger` marks the one that started it. */
type Held = { frame: Frame; trigger?: true }

type Subscription = {
  scope: SubscriptionScope
  subscriptionId: string | null
  /** A `subscription.subscribe` or `subscription.replay` is on the wire and unanswered. */
  inflight: boolean
  /**
   * The last record of a scope subscribed with no answer behind it (nothing
   * says the copy holds what came before), for placing the next one. It stays
   * here, out of the kept cursor: resuming from it would skip that gap. The
   * next answer replaces it. What a reconnect or a reload resumes from is the
   * scope's cursor in the store (`selectCursor`).
   */
  unanchored?: Cursor
  recovery?: Promise<void>
  /**
   * Set from the moment a catch-up (`subscription.replay`) is sent until its
   * answer is applied: every frame of the scope waits here, in arrival
   * order, and is placed against the answer's cursor afterwards
   * (docs/sync-foundations.md §5.2).
   */
  held?: Held[]
  /**
   * A record named a turn the thread does not hold: a protocol error the
   * client answers with a fresh snapshot of the scope, never by inventing the
   * turn (docs/sync-foundations.md §3.5).
   */
  needsSnapshot?: boolean
  /**
   * The server said this subscription is lagging: its live frames were
   * dropped and a `subscription.catchup` follows. Frames are held meanwhile,
   * as during a catch-up the client asked for (docs/sync-foundations.md §7.2).
   */
  lagging?: boolean
}

/** A replay answer's payload, or a server-initiated catch-up's: the same union. */
type AnswerPayload = ReplayResponse['payload']

const scopeKey = (scope: SubscriptionScope) =>
  scope.type === 'environment'
    ? `environment:${scope.environmentId}`
    : scope.type === 'session'
      ? `session:${scope.environmentId}:${scope.sessionId}`
      : `thread:${scope.environmentId}:${scope.sessionId}:${scope.threadId}`

const TERMINAL_CODES: ReadonlySet<ErrorCode> = new Set([
  'auth',
  'protocol_incompatible',
  'capability_missing',
])

const randomId = () => globalThis.crypto.randomUUID()

/** A queued or steered message as `queue.add` and `turn.steer` name it; the id is required there. */
const followUpPayload = (input: QueueMessageInput) => ({
  sessionId: input.sessionId,
  threadId: input.threadId,
  text: input.text,
  commandId: input.commandId ?? randomId(),
  ...(input.artifactIds?.length ? { artifactIds: input.artifactIds } : {}),
})

/**
 * The HTTP address of a route on the environment behind `socketUrl`. The
 * socket lives at `<endpoint>/ws`, so its directory is the endpoint, whatever
 * path prefix a tunnel put in front of it.
 */
export function environmentHttpUrl(socketUrl: string, path: string): string {
  const url = new URL(path.replace(/^\/+/, ''), new URL('.', socketUrl))
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  return url.href
}

/** A refused artifact transfer, as the typed error the command channel would raise. */
async function artifactTransferError(
  response: Response,
  fallback: string,
): Promise<EnvironmentClientError> {
  const body: unknown = await response.json().catch(() => null)
  const parsed = z
    .object({ error: z.object({ code: z.string(), message: z.string() }) })
    .safeParse(body)
  const code: ErrorCode =
    response.status === 401
      ? 'auth'
      : response.status === 403
        ? 'capability_missing'
        : response.status === 404 || response.status === 410
          ? 'not_found'
          : response.status === 400 || response.status === 413 || response.status === 415
            ? 'validation'
            : 'unavailable'
  return new EnvironmentClientError(code, parsed.success ? parsed.data.error.message : fallback)
}

/**
 * Real transport. One socket, one handshake, scope subscriptions that are
 * re-established on every reconnect, and a store shared with the reducers the
 * mock uses. Commands issued while connecting, or while the socket is closing,
 * wait for the next handshake; commands issued while closed reject immediately.
 */
/** The cause the environment attached to a `workspace_unavailable` refusal.
 * It is authoritative for this failure: the cached workspace may still say
 * `available` when the folder was found unusable on open. */
function unavailableCause(error: unknown): { availability?: 'missing' | 'inaccessible' } {
  if (!isEnvironmentClientError(error) || error.code !== 'workspace_unavailable') return {}
  const details = WorkspaceUnavailableDetailsSchema.safeParse(error.details)
  return details.success ? { availability: details.data.availability } : {}
}

export function createWebSocketEnvironmentClient(
  options: WebSocketEnvironmentClientOptions,
): EnvironmentClient {
  const Socket = options.WebSocket ?? (globalThis.WebSocket as unknown as WebSocketConstructor)
  if (!Socket) throw new Error('No WebSocket implementation is available.')
  const timers = options.timers ?? {
    setTimeout: (fn, delayMs) => setTimeout(fn, delayMs),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  }
  const now = options.now ?? (() => Date.now())
  const nextRequestId = options.requestId ?? randomId
  const reconnectPolicy: ReconnectPolicy = {
    ...DEFAULT_RECONNECT,
    ...options.reconnect,
    jitter: options.reconnect?.jitter ?? DEFAULT_RECONNECT.jitter,
  }
  const random = options.random ?? Math.random
  if (options.store && !options.environmentId) {
    throw new Error('A shared store requires an environment ID.')
  }
  if (
    options.store?.getState().environment &&
    options.store.getState().environment?.environmentId !== options.environmentId
  ) {
    throw new Error('The store belongs to a different environment.')
  }
  const backingStore = options.store ?? createEnvironmentStore()
  let disposed = false
  // A disposed transport can still finish async command continuations. Those
  // continuations must not modify data now owned by its replacement.
  const store: EnvironmentStore = {
    ...backingStore,
    update(reducer) {
      if (!disposed) backingStore.update(reducer)
    },
  }
  if (options.store) {
    // Catch-ups belonged to the transport this one replaces.
    store.update((state) =>
      Object.keys(state.catchingUp).length ? { ...state, catchingUp: {} } : state,
    )
    // Held drafts stay on screen; the listing replaces them once connected.
    store.update(applyDraftsUnlisted)
  }
  store.update((state) =>
    applyConnection(state, {
      phase: 'idle',
      failure: null,
      capabilities: [],
      attempt: 0,
      retriesExhausted: false,
    }),
  )

  let socket: WebSocketLike | null = null
  let ready = false
  let manualClose = false
  let attempts = 0
  let reconnectTimer: unknown = null
  let heartbeatTimer: unknown = null
  let liveness: ClientLivenessState | null = null
  // Flow control for the current socket (docs/sync-foundations.md §7.2):
  // payload bytes received, the total last acknowledged, and the pending
  // acknowledgement timer. A fragmented message is reassembled here.
  let received = 0
  let acknowledged = 0
  let ackTimer: unknown = null
  let assembler = new FragmentAssembler()
  let environmentId = options.environmentId ?? null
  let capabilities = new Set<string>()
  /** An artifact's bytes, or its preview, on this environment's HTTP origin. */
  const artifactUrl = (input: ArtifactTarget, preview: boolean) => {
    const path =
      input.draftId !== undefined
        ? draftArtifactPath(input.draftId, input.artifactId)
        : artifactPath(input.sessionId, input.artifactId)
    return environmentHttpUrl(options.url, preview ? artifactPreviewPath(path) : path)
  }
  /** The id each unacknowledged interaction answer went out under. */
  const answerIds = new Map<string, { answer: string; commandId: string }>()
  /** Bumped on every handshake and close so a stale resync stops after its awaits. */
  let connectionGeneration = 0
  const pending = new Map<string, Pending>()
  const clientListListeners = new Set<(list: AuthorizedClientList) => void>()
  const scratchpadListeners = new Set<(scratchpad: Scratchpad) => void>()
  const queued: Array<() => void> = []
  /** Gives up on the close event of the current socket (see `awaitClose`). */
  let closeTimer: unknown = null
  /** Commands made while the socket was closing: never sent, asked again once it has closed. */
  const unsent: Array<() => void> = []
  const subscriptions = new Map<string, Subscription>()

  const patchConnection = (patch: Parameters<typeof applyConnection>[1]) =>
    store.update((state) => applyConnection(state, patch))

  const supports = (command: EnvironmentCommandName) => capabilities.has(WIRE_COMMANDS[command])

  // -------------------------------------------------------------------------
  // Transport
  // -------------------------------------------------------------------------

  /** The handshake held, but the socket under it is going away and has not said so yet. */
  const closing = () => ready && socket !== null && socket.readyState !== OPEN

  /**
   * The current socket is closing: treat it as closed after `CLOSE_GRACE_MS`
   * if its own event has not come by then. Without this the client would read
   * as connected, and refuse every command, for as long as the platform waits
   * for a peer that is gone. The event is given its moment because it carries
   * the environment's reason (a revoked token, a shutdown).
   */
  const awaitClose = (code: number, reason: string) => {
    if (closeTimer !== null) return
    closeTimer = timers.setTimeout(() => {
      closeTimer = null
      handleClose(code, reason)
    }, CLOSE_GRACE_MS)
  }

  const closeSocket = (code: number, reason: string) => {
    const current = socket
    current?.close(code, reason)
    // A close reported at once needs no waiting for.
    if (current && socket === current) awaitClose(code, reason)
  }

  const rawSend = (message: unknown) => {
    if (closing()) awaitClose(1006, '')
    if (!socket || socket.readyState !== OPEN) return false
    socket.send(JSON.stringify(message))
    // Anything sent proves this client is alive; no beat is needed for a while.
    if (liveness) liveness = { ...liveness, lastSentAtMs: now() }
    return true
  }

  const rejectAllPending = (error: EnvironmentClientError) => {
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
    for (const flush of queued.splice(0)) flush()
  }

  /** Every timer that belongs to the current socket. */
  const stopSocketTimers = () => {
    if (closeTimer !== null) timers.clearTimeout(closeTimer)
    closeTimer = null
    if (heartbeatTimer !== null) timers.clearTimeout(heartbeatTimer)
    heartbeatTimer = null
    liveness = null
    if (ackTimer !== null) timers.clearTimeout(ackTimer)
    ackTimer = null
  }

  /**
   * Liveness (docs/sync-foundations.md §7.2): a beat when nothing has been
   * sent for 10 s, and a reconnect after 45 s with no frame of any kind.
   * Frames move the clock without touching the timer; the timer reads it.
   */
  const scheduleHeartbeat = () => {
    if (!liveness) return
    if (heartbeatTimer !== null) timers.clearTimeout(heartbeatTimer)
    heartbeatTimer = null
    const action = advanceClientLiveness(liveness, now())
    if (action.type === 'disconnect') {
      closeSocket(action.code, action.reason)
      return
    }
    if (action.type === 'beat') rawSend({ type: 'beat' })
    heartbeatTimer = timers.setTimeout(scheduleHeartbeat, action.delayMs)
  }

  const sendAck = () => {
    if (ackTimer !== null) timers.clearTimeout(ackTimer)
    ackTimer = null
    if (received === acknowledged) return
    if (rawSend({ type: 'ack', received })) acknowledged = received
  }

  /**
   * One frame arrived: it proves the server alive before anything parses it,
   * counts toward the next acknowledgement, and, if it is a fragment, joins
   * its message. Returns the whole message's text once there is one.
   */
  const receiveFrame = (data: unknown): string | undefined => {
    if (liveness) liveness = { ...liveness, lastFrameAtMs: now() }
    let text: string | undefined
    let bytes: number
    if (typeof data === 'string') {
      bytes = utf8Length(data)
      text = data
    } else {
      const frame =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : undefined
      if (!frame) return undefined
      bytes = frame.byteLength
      const whole = assembler.push(frame)
      if (whole) text = new TextDecoder().decode(whole)
    }
    received += bytes
    if (received - acknowledged >= FLOW_POLICY.ackEveryBytes) sendAck()
    else {
      if (ackTimer !== null) timers.clearTimeout(ackTimer)
      ackTimer = timers.setTimeout(sendAck, FLOW_POLICY.ackDelayMs)
    }
    return text
  }

  const clearReconnect = () => {
    if (reconnectTimer !== null) timers.clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  const scheduleReconnect = (failure: ConnectionFailure) => {
    clearReconnect()
    if (reconnectPolicy.maxAttempts !== undefined && attempts >= reconnectPolicy.maxAttempts) {
      // Out of attempts: the shell reads `retriesExhausted` as "offline, needs
      // a manual retry" and only connect() starts the schedule again.
      patchConnection({ phase: 'closed', failure, attempt: attempts, retriesExhausted: true })
      return
    }
    const delay = reconnectDelayMs(reconnectPolicy, attempts, random)
    attempts += 1
    const hasConnected = store.getState().connection.hasConnected
    patchConnection({
      phase: hasConnected ? 'reconnecting' : 'connecting',
      failure,
      attempt: attempts,
      retriesExhausted: false,
    })
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = null
      open()
    }, delay)
  }

  const handleClose = (code: number, reason: string) => {
    settleClose(code, reason)
    // The phase says by now whether another connection is on its way.
    for (const submit of unsent.splice(0)) submit()
  }

  const settleClose = (code: number, reason: string) => {
    const closedSocket = socket
    socket = null
    ready = false
    stopSocketTimers()
    connectionGeneration += 1
    const closedError = new EnvironmentClientError('unavailable', reason || 'Connection closed.', {
      code,
    })
    overtakeOpens({ kind: 'closed', error: closedError })
    for (const subscription of subscriptions.values()) {
      subscription.subscriptionId = null
      subscription.inflight = false
      setHeld(subscription, undefined)
      subscription.recovery = undefined
      subscription.lagging = false
    }
    rejectAllPending(closedError)
    if (!closedSocket) return
    if (disposed || manualClose) {
      // A deliberate close is not a failed retry, so it must not read as offline.
      patchConnection({ phase: 'closed', failure: null, attempt: 0, retriesExhausted: false })
      return
    }
    // A revoked or unknown credential never works again. Redialing would only
    // spend the address's failed-credential budget, which other devices behind
    // the same tunnel share.
    if (code === CLIENT_REVOKED_CLOSE_CODE) {
      patchConnection({
        phase: 'closed',
        failure: {
          code: 'auth',
          message:
            reason === CLIENT_REVOKED_CLOSE_REASON
              ? "This device's access was revoked."
              : 'Token not recognized.',
          credentialRefusal: reason === CLIENT_REVOKED_CLOSE_REASON ? 'revoked' : 'unknown',
        },
        retriesExhausted: true,
      })
      return
    }
    const current = store.getState().connection
    if (current.phase === 'closed' && current.failure && TERMINAL_CODES.has(current.failure.code)) {
      return
    }
    scheduleReconnect(
      current.failure && TERMINAL_CODES.has(current.failure.code)
        ? current.failure
        : code === SERVER_SHUTDOWN_CLOSE_CODE && reason === SERVER_SHUTDOWN_CLOSE_REASON
          ? { code: 'unavailable', message: 'The environment shut down.', serverStopped: true }
          : {
              code: 'unavailable',
              message: reason ? `Connection closed (${reason}).` : 'Connection closed.',
            },
    )
  }

  const failTerminally = (failure: ConnectionFailure) => {
    patchConnection({ phase: 'closed', failure, retriesExhausted: true })
    manualClose = false
    const current = socket
    socket = null
    ready = false
    stopSocketTimers()
    rejectAllPending(new EnvironmentClientError(failure.code, failure.message))
    current?.close(1000, 'client_rejected')
  }

  /** The server process this transport last reached, and whether the latest handshake met a new one. */
  let serverInstance: string | undefined
  let serverRestarted = false

  const handleHandshake = (command: ProtocolHandshakeCommand, raw: unknown) => {
    let result: ReturnType<typeof parseProtocolHandshakeResult>
    try {
      result = parseProtocolHandshakeResult(command, raw)
    } catch (error) {
      failTerminally({
        code: 'validation',
        message: error instanceof Error ? error.message : 'Invalid handshake result.',
      })
      return
    }
    if (result.type === 'error') {
      const code = result.error.code
      const failure = { code, message: result.error.message }
      if (TERMINAL_CODES.has(code)) failTerminally(failure)
      else {
        patchConnection({ failure })
        closeSocket(1000, 'handshake_failed')
      }
      return
    }
    const bootstrap = result.payload
    if (environmentId && bootstrap.environmentId !== environmentId) {
      failTerminally({
        code: 'auth',
        message: `Expected environment ${environmentId} but reached ${bootstrap.environmentId}.`,
      })
      return
    }
    environmentId = bootstrap.environmentId
    capabilities = new Set(bootstrap.capabilities)
    // A different server process than the last one this transport reached:
    // the resync reopens the active chat even though its scopes are still
    // held, so the provider is loaded before the user types. A backup only:
    // the server loads a chat for any command itself (§4.7.3).
    serverRestarted = serverInstance !== undefined && serverInstance !== bootstrap.instanceId
    serverInstance = bootstrap.instanceId
    // The handshake already names the environment, so views can label it
    // without an `environment.get` round trip (or a server that lacks one).
    const label = typeof bootstrap.label === 'string' ? bootstrap.label.trim() : ''
    if (label) {
      const platform = EnvironmentPlatformSchema.safeParse(bootstrap.platform)
      const distro = parseEnvironmentDistro(bootstrap.distro)
      const environment = {
        environmentId: bootstrap.environmentId,
        name: label,
        ...(platform.success ? { platform: platform.data } : {}),
        ...(distro ? { distro } : {}),
      }
      store.update((state) => applyEnvironment(state, environment))
    }
    // Providers and their health ride the handshake too, so the composer can
    // tell a broken provider apart before the catalog read comes back.
    const providers = bootstrap.providers
    if (providers) store.update((state) => applyProviderBootstrap(state, providers))
    ready = true
    attempts = 0
    connectionGeneration += 1
    liveness = createClientLivenessState(now())
    scheduleHeartbeat()
    markResync(store.getState().activeThreadId)
    patchConnection({
      phase: 'connected',
      hasConnected: true,
      failure: null,
      capabilities: [...capabilities],
      attempt: 0,
      retriesExhausted: false,
      caughtUp: false,
    })
    for (const flush of queued.splice(0)) flush()
    const generation = connectionGeneration
    resyncing = true
    void resync().finally(() => {
      if (generation !== connectionGeneration) return
      markResync(null)
      resyncing = false
      scheduleHeldSends()
    })
  }

  const handleMessage = (data: unknown) => {
    let text: string | undefined
    try {
      text = receiveFrame(data)
    } catch {
      // A fragment out of order: the stream cannot be trusted past it.
      closeSocket(1002, 'invalid_frame')
      return
    }
    if (text === undefined) return
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return
    }
    const parsed = ServerMessageSchema.safeParse(raw)
    if (!parsed.success) return
    const message = parsed.data
    if (message.type === 'keepalive') return
    if (message.type === 'event') {
      handleEvent(raw)
      return
    }
    const requestId = message.requestId
    if (requestId === null) return
    const entry = pending.get(requestId)
    if (!entry) return
    pending.delete(requestId)
    if (message.type === 'error') {
      entry.reject(EnvironmentClientError.fromProtocol(message.error))
    } else {
      entry.resolve(raw)
    }
  }

  /**
   * Start or end holding a scope's frames. Held is what a catch-up is, whoever
   * asked for it, so the "catching up" signal for a thread is read here. Its
   * one other writer is `markResync`, for the moment before a catch-up starts.
   */
  const setHeld = (subscription: Subscription, held: Held[] | undefined) => {
    subscription.held = held
    const { scope } = subscription
    if (scope.type === 'thread') {
      store.update((state) => applyCatchingUp(state, scope.threadId, held !== undefined))
    }
  }

  /** The chat `markResync` said was catching up. */
  let resyncThreadId: string | null = null

  /**
   * From the handshake until its resync ends, the open chat is catching up,
   * whether or not its own catch-up has started: a chat with no subscription
   * yet (its open ran before the socket was ready) starts one only after the
   * catalog read, and until then what is on screen may be out of date. Written
   * in the same tick as `connected`, so nothing reads the gap. A catch-up that
   * is still running when the resync ends keeps the signal, and `setHeld` ends it.
   */
  const markResync = (threadId: string | null) => {
    const previous = resyncThreadId
    resyncThreadId = threadId
    const held = (id: string) =>
      [...subscriptions.values()].some(
        (item) => item.scope.type === 'thread' && item.scope.threadId === id && item.held,
      )
    store.update((state) => {
      const left =
        previous && previous !== threadId && !held(previous)
          ? applyCatchingUp(state, previous, false)
          : state
      return threadId ? applyCatchingUp(left, threadId, true) : left
    })
  }

  /** The scope's cursor as kept beside its copy: what a catch-up resumes from. */
  const keptCursor = (subscription: Subscription) =>
    selectCursor(store.getServerState(), subscription.scope)

  /** Where the next frame of the scope is placed against. */
  const position = (subscription: Subscription) =>
    keptCursor(subscription) ?? subscription.unanchored ?? null

  /** The copy stopped being resumable from its cursor: the next catch-up is whole. */
  const forgetCursor = (subscription: Subscription) => {
    subscription.unanchored = undefined
    store.update((state) => applyCursor(state, subscription.scope, null))
  }

  /**
   * Fold one durable record the placement table said to apply, and advance
   * the scope's cursor to it in the same update. Cursors belong to scopes,
   * not sockets or subscription IDs, so the scope is the stable key even
   * while an acknowledgement is in flight. A scope with no kept cursor has no
   * answer behind it, so its record advances nothing a catch-up may resume
   * from.
   */
  const applyRecord = (subscription: Subscription, record: DurableEvent) => {
    const scope = record.cursor.scope
    const thread = scope.type === 'thread' ? store.getState().threads[scope.threadId] : undefined
    if (thread && namesUnknownTurn(thread, record.event)) {
      subscription.needsSnapshot = true
      return
    }
    if (keptCursor(subscription)) store.update((state) => applyRecordToState(state, record))
    else {
      subscription.unanchored = record.cursor
      foldEvent(record.event)
    }
    if (record.event.name === 'session.deleted') releaseRemovedScopes()
  }

  /**
   * Place one frame against the scope's cursor (placement.ts) and act on
   * it. `live` frames arrived outside any catch-up; `held` ones waited for
   * one; `retry` is the frame that started the catch-up just answered. That
   * one gets no second recovery: if the answer still cannot place it, the
   * server said something it cannot back, and it is dropped.
   */
  const route = (subscription: Subscription, frame: Frame, mode: 'live' | 'held' | 'retry') => {
    const placement =
      frame.kind === 'record'
        ? placeRecord(position(subscription), frame.record.cursor)
        : placeTransient(position(subscription), frame.after, mode !== 'live')
    if (placement === 'apply') {
      if (frame.kind === 'record') applyRecord(subscription, frame.record)
      else foldEvent(frame.event)
    } else if (placement === 'recover') {
      if (mode === 'retry') {
        console.warn('environment-client: a frame still does not follow the caught-up cursor', {
          scope: subscription.scope,
          kind: frame.kind,
        })
      } else recoverFrom(subscription, frame)
    }
  }

  /**
   * Something this client should have received is missing, or its epoch is
   * stale: catch up from the cursor, holding `frame` until the answer. The
   * live subscription is released first; the server answers commands in
   * order, so the replay's read covers everything it would have carried.
   */
  const recoverFrom = (subscription: Subscription, frame: Frame) => {
    if (subscription.held) {
      subscription.held.push({ frame })
      return
    }
    if (subscription.subscriptionId) sendUnsubscribe(subscription.subscriptionId)
    subscription.subscriptionId = null
    subscription.inflight = false
    void recover(subscription, { frame, trigger: true }).catch(() => undefined)
  }

  /** A frame of a scope: held during a catch-up, placed at once otherwise. */
  const receive = (subscription: Subscription, frame: Frame) => {
    if (subscription.held) {
      subscription.held.push({ frame })
      return
    }
    route(subscription, frame, 'live')
    resnapshot(subscription)
  }

  /**
   * Place what waited for a catch-up, in arrival order. A frame that starts
   * the next catch-up takes the rest along behind it.
   */
  const release = (subscription: Subscription, held: readonly Held[]) => {
    for (const [index, entry] of held.entries()) {
      if (subscription.held) {
        subscription.held.push(...held.slice(index))
        return
      }
      route(subscription, entry.frame, entry.trigger ? 'retry' : 'held')
    }
  }

  /** Scopes already reported for a record naming a turn they do not hold. */
  const reportedUnknownTurns = new Set<string>()

  /** Replace a scope that received a record it cannot place (see `needsSnapshot`). */
  const resnapshot = (subscription: Subscription) => {
    if (!subscription.needsSnapshot || subscription.recovery) return
    subscription.needsSnapshot = false
    // A server bug, not a network one: said once per scope, so it is seen
    // without flooding. Each such record costs one snapshot, no more.
    const key = scopeKey(subscription.scope)
    if (!reportedUnknownTurns.has(key)) {
      reportedUnknownTurns.add(key)
      console.warn(
        'environment-client: a record named a turn this thread does not hold; replacing the thread from a snapshot',
        { scope: subscription.scope },
      )
    }
    if (subscription.subscriptionId) sendUnsubscribe(subscription.subscriptionId)
    subscription.subscriptionId = null
    subscription.inflight = false
    forgetCursor(subscription)
    void recover(subscription).catch(() => undefined)
  }

  const foldEvent = (event: ProofEvent) => store.update((state) => applyEvent(state, event))

  const bySubscriptionId = (subscriptionId: string) => {
    for (const subscription of subscriptions.values()) {
      if (subscription.subscriptionId === subscriptionId) return subscription
    }
    return undefined
  }

  /**
   * Apply an answer for a scope, from its own `subscription.replay` or from a
   * server catch-up: the tail after the cursor, or a snapshot. The answer and
   * the cursor it leaves land in one store update.
   */
  const applyAnswer = (subscription: Subscription, payload: AnswerPayload) => {
    const scope = subscription.scope
    subscription.unanchored = undefined
    if (payload.mode === 'replay') {
      // The exact tail after the cursor, folded in one store update however
      // long it is; one already held is a repeat. A record that names a turn
      // the thread does not hold stops the fold: the scope is replaced from a
      // snapshot instead (docs/sync-foundations.md §3.5).
      let cursor = keptCursor(subscription)
      // The copy went while the answer was on its way (a deletion): it has
      // nowhere to land, and a tail alone must not build a new copy.
      if (!cursor) return
      let unknownTurn = false
      store.update((state) => {
        let next = scope.type === 'thread' ? applyLiveNoticesCleared(state, scope.threadId) : state
        for (const record of payload.events) {
          if (placeRecord(cursor, record.cursor) === 'drop') continue
          const thread = scope.type === 'thread' ? next.threads[scope.threadId] : undefined
          if (thread && namesUnknownTurn(thread, record.event)) {
            unknownTurn = true
            break
          }
          next = applyEvent(next, record.event)
          cursor = record.cursor
        }
        if (unknownTurn) return applyCursor(next, scope, cursor)
        next = applyCursor(next, scope, payload.to)
        return scope.type === 'thread' ? applyThreadHydration(next, scope.threadId, 'ready') : next
      })
      if (unknownTurn) subscription.needsSnapshot = true
      if (scope.type === 'environment') releaseRemovedScopes()
      return
    }
    store.update((state) => applySnapshot(state, payload.snapshot))
    // Drafts are not in the snapshot; after a gap they are listed again. A
    // first snapshot needs no second listing: the draft sync lists on connect.
    if (scope.type === 'environment' && payload.reason !== 'initial') {
      store.update(applyDraftsUnlisted)
    }
    if (scope.type === 'environment') releaseRemovedScopes()
  }

  /**
   * A server catch-up for a lagging subscription. It starts where the server
   * stopped writing, which is where this client's cursor is; if it is not
   * (a replay from elsewhere, a snapshot older than what is held), the client
   * catches up by itself from its own cursor instead. Then everything held
   * meanwhile is placed against the new cursor.
   */
  const applyCatchup = (subscription: Subscription, payload: AnswerPayload) => {
    subscription.lagging = false
    const cursor = keptCursor(subscription)
    const fits =
      payload.mode === 'replay'
        ? cursor !== null &&
          payload.from.epoch === cursor.epoch &&
          payload.from.sequence === cursor.sequence
        : !(
            cursor &&
            payload.snapshot.cursor.epoch === cursor.epoch &&
            payload.snapshot.cursor.sequence < cursor.sequence
          )
    if (!fits) {
      if (subscription.subscriptionId) sendUnsubscribe(subscription.subscriptionId)
      subscription.subscriptionId = null
      subscription.inflight = false
      void recover(subscription).catch(() => undefined)
      return
    }
    applyAnswer(subscription, payload)
    const held = subscription.held ?? []
    setHeld(subscription, undefined)
    release(subscription, held)
    resnapshot(subscription)
  }

  const handleEvent = (raw: unknown) => {
    const live = SubscriptionEventSchema.safeParse(raw)
    if (live.success) {
      const record = live.data.payload.record
      const subscription = subscriptions.get(scopeKey(record.cursor.scope))
      if (subscription) receive(subscription, { kind: 'record', record })
      return
    }
    // A transient goes only to the subscriptions of its scope, placed after
    // the record it followed; a scope this client does not hold has no use
    // for it.
    const transient = SubscriptionTransientSchema.safeParse(raw)
    if (transient.success) {
      const { after, event } = transient.data.payload
      const subscription = subscriptions.get(scopeKey(after.scope))
      if (subscription) receive(subscription, { kind: 'transient', after, event })
      return
    }
    // The server stopped sending a subscription's live frames: hold the
    // scope, as during a catch-up, until its `subscription.catchup`.
    const lagging = SubscriptionLaggingSchema.safeParse(raw)
    if (lagging.success) {
      const subscription = bySubscriptionId(lagging.data.payload.subscriptionId)
      if (subscription) {
        subscription.lagging = true
        setHeld(subscription, subscription.held ?? [])
      }
      return
    }
    const catchup = SubscriptionCatchupSchema.safeParse(raw)
    if (catchup.success) {
      const subscription = bySubscriptionId(catchup.data.payload.subscriptionId)
      if (subscription) applyCatchup(subscription, catchup.data.payload)
      return
    }
    // The device list goes to admin holders as a whole current reading.
    const clientList = ClientListChangedEventSchema.safeParse(raw)
    if (clientList.success) {
      for (const listener of [...clientListListeners]) listener(clientList.data.payload)
      return
    }
    // A scratchpad goes, whole, to the connections that read it.
    const scratchpad = ScratchpadChangedEventSchema.safeParse(raw)
    if (scratchpad.success) {
      for (const listener of [...scratchpadListeners]) listener(scratchpad.data.payload.scratchpad)
      return
    }
    // Health is broadcast to every socket outside any scope: it is a current
    // reading, not history, so it has no cursor and no event ID to dedupe on.
    const health = ProviderHealthChangedEventSchema.safeParse(raw)
    if (health.success) {
      const { providerId, health: next } = health.data.payload
      store.update((state) => applyProviderHealth(state, providerId, next))
      return
    }
    // A new name for the environment: a current reading, broadcast to all.
    const renamed = EnvironmentChangedEventSchema.safeParse(raw)
    if (renamed.success) {
      const { environment } = renamed.data.payload
      store.update((state) => applyEnvironment(state, environment))
      return
    }
    // A provider's sign-in: a current reading, built for this connection.
    const auth = ProviderAuthChangedEventSchema.safeParse(raw)
    if (auth.success) {
      const { state: next } = auth.data.payload
      store.update((state) => applyProviderAuth(state, next))
      return
    }
    // Usage limits travel the same way: a current reading, broadcast.
    const limits = ProviderLimitsChangedEventSchema.safeParse(raw)
    if (limits.success) {
      const { providerId, limits: next } = limits.data.payload
      store.update((state) => applyProviderLimits(state, providerId, next))
    }
  }

  const open = () => {
    if (disposed || socket) return
    manualClose = false
    const protocols = options.credential
      ? ['openmanager.v1', `openmanager.auth.${options.credential}`]
      : ['openmanager.v1']
    let next: WebSocketLike
    try {
      next = new Socket(options.url, protocols)
    } catch (error) {
      scheduleReconnect({
        code: 'unavailable',
        message: error instanceof Error ? error.message : 'Could not open the connection.',
      })
      return
    }
    socket = next
    // Fragments arrive as ArrayBuffer; counters start over with each socket.
    try {
      next.binaryType = 'arraybuffer'
    } catch {
      // A fake without binary support.
    }
    received = 0
    acknowledged = 0
    assembler = new FragmentAssembler()
    const hasConnected = store.getState().connection.hasConnected
    patchConnection({ phase: hasConnected ? 'reconnecting' : 'connecting' })
    next.addEventListener('open', () => {
      if (socket !== next) return
      const command: ProtocolHandshakeCommand = {
        type: 'command',
        requestId: nextRequestId(),
        name: HANDSHAKE_NAME,
        payload: { protocolVersion: PROTOCOL_VERSION, requiredCapabilities: [] },
      }
      // Both outcomes go through the negotiated-result parser so a rejected
      // handshake is classified by protocol error code, not by transport.
      pending.set(command.requestId, {
        name: HANDSHAKE_NAME,
        resolve: (raw) => handleHandshake(command, raw),
        reject: (error) => {
          if (socket !== next) return
          handleHandshake(command, {
            type: 'error',
            requestId: command.requestId,
            error: { code: error.code, message: error.message, details: error.details },
          })
        },
      })
      next.send(JSON.stringify(command))
    })
    next.addEventListener('message', (event) => {
      if (socket === next) handleMessage(event.data)
    })
    next.addEventListener('close', (event) => {
      if (socket === next) handleClose(event.code, event.reason)
    })
    next.addEventListener('error', () => undefined)
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  const request = <N extends WireCommandName>(
    name: N,
    payload: unknown,
  ): Promise<WireResponsePayload<N>> =>
    new Promise((resolve, reject) => {
      const attempt = () => {
        if (disposed) {
          reject(new EnvironmentClientError('unavailable', 'Client is disposed.'))
          return
        }
        if (!ready) {
          reject(new EnvironmentClientError('unavailable', 'Not connected to the environment.'))
          return
        }
        if (!capabilities.has(name)) {
          reject(EnvironmentClientError.unsupported(name))
          return
        }
        const requestId = nextRequestId()
        pending.set(requestId, {
          name,
          resolve: (raw) => {
            const parsed = z.union([WIRE_RESPONSES[name], ErrorEnvelopeSchema]).safeParse(raw)
            if (!parsed.success) {
              reject(
                new EnvironmentClientError('validation', `Invalid ${name} response.`, {
                  issues: parsed.error.issues,
                }),
              )
              return
            }
            if ('error' in parsed.data) {
              reject(EnvironmentClientError.fromProtocol(parsed.data.error))
              return
            }
            resolve(parsed.data.payload as WireResponsePayload<N>)
          },
          reject,
        })
        if (!rawSend({ type: 'command', requestId, name, payload })) {
          // An open is not asked again here: the close overtakes it, and the
          // next handshake's resync opens the chat on screen.
          if (closing() && name === 'session.open') return
          pending.delete(requestId)
          if (closing()) {
            unsent.push(submit)
            return
          }
          reject(new EnvironmentClientError('unavailable', 'Connection is not open.'))
        }
      }
      const submit = () => {
        const phase = store.getState().connection.phase
        if (!ready && (phase === 'connecting' || phase === 'reconnecting')) queued.push(attempt)
        else attempt()
      }
      submit()
    })

  const sendUnsubscribe = (subscriptionId: string) => {
    if (!capabilities.has(UNSUBSCRIBE_NAME)) return
    const requestId = nextRequestId()
    pending.set(requestId, {
      name: UNSUBSCRIBE_NAME,
      resolve: () => undefined,
      reject: () => undefined,
    })
    rawSend({
      type: 'command',
      requestId,
      name: UNSUBSCRIBE_NAME,
      payload: { subscriptionId },
    })
  }

  /**
   * Fire-and-forget: the acknowledgement only supplies the subscription ID used
   * to unsubscribe later. Cursor de-duplication is keyed by scope, so events
   * that arrive before the acknowledgement are still de-duplicated and applied.
   * If the scope was dropped before the acknowledgement arrived, the server
   * subscription is released as soon as its ID is known.
   */
  const subscribe = (scope: SubscriptionScope) => {
    const key = scopeKey(scope)
    const existing = subscriptions.get(key)
    if (existing?.subscriptionId || existing?.inflight) return
    const subscription: Subscription = existing ?? {
      scope,
      subscriptionId: null,
      inflight: false,
    }
    subscriptions.set(key, subscription)
    if (!capabilities.has(SUBSCRIBE_NAME)) return
    const requestId = nextRequestId()
    pending.set(requestId, {
      name: SUBSCRIBE_NAME,
      resolve: (raw) => {
        subscription.inflight = false
        const parsed = SubscribeResponseSchema.safeParse(raw)
        if (!parsed.success) return
        const subscriptionId = parsed.data.payload.subscriptionId
        if (subscriptions.get(key) === subscription && !subscription.subscriptionId) {
          subscription.subscriptionId = subscriptionId
        } else {
          sendUnsubscribe(subscriptionId)
        }
      },
      reject: () => {
        subscription.inflight = false
      },
    })
    if (rawSend({ type: 'command', requestId, name: SUBSCRIBE_NAME, payload: { scope } })) {
      subscription.inflight = true
    } else {
      pending.delete(requestId)
    }
  }

  /**
   * Snapshot and live registration share one server boundary; reconnect uses
   * its cursor. Frames of the scope are held from the request until the
   * answer is applied, `first` (the frame that asked for it) ahead of them.
   */
  const recover = (subscription: Subscription, first?: Held): Promise<void> => {
    if (subscription.recovery) return subscription.recovery
    if (subscription.subscriptionId || subscription.inflight) return Promise.resolve()
    if (!capabilities.has(REPLAY_NAME)) {
      subscribe(subscription.scope)
      return Promise.resolve()
    }
    const key = scopeKey(subscription.scope)
    const generation = connectionGeneration
    const command: ReplayCommand = {
      type: 'command',
      requestId: nextRequestId(),
      name: REPLAY_NAME,
      payload: { scope: subscription.scope, cursor: keptCursor(subscription) },
    }
    // Frames already held (a lagging scope that now recovers by itself) stay,
    // behind the frame that asked for this catch-up.
    setHeld(subscription, [...(first ? [first] : []), ...(subscription.held ?? [])])
    const recovery = new Promise<void>((resolve, reject) => {
      const fail = (error: EnvironmentClientError) => {
        subscription.inflight = false
        setHeld(subscription, undefined)
        if (subscriptions.get(key) === subscription && generation === connectionGeneration) {
          const resumed = command.payload.cursor !== null
          // The environment has no such scope, or the answer to this cursor
          // cannot be trusted: either way the cursor promises nothing now.
          if (resumed && (error.code === 'not_found' || error.code === 'validation')) {
            forgetCursor(subscription)
          }
          // A cursor it refused must not leave the chat unloadable: once more
          // without it. That attempt carries no cursor, so it ends here.
          if (resumed && error.code === 'validation') {
            subscription.recovery = undefined
            resolve(recover(subscription))
            return
          }
          // A scope the environment no longer has is never recovered again.
          if (error.code === 'not_found') subscriptions.delete(key)
          if (subscription.scope.type === 'thread') {
            const threadId = subscription.scope.threadId
            store.update((state) => applyThreadHydration(state, threadId, 'failed'))
          } else if (error.code !== 'not_found' && ready) subscribe(subscription.scope)
        }
        reject(error)
      }
      pending.set(command.requestId, {
        name: REPLAY_NAME,
        resolve: (raw) => {
          let result: ReturnType<typeof parseReplayResult>
          try {
            result = parseReplayResult(command, raw)
          } catch (error) {
            const granted = GrantedSubscriptionSchema.safeParse(raw)
            if (granted.success) sendUnsubscribe(granted.data.payload.subscriptionId)
            fail(
              new EnvironmentClientError(
                'validation',
                error instanceof Error ? error.message : 'Invalid replay result.',
              ),
            )
            return
          }
          if (result.type === 'error') {
            fail(EnvironmentClientError.fromProtocol(result.error))
            return
          }
          subscription.inflight = false
          const payload = result.payload
          if (subscriptions.get(key) !== subscription || generation !== connectionGeneration) {
            sendUnsubscribe(payload.subscriptionId)
            resolve()
            return
          }
          subscription.subscriptionId = payload.subscriptionId
          applyAnswer(subscription, payload)
          // The catch-up is over: what waited is placed against its cursor,
          // and may start the next one.
          const held = subscription.held ?? []
          setHeld(subscription, undefined)
          subscription.recovery = undefined
          release(subscription, held)
          resolve()
        },
        reject: fail,
      })
      subscription.inflight = true
      // On a closing socket the close settles it, like a request cut off by a
      // drop: the next handshake recovers the scope.
      if (!rawSend(command) && !closing()) {
        pending.delete(command.requestId)
        fail(new EnvironmentClientError('unavailable', 'Connection is not open.'))
      }
    })
    const tracked = recovery.finally(() => {
      if (subscription.recovery === tracked) subscription.recovery = undefined
      resnapshot(subscription)
    })
    subscription.recovery = tracked
    return tracked
  }

  /** Recover a scope from its cursor (or whole, without one): every scope catches up by replay. */
  const hydrateScope = (scope: SubscriptionScope) => {
    const key = scopeKey(scope)
    let subscription = subscriptions.get(key)
    if (!subscription) {
      subscription = { scope, subscriptionId: null, inflight: false }
      subscriptions.set(key, subscription)
    }
    return recover(subscription)
  }

  /** Stops the live frames. The scope's copy and its cursor stay for the next open. */
  const unsubscribe = (scope: SubscriptionScope) => {
    const key = scopeKey(scope)
    const subscription = subscriptions.get(key)
    if (!subscription) return
    subscriptions.delete(key)
    setHeld(subscription, undefined)
    if (subscription.subscriptionId) sendUnsubscribe(subscription.subscriptionId)
  }

  /**
   * A session the store no longer holds has nothing left to catch up: its
   * copy and cursors went with it, and a scope left here would be recovered on
   * every reconnect.
   */
  const releaseRemovedScopes = () => {
    const { sessions } = store.getServerState()
    for (const { scope } of [...subscriptions.values()]) {
      if (scope.type !== 'environment' && !sessions[scope.sessionId]) unsubscribe(scope)
    }
  }

  const sessionScopes = (sessionId: string): SubscriptionScope[] => {
    if (!environmentId) return []
    const session = store.getState().sessions[sessionId]
    const scopes: SubscriptionScope[] = [{ type: 'session', environmentId, sessionId }]
    for (const threadId of session?.threadIds ?? []) {
      scopes.push({ type: 'thread', environmentId, sessionId, threadId })
    }
    return scopes
  }

  /**
   * After every handshake: environment scope, catalog reads, and the active
   * session. If the connection drops or re-handshakes while the catalog reads
   * are in flight, this run stops so it cannot queue a second `session.open`
   * behind the resync the new handshake starts.
   */
  const resync = async () => {
    if (!environmentId) return
    const generation = connectionGeneration
    const restarted = serverRestarted
    serverRestarted = false
    // The chat that was on screen when the connection came up: an open the
    // user makes meanwhile is theirs, and this does not repeat it.
    const activeAtStart = store.getState().activeSessionId
    const environment = { type: 'environment', environmentId } as const
    const key = scopeKey(environment)
    if (!subscriptions.has(key)) {
      subscriptions.set(key, { scope: environment, subscriptionId: null, inflight: false })
    }
    // Every scope recovers now, the environment first: its catch-up (a
    // replay from the cursor, or the whole environment) is the sidebar, the
    // workspaces and the composer preferences. A server subscription is
    // per-socket, so until it lands nothing of the scope is sent at all.
    for (const subscription of [...subscriptions.values()])
      void recover(subscription).catch(() => undefined)
    // Answered or refused, nothing more about the past is on its way.
    const caughtUp = () => {
      if (generation === connectionGeneration && ready) patchConnection({ caughtUp: true })
    }
    void recover(subscriptions.get(key)!).then(caughtUp, caughtUp)
    // The provider catalog is a current reading (models, health), not synced state.
    if (supports('getProviderCatalog')) {
      await commands.getProviderCatalog().catch(() => undefined)
    }
    if (generation !== connectionGeneration || !ready) return
    const activeSessionId =
      store.getState().activeSessionId === activeAtStart ? activeAtStart : null
    if (
      activeSessionId &&
      supports('openSession') &&
      (restarted ||
        !subscriptions.has(
          scopeKey({ type: 'session', environmentId, sessionId: activeSessionId }),
        ) ||
        !capabilities.has(REPLAY_NAME) ||
        store.getState().sessions[activeSessionId]?.threadIds.length === 0)
    ) {
      await commands.openSession(activeSessionId).catch(() => undefined)
    } else if (activeSessionId && !capabilities.has(REPLAY_NAME)) {
      for (const scope of sessionScopes(activeSessionId)) subscribe(scope)
    }
  }

  /**
   * Sends made while the open chat catches up wait for it, on this device, in
   * the order they were made (docs/sync-foundations.md §6.6). This orders the
   * client's own commands and decides nothing about server state: when the
   * catch-up ends the send goes, and the environment answers as it would any
   * send. What keeps the text safe is the outbox: a held entry stays on screen,
   * and in the cache, until the environment takes it.
   *
   * A connection that drops only extends the wait. Leaving the chat ends it,
   * since nothing is catching up for a chat that is not open; so does a
   * catch-up that fails. A connection given up on fails the send, with its text
   * and a retry on its row. A transport replaced leaves its held sends in the
   * store for the next client, as a reload does.
   */
  type HeldSend = {
    thread: Thread
    commandId: string
    release: () => void
    fail: (error: EnvironmentClientError) => void
  }
  const heldSends: HeldSend[] = []
  /** A handshake's resync is running: the catch-up it starts is not visible yet. */
  let resyncing = false
  let heldSendsScheduled = false
  let stopWatchingHeldSends: (() => void) | null = null

  const scheduleHeldSends = () => {
    if (heldSendsScheduled || heldSends.length === 0) return
    // A microtask, so a selection that moves in two steps (a route leaving one
    // chat and opening the next) is read once it has landed.
    heldSendsScheduled = true
    queueMicrotask(() => {
      heldSendsScheduled = false
      releaseHeldSends()
    })
  }

  const takeHeldSend = (held: HeldSend) => {
    heldSends.splice(heldSends.indexOf(held), 1)
    if (heldSends.length === 0) {
      stopWatchingHeldSends?.()
      stopWatchingHeldSends = null
    }
  }

  const releaseHeldSends = () => {
    if (disposed) return
    const state = store.getState()
    if (state.connection.phase === 'closed') {
      for (const held of [...heldSends]) {
        takeHeldSend(held)
        held.fail(
          new EnvironmentClientError('unavailable', 'Connection closed before the send went out.'),
        )
      }
      return
    }
    if (!ready || resyncing || closing()) return
    // A send waits behind the sends of its chat, never another chat's.
    const waiting = new Set<string>()
    for (const held of [...heldSends]) {
      const { threadId } = held.thread
      if (waiting.has(threadId)) continue
      const entry = store
        .getServerState()
        .threads[threadId]?.outbox.find((item) => item.commandId === held.commandId)
      if (entry?.status !== 'held') {
        // Its turn came with the catch-up, or its chat is gone: nothing to send.
        takeHeldSend(held)
        held.fail(new EnvironmentClientError('superseded', 'This send has already landed.'))
      } else if (selectChatCatchingUp(state, threadId)) {
        waiting.add(threadId)
      } else {
        takeHeldSend(held)
        store.update((current) => applyTurnSendReleased(current, held.thread, held.commandId))
        held.release()
      }
    }
  }

  const holdSend = (thread: Thread, commandId: string) =>
    new Promise<void>((release, fail) => {
      heldSends.push({ thread, commandId, release, fail })
      stopWatchingHeldSends ??= store.subscribe(scheduleHeldSends)
      scheduleHeldSends()
    })

  /**
   * Whether a send for this chat waits: behind its catch-up, behind a send that
   * does, or for the connection after one that is closing.
   */
  const mustHold = (threadId: string) =>
    closing() ||
    heldSends.some((held) => held.thread.threadId === threadId) ||
    selectChatCatchingUp(store.getState(), threadId)

  /**
   * Every command that shows its own effect before the environment confirms
   * it takes a ticket, so only the newest request for a thing may clear its
   * overlay entry (overlay.ts).
   */
  let overlayTickets = 0
  const nextTicket = () => ++overlayTickets

  type PreferenceAnswer = { preference: WorkspaceComposerPreference; revision: number }

  /**
   * A write: the requested pick shows at once as an overlay entry. Its
   * acknowledgement names the revision the change produced and the preference
   * it left; the entry shows that until server state holds the revision, and
   * a failure drops it so the screen falls back to the server's own.
   */
  const composerWrite = async <N extends Extract<WireCommandName, `composer.${string}.set`>>(
    name: N,
    payload: unknown,
    requested: ComposerPreferenceTarget | null,
    patch: WorkspaceComposerPreference,
    resolveTarget: () => ComposerPreferenceTarget | null,
  ): Promise<WorkspaceComposerPreference> => {
    const ticket = nextTicket()
    const requestedKey = requested ? overlayPreferenceKey(requested) : undefined
    if (requested && requestedKey) {
      store.update((state) =>
        updateOverlay(state, 'preferences', (entries) => ({
          ...entries,
          [requestedKey]: [
            ...(entries[requestedKey] ?? []),
            {
              ticket,
              ...requested,
              patch,
              ...(state.workspaces[requested.workspaceId] ? { listed: true as const } : {}),
            },
          ],
        })),
      )
    }
    let answer: PreferenceAnswer
    try {
      answer = (await request(name, payload)) as PreferenceAnswer
    } catch (error) {
      if (requestedKey) store.update((state) => dropPreferenceRequest(state, requestedKey, ticket))
      throw error
    }
    const target = resolveTarget()
    store.update((state) => {
      const next = requestedKey ? dropPreferenceRequest(state, requestedKey, ticket) : state
      if (!target) return next
      const held = next.composerRevisions[target.workspaceId]?.[target.providerId]
      if (held !== undefined && held >= answer.revision) return next
      const key = overlayPreferenceKey(target)
      const acknowledged = {
        ticket,
        ...target,
        patch: {},
        ...(next.workspaces[target.workspaceId] ? { listed: true as const } : {}),
        acknowledged: { revision: answer.revision, preference: answer.preference },
      }
      return updateOverlay(next, 'preferences', (entries) => ({
        ...entries,
        [key]: [...(entries[key] ?? []), acknowledged],
      }))
    })
    return answer.preference
  }

  /** An explicit pair, unless its workspace was listed when asked and is gone now. */
  const workspacePreferenceTarget = (input: ComposerPreferenceTarget) => {
    const target = { workspaceId: input.workspaceId, providerId: input.providerId }
    const wasListed = store.getState().workspaces[target.workspaceId] !== undefined
    return () =>
      wasListed && store.getState().workspaces[target.workspaceId] === undefined ? null : target
  }

  /**
   * The pair a session setter's answer belongs to. Null while the session is
   * unknown or has not reported its provider: the answer names neither, so
   * there is nowhere honest to file it.
   */
  const sessionPreferenceTarget = (sessionId: string) => (): ComposerPreferenceTarget | null => {
    const session = store.getState().sessions[sessionId]
    return session?.providerId
      ? { workspaceId: session.workspaceId, providerId: session.providerId }
      : null
  }

  /** Hide a session or workspace while it is removed; a failure shows it again. */
  const removing = async (
    id: string,
    kind: 'session' | 'workspace',
    send: () => Promise<unknown>,
  ) => {
    const ticket = nextTicket()
    store.update((state) =>
      updateOverlay(state, 'removals', (entries) => ({ ...entries, [id]: { ticket, kind } })),
    )
    try {
      await send()
    } catch (error) {
      store.update((state) => dropOverlayEntry(state, 'removals', id, ticket))
      throw error
    }
  }

  /**
   * Opens overtake one another (docs/sync-foundations.md §4.7.5). Each bump of
   * the generation records what bumped it, so an open that finds itself
   * overtaken knows its outcome: the newest open of the same session (whose
   * own outcome it follows, through any chain), `superseded` for another
   * session or a new selection, or the transport's error for a close.
   */
  type Overtaker =
    | { kind: 'open'; sessionId: string; done: Promise<void> }
    | { kind: 'select' }
    | { kind: 'closed'; error: EnvironmentClientError }
  let openGeneration = 0
  let overtaker: Overtaker = { kind: 'select' }
  function overtakeOpens(by: Overtaker) {
    openGeneration += 1
    overtaker = by
  }
  const overtaken = (sessionId: string): Promise<void> => {
    const by = overtaker
    if (by.kind === 'open' && by.sessionId === sessionId) return by.done
    if (by.kind === 'closed') return Promise.reject(by.error)
    return Promise.reject(
      new EnvironmentClientError('superseded', 'Another session was opened meanwhile.'),
    )
  }

  /**
   * One open of a session. It resolves only once its chat is loaded and
   * subscribed: every thread ready, the session's scopes held. A thread that
   * fails to load rejects it with that failure. Overtaken at any step, it
   * takes the outcome `overtaken` gives (§4.7.5).
   */
  async function openSessionAt(sessionId: string, generation: number): Promise<void> {
    const previous = store.getState().activeSessionId
    // What is already here to read, should the environment not be reachable.
    // Its messages, not its hydration: an open cut off earlier leaves a chat
    // that reads perfectly well marked as loading.
    const before = store.getState()
    const loadedThreads = (before.sessions[sessionId]?.threadIds ?? []).filter(
      (threadId) => (before.threads[threadId]?.messages.length ?? 0) > 0,
    )
    store.update((state) => applySessionOpening(state, sessionId))
    // Selected already, so the session left behind is released now, as
    // `setActiveSession` does. Waiting for the reply would leak it: a later
    // open, overtaking this one, would see this session as the previous.
    const left =
      previous && previous !== sessionId && store.getState().activeSessionId === sessionId
        ? previous
        : null
    if (left) for (const scope of sessionScopes(left)) unsubscribe(scope)
    let payload: WireResponsePayload<'session.open'>
    try {
      payload = await request('session.open', { sessionId })
    } catch (error) {
      if (generation !== openGeneration) return overtaken(sessionId)
      if (isEnvironmentClientError(error) && error.code === 'not_found') {
        store.update((state) => applySessionRemoved(state, sessionId))
        releaseRemovedScopes()
        throw error
      }
      // Not connected, with the chat already here: it stays readable, and the
      // resync that follows the next handshake opens the session for real.
      if (!ready && loadedThreads.length > 0) {
        store.update((state) => {
          let next = state
          for (const threadId of state.sessions[sessionId]?.threadIds ?? []) {
            const hydration = loadedThreads.includes(threadId) ? 'ready' : 'idle'
            next = applyThreadHydration(next, threadId, hydration)
          }
          return applyActiveSession(next, sessionId)
        })
        throw error
      }
      store.update((state) => {
        let next = state
        for (const threadId of state.sessions[sessionId]?.threadIds ?? []) {
          next = applyThreadHydration(next, threadId, 'failed')
        }
        return {
          ...applyActiveSession(next, sessionId),
          sessionOpenFailure: {
            sessionId,
            message: error instanceof Error ? error.message : 'Could not open this session.',
            // A transport or programming failure is nobody's known code.
            code:
              isEnvironmentClientError(error) && error.code !== 'superseded'
                ? error.code
                : 'internal',
            ...unavailableCause(error),
          },
        }
      })
      throw error
    }
    if (generation !== openGeneration) return overtaken(sessionId)
    store.update((state) => {
      const next = applyActiveSession(applySessionOpen(state, payload), sessionId)
      return state.activeSessionId === sessionId &&
        payload.threads.some((thread) => thread.threadId === state.activeThreadId)
        ? applyActiveThread(next, state.activeThreadId)
        : next
    })
    // A session not yet listed is selected only by the reply.
    if (!left && previous && previous !== sessionId) {
      for (const scope of sessionScopes(previous)) unsubscribe(scope)
    }
    // A thread that fails to load fails the open; the store still marks it.
    let hydrationFailure: unknown
    if (capabilities.has(REPLAY_NAME) && environmentId) {
      // The session's own scope (its summary and thread list) recovers like
      // any other; the open waits only for its threads.
      void hydrateScope({ type: 'session', environmentId, sessionId }).catch(() => undefined)
      await Promise.all(
        payload.threads.map((thread) =>
          hydrateScope({ type: 'thread', environmentId: environmentId!, ...thread })
            .then(() => {
              if (generation === openGeneration)
                store.update((state) => applyThreadHydration(state, thread.threadId, 'ready'))
            })
            .catch((error: unknown) => {
              hydrationFailure ??= error
              if (generation === openGeneration)
                store.update((state) => applyThreadHydration(state, thread.threadId, 'failed'))
            }),
        ),
      )
      // Checked again after hydration: an open overtaken meanwhile never
      // reports success for the old selection.
      if (generation !== openGeneration) return overtaken(sessionId)
      if (hydrationFailure) throw hydrationFailure
      return
    }
    store.update((state) => {
      let next = state
      for (const thread of payload.threads) {
        next = applyThreadHydration(next, thread.threadId, 'ready')
      }
      return next
    })
    if (generation !== openGeneration) return overtaken(sessionId)
    if (hydrationFailure) throw hydrationFailure
    for (const scope of sessionScopes(sessionId)) subscribe(scope)
  }

  const commands: EnvironmentCommands = {
    async getEnvironment() {
      const payload = await request('environment.get', null)
      store.update((state) => applyEnvironment(state, payload.environment))
      return payload.environment
    },
    async listWorkspaces() {
      const payload = await request('workspace.list', null)
      store.update((state) => {
        let next = state
        const known = new Set(payload.workspaces.map((workspace) => workspace.workspaceId))
        for (const workspaceId of state.workspaceOrder) {
          if (!known.has(workspaceId)) next = applyWorkspaceRemoved(next, workspaceId)
        }
        return applyWorkspaceList(next, payload.workspaces)
      })
      return payload.workspaces
    },
    async addWorkspace(input) {
      // An acknowledgement: the registration's own `workspace.updated` reaches
      // the socket before this answer (docs/sync-foundations.md §4.7.10).
      const payload = await request('workspace.add', input)
      return payload.workspace
    },
    async createProjectFolder(input) {
      // Answered like `workspace.add`: the folder's `workspace.updated` comes first.
      const payload = await request('workspace.create', { path: input.path })
      return payload.workspace
    },
    async cloneRepository(input) {
      // Answered like `workspace.add`: the clone's `workspace.updated` comes first.
      const payload = await request('workspace.clone', {
        url: input.url,
        ...(input.parentPath === undefined ? {} : { parentPath: input.parentPath }),
      })
      return payload.workspace
    },
    async removeWorkspace(workspaceId) {
      const sessions = selectSessionList(store.getState(), workspaceId)
      await removing(workspaceId, 'workspace', () => request('workspace.remove', { workspaceId }))
      for (const session of sessions) {
        for (const scope of sessionScopes(session.sessionId)) unsubscribe(scope)
      }
    },
    async resolveWorkspaceIcon(workspaceId) {
      const payload = await request('workspace.icon', { workspaceId })
      return payload.iconDataUrl
    },
    async createSession(input) {
      if (!store.getState().connection.capabilities.includes(SESSION_CREATE_EXPLICIT_CAPABILITY)) {
        throw new EnvironmentClientError(
          'capability_missing',
          'Update this environment to create sessions with an explicit provider and first message.',
        )
      }
      const payload = await request('session.create', input)
      // `session.created` is committed while the command runs, so it reaches
      // the client before this answer (the server never lets an answer
      // overtake a record). The session and its first message show from the
      // answer as an overlay entry, laid only where server state lacks them,
      // which goes once server state lists the session and its chat holds the
      // turn (pending.creates, overlay.ts). Listed as it will be: at its
      // announcement time, working on the first message if there is one.
      store.update((state) =>
        updateOverlay(state, 'creates', (entries) => ({
          ...entries,
          [payload.session.sessionId]: {
            session: {
              ...payload.session,
              providerId: input.providerId,
              status: payload.firstTurn ? 'running' : 'idle',
              updatedAt: payload.announcedAt,
              settledAt: null,
              doneAt: null,
            },
            thread: payload.thread,
            ...(payload.firstTurn ? { firstTurn: payload.firstTurn } : {}),
          },
        })),
      )
      return payload
    },
    openSession(sessionId) {
      openGeneration += 1
      const done = openSessionAt(sessionId, openGeneration)
      overtaker = { kind: 'open', sessionId, done }
      return done
    },
    async renameSession(sessionId, title) {
      // The requested title shows until server state has it, or a newer one.
      const ticket = nextTicket()
      const from = store.getServerState().sessions[sessionId]?.title ?? null
      store.update((state) =>
        updateOverlay(state, 'renames', (entries) => ({
          ...entries,
          [sessionId]: { ticket, title, from },
        })),
      )
      try {
        await request('session.rename', { sessionId, title })
      } catch (error) {
        store.update((state) => dropOverlayEntry(state, 'renames', sessionId, ticket))
        throw error
      }
    },
    async regenerateSessionTitle(sessionId) {
      // The title and its source arrive on `session.updated`.
      await request('session.title.regenerate', { sessionId })
    },
    async settleSession(sessionId, settled) {
      // The session moves at once, so the list animates on one render; the
      // latest click owns what it shows until server state agrees.
      const ticket = nextTicket()
      store.update((state) =>
        updateOverlay(state, 'settles', (entries) => ({
          ...entries,
          [sessionId]: { ticket, settled, inFlight: true, at: new Date().toISOString() },
        })),
      )
      try {
        await request('session.settle', { sessionId, settled })
      } catch (error) {
        store.update((state) => dropOverlayEntry(state, 'settles', sessionId, ticket))
        throw error
      }
      store.update((state) => settleAnswered(state, sessionId, ticket))
    },
    async pinSession(sessionId, pinned) {
      // As with a settle: the card moves at once, and the latest click owns
      // what it shows until server state agrees.
      const ticket = nextTicket()
      store.update((state) =>
        updateOverlay(state, 'pins', (entries) => ({
          ...entries,
          [sessionId]: { ticket, pinned, inFlight: true, at: new Date().toISOString() },
        })),
      )
      try {
        await request('session.pin', { sessionId, pinned })
      } catch (error) {
        store.update((state) => dropOverlayEntry(state, 'pins', sessionId, ticket))
        throw error
      }
      store.update((state) => pinAnswered(state, sessionId, ticket))
    },
    async cookSession(sessionId, cooking) {
      // The card moves at once. The answer ends the entry: by then state
      // holds the echo, and whatever brought the session back since.
      const ticket = nextTicket()
      store.update((state) =>
        updateOverlay(state, 'cooks', (entries) => ({
          ...entries,
          [sessionId]: { ticket, cooking, at: new Date().toISOString() },
        })),
      )
      try {
        await request('session.cook', { sessionId, cooking })
      } catch (error) {
        store.update((state) => dropOverlayEntry(state, 'cooks', sessionId, ticket))
        throw error
      }
      store.update((state) => cookAnswered(state, sessionId, ticket))
    },
    async acknowledgeSession(sessionId) {
      const ticket = nextTicket()
      store.update((state) =>
        updateOverlay(state, 'acks', (entries) => ({ ...entries, [sessionId]: { ticket } })),
      )
      try {
        await request('session.acknowledge', { sessionId })
      } catch (error) {
        store.update((state) => dropOverlayEntry(state, 'acks', sessionId, ticket))
        throw error
      }
    },
    async stopBackgroundTasks(input) {
      await request('session.background.stop', input)
    },
    async stopSubagent(input) {
      await request('subagent.stop', input)
    },
    async deleteSession(sessionId) {
      await removing(sessionId, 'session', () => request('session.delete', { sessionId }))
      for (const scope of sessionScopes(sessionId)) unsubscribe(scope)
    },
    async sendTurn(input) {
      const commandId = input.commandId ?? randomId()
      const thread: Thread = { threadId: input.threadId, sessionId: input.sessionId }
      // Echoed first, so the message is on screen before the round trip. The
      // id makes every later signal about this send resolve the same row.
      const artifactIds = input.artifactIds?.length ? input.artifactIds : undefined
      const held = mustHold(thread.threadId)
      store.update((state) =>
        applyTurnSending(state, thread, { commandId, text: input.text, artifactIds, held }),
      )
      try {
        if (held) await holdSend(thread, commandId)
        // The turn comes with its `turn.started`, which settles this echo by
        // its command id; the answer only says the send was taken (§3.5).
        return await request('turn.send', { ...input, artifactIds, commandId })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        store.update((state) => applyTurnSendFailed(state, thread, commandId, message))
        throw error
      }
    },
    async interruptTurn(input) {
      await request('turn.interrupt', input)
    },
    // Not sends: nothing is echoed and the outbox is not touched. A queued
    // message may wait minutes for its turn, and what shows it meanwhile is
    // the chat's queue, as the environment states it (`thread.queue.updated`).
    async queueMessage(input) {
      return await request('queue.add', followUpPayload(input))
    },
    async removeQueuedMessage(input) {
      await request('queue.remove', {
        sessionId: input.sessionId,
        threadId: input.threadId,
        queueItemId: input.queueItemId,
      })
    },
    async resumeQueue(input) {
      await request('queue.resume', { sessionId: input.sessionId, threadId: input.threadId })
    },
    async steerTurn(input) {
      return await request('turn.steer', { ...followUpPayload(input), turnId: input.turnId })
    },
    async sendSteerNow(input) {
      await request(STEER_SEND_NOW_CAPABILITY, {
        sessionId: input.sessionId,
        threadId: input.threadId,
        queueItemId: input.queueItemId,
      })
    },
    async respondToInteraction(input) {
      if (input.build && !capabilities.has(PLAN_BUILD_CAPABILITY)) {
        throw new EnvironmentClientError(
          'capability_missing',
          'This environment cannot build plans.',
        )
      }
      const { interactionId } = input.response
      // The prompt is hidden until server state no longer lists it.
      store.update((state) =>
        updateOverlay(state, 'answers', (entries) => ({
          ...entries,
          [interactionId]: { threadId: input.threadId },
        })),
      )
      const settle = () => answerIds.delete(interactionId)
      // An answer whose acknowledgement was lost may already have won. Sending
      // it again under the same id is a retry; a fresh id would be a rival.
      const answer = JSON.stringify({ response: input.response, build: input.build })
      const previous = answerIds.get(interactionId)
      const commandId =
        input.commandId ?? (previous?.answer === answer ? previous.commandId : randomId())
      answerIds.set(interactionId, { answer, commandId })
      try {
        await request('interaction.respond', { ...input, commandId })
      } catch (error) {
        // Someone else answered first: the prompt stays hidden until the event
        // says so, and the caller still hears it lost. Any other failure puts
        // the prompt back.
        if (error instanceof EnvironmentClientError && error.code === 'conflict') settle()
        else store.update((state) => dropOverlayEntry(state, 'answers', interactionId))
        throw error
      }
      settle()
    },
    async getProviderCatalog() {
      const payload = await request('provider.catalog.get', null)
      store.update((state) => applyProviderCatalog(state, payload.providers))
      return payload.providers
    },
    async probeProvider(input) {
      const payload = await request('provider.probe', input)
      store.update((state) => applyProviderProbe(state, payload.provider))
      return payload.provider
    },
    async refreshProviderLimits(input) {
      const payload = await request('provider.limits.refresh', {
        providerId: input.providerId,
        ...(input.maxAgeMs !== undefined ? { maxAgeMs: input.maxAgeMs } : {}),
      })
      store.update((state) => applyProviderLimits(state, payload.providerId, payload.limits))
      return payload.limits
    },
    async getProviderAuth(providerId) {
      const { state: auth } = await request('provider.auth.get', { providerId })
      store.update((state) => applyProviderAuth(state, auth))
      return auth
    },
    async startProviderSignIn(providerId) {
      const { state: auth } = await request('provider.auth.start', { providerId })
      store.update((state) => applyProviderAuth(state, auth))
      return auth
    },
    async submitProviderSignInCode(input) {
      const { state: auth } = await request('provider.auth.submit', {
        providerId: input.providerId,
        flowId: input.flowId,
        authorizationCode: input.authorizationCode,
      })
      store.update((state) => applyProviderAuth(state, auth))
      return auth
    },
    async cancelProviderSignIn(input) {
      const { state: auth } = await request('provider.auth.cancel', {
        providerId: input.providerId,
        flowId: input.flowId,
      })
      store.update((state) => applyProviderAuth(state, auth))
      return auth
    },
    async signOutProvider(providerId) {
      const { state: auth } = await request('provider.auth.sign_out', { providerId })
      store.update((state) => applyProviderAuth(state, auth))
      return auth
    },
    setComposerPreference: (input) =>
      composerWrite(
        'composer.preferences.set',
        {
          workspaceId: input.workspaceId,
          providerId: input.providerId,
          preference: input.preference,
        },
        { workspaceId: input.workspaceId, providerId: input.providerId },
        input.preference,
        workspacePreferenceTarget(input),
      ),
    setSessionModel: (input) =>
      composerWrite(
        'composer.model.set',
        { sessionId: input.sessionId, modelId: input.modelId },
        sessionPreferenceTarget(input.sessionId)(),
        { modelId: input.modelId },
        sessionPreferenceTarget(input.sessionId),
      ),
    setSessionMode: (input) =>
      composerWrite(
        'composer.mode.set',
        { sessionId: input.sessionId, modeId: input.modeId },
        sessionPreferenceTarget(input.sessionId)(),
        { modeId: input.modeId },
        sessionPreferenceTarget(input.sessionId),
      ),
    setSessionConfigOption: (input) =>
      composerWrite(
        'composer.config_option.set',
        { sessionId: input.sessionId, configId: input.configId, value: input.value },
        sessionPreferenceTarget(input.sessionId)(),
        {},
        sessionPreferenceTarget(input.sessionId),
      ),
    browseFolders: (path, prefix) =>
      request('filesystem.browse', {
        ...(path === undefined ? {} : { path }),
        ...(prefix === undefined ? {} : { prefix }),
      }),
    async searchMessages(query, limit) {
      return (await request('search.messages', limit === undefined ? { query } : { query, limit }))
        .hits
    },
    async getPullRequest(input) {
      const { pullRequest } = await request('pull_request.get', {
        sessionId: input.sessionId,
        repository: input.repository,
        number: input.number,
      })
      store.update((state) => applyPullRequestDetail(state, pullRequest))
      return pullRequest
    },
    listPullRequests: () => request('pull_request.list', null),
    viewPullRequest: (input) =>
      request('pull_request.view', { repository: input.repository, number: input.number }),
    async actOnPullRequest(input) {
      const { pullRequest } = await request('pull_request.act', {
        repository: input.repository,
        number: input.number,
        action: input.action,
      })
      return pullRequest
    },
    async getScratchpad(workspaceId) {
      return (await request('scratchpad.get', { workspaceId })).scratchpad
    },
    saveScratchpad: (input) =>
      request('scratchpad.save', {
        workspaceId: input.workspaceId,
        content: input.content,
        baseVersion: input.baseVersion,
      }),
    async setScratchpadSharing(input) {
      return (
        await request('scratchpad.sharing.set', {
          workspaceId: input.workspaceId,
          shareWithAgents: input.shareWithAgents,
        })
      ).scratchpad
    },
    async getEnvironmentSettings() {
      return (await request('environment.settings.get', null)).settings
    },
    async setEnvironmentSettings(patch) {
      return (await request('environment.settings.set', { settings: patch })).settings
    },
    async renameEnvironment(label) {
      const { environment } = await request('environment.rename', { label })
      store.update((state) => applyEnvironment(state, environment))
      return environment
    },
    async listDrafts() {
      const payload = await request('draft.list', null)
      store.update((state) => applyDraftList(state, payload))
      return payload
    },
    // The draft sync folds these answers itself: it alone knows which of its
    // edits each one settles.
    async saveDraft(input) {
      return (await request('draft.save', input)).draft
    },
    deleteDraft: (input) => request('draft.delete', input),
    listAuthorizedClients: () => request('client.list', null),
    async renameAuthorizedClient(clientId, label) {
      return (await request('client.rename', { clientId, label })).client
    },
    async revokeAuthorizedClient(clientId) {
      await request('client.revoke', { clientId })
    },
    async revokeOtherAuthorizedClients() {
      return (await request('client.revoke_others', null)).revokedClientIds
    },
    rotateOwnerCredential: () => request('client.owner.rotate', null),
    createPairingLink: (input) => request('pairing.create', input),
    async listPairingLinks() {
      return (await request('pairing.list', null)).links
    },
    async revokePairingLink(linkId) {
      await request('pairing.revoke', { linkId })
    },
    redeemPairingLink: (input) => request('pairing.redeem', input),
  }

  const drafts = createDraftSync({
    store,
    answers: draftAnswersOf(backingStore),
    commands,
    supported: () => capabilities.has(WIRE_COMMANDS.saveDraft),
  })

  // Sends a reload, or the transport this one replaces, left held. They wait
  // like any other, and go under their own command ids.
  if (options.store) {
    for (const { thread, outbox } of Object.values(store.getServerState().threads)) {
      for (const entry of outbox) {
        if (entry.status !== 'held') continue
        const { commandId, text, artifactIds } = entry
        void holdSend(thread, commandId)
          .then(() => request('turn.send', { ...thread, text, artifactIds, commandId }))
          .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error)
            store.update((state) => applyTurnSendFailed(state, thread, commandId, message))
          })
      }
    }
  }

  return {
    commands,
    drafts,
    getState: store.getState,
    subscribe: store.subscribe,
    supports,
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
    async fetchArtifact(input, init) {
      const cache = options.artifactCache
      // A kept copy needs no token, so it answers offline too. The original
      // serves for its preview as well.
      const kept = await cache?.read(input.artifactId).catch(() => undefined)
      if (kept) return kept
      // The token goes in this request, so it goes only where a handshake is
      // holding now. After a drop nothing says the address still leads here.
      if (!ready) {
        throw new EnvironmentClientError('unavailable', 'Not connected to the environment.')
      }
      const preview = init?.preview === true && capabilities.has(ARTIFACT_PREVIEW_CAPABILITY)
      const fetchBytes = options.fetch ?? globalThis.fetch
      let response: Response
      try {
        response = await fetchBytes(artifactUrl(input, preview), {
          headers: options.credential ? { authorization: `Bearer ${options.credential}` } : {},
          signal: init?.signal,
        })
      } catch (error) {
        if (init?.signal?.aborted) throw error
        throw new EnvironmentClientError('unavailable', 'The environment could not be reached.')
      }
      if (!response.ok) {
        throw await artifactTransferError(response, 'The artifact could not be read.')
      }
      const bytes = await response.blob()
      // Images only: a video is streamed in ranges, never kept whole. A
      // preview is not the original the cache keeps.
      if (
        cache &&
        !preview &&
        bytes.type.startsWith('image/') &&
        bytes.size <= MAX_CACHED_ARTIFACT_BYTES
      ) {
        void cache.write(input.artifactId, bytes).catch(() => undefined)
      }
      return bytes
    },
    artifactRequest(input, request) {
      // As for `fetchArtifact`: the credential goes only where a handshake holds.
      if (!ready) {
        throw new EnvironmentClientError('unavailable', 'Not connected to the environment.')
      }
      const preview = request?.preview === true && capabilities.has(ARTIFACT_PREVIEW_CAPABILITY)
      const headers: Record<string, string> = {}
      if (options.credential) headers.authorization = `Bearer ${options.credential}`
      return { url: artifactUrl(input, preview), headers, preview }
    },
    async artifactStreamUrl(input, init) {
      // The credential goes only where a handshake is holding, as for bytes.
      if (!ready) {
        throw new EnvironmentClientError('unavailable', 'Not connected to the environment.')
      }
      const fetchGrant = options.fetch ?? globalThis.fetch
      let response: Response
      try {
        response = await fetchGrant(
          environmentHttpUrl(options.url, artifactStreamPath(input.sessionId, input.artifactId)),
          {
            headers: options.credential ? { authorization: `Bearer ${options.credential}` } : {},
            signal: init?.signal,
          },
        )
      } catch (error) {
        if (init?.signal?.aborted) throw error
        throw new EnvironmentClientError('unavailable', 'The environment could not be reached.')
      }
      if (!response.ok) {
        throw await artifactTransferError(response, 'The artifact cannot be streamed.')
      }
      const grant = ArtifactStreamGrantSchema.safeParse(await response.json().catch(() => null))
      if (!grant.success) {
        throw new EnvironmentClientError('unavailable', 'The artifact cannot be streamed.')
      }
      return {
        url: environmentHttpUrl(options.url, grant.data.path),
        expiresAt: grant.data.expiresAt,
        ...(grant.data.posterPath
          ? { posterUrl: environmentHttpUrl(options.url, grant.data.posterPath) }
          : {}),
        ...(grant.data.width !== undefined ? { width: grant.data.width } : {}),
        ...(grant.data.height !== undefined ? { height: grant.data.height } : {}),
        ...(grant.data.durationSeconds !== undefined
          ? { durationSeconds: grant.data.durationSeconds }
          : {}),
      }
    },
    async fetchToolOutput(input, init) {
      // As with an artifact, the token goes only where a handshake is holding.
      if (!ready) {
        throw new EnvironmentClientError('unavailable', 'Not connected to the environment.')
      }
      const fetchText = options.fetch ?? globalThis.fetch
      let response: Response
      try {
        response = await fetchText(
          environmentHttpUrl(options.url, toolOutputPath(input.sessionId, input.toolCallId)),
          {
            headers: options.credential ? { authorization: `Bearer ${options.credential}` } : {},
            signal: init?.signal,
          },
        )
      } catch (error) {
        if (init?.signal?.aborted) throw error
        throw new EnvironmentClientError('unavailable', 'The environment could not be reached.')
      }
      if (!response.ok) {
        throw await artifactTransferError(response, 'The tool output could not be read.')
      }
      return response.text()
    },
    async uploadArtifact(input, init) {
      // The ticket is single use and bound to this credential and session;
      // the environment spends it before it reads a byte.
      const ticket = await request(UPLOAD_TICKET_COMMAND, {
        ...(input.sessionId !== undefined
          ? { sessionId: input.sessionId }
          : { workspaceId: input.workspaceId }),
        name: input.name,
        mimeType: input.mimeType,
        sizeBytes: input.bytes.size,
      })
      const fetchBytes = options.fetch ?? globalThis.fetch
      let response: Response
      try {
        response = await fetchBytes(environmentHttpUrl(options.url, ticket.uploadPath), {
          method: 'PUT',
          headers: {
            ...(options.credential ? { authorization: `Bearer ${options.credential}` } : {}),
            'content-type': input.mimeType,
          },
          body: input.bytes,
          signal: init?.signal,
        })
      } catch (error) {
        if (init?.signal?.aborted) throw error
        throw new EnvironmentClientError('unavailable', 'The environment could not be reached.')
      }
      if (!response.ok) throw await artifactTransferError(response, 'The upload was refused.')
      const parsed = UploadResultSchema.safeParse(await response.json().catch(() => null))
      if (!parsed.success) {
        throw new EnvironmentClientError('validation', 'Invalid upload response.', {
          issues: parsed.error.issues,
        })
      }
      return parsed.data
    },
    setActiveSession: (sessionId) => {
      overtakeOpens({ kind: 'select' })
      const previous = store.getState().activeSessionId
      // Subscriptions outlive the store's active session, so a session left
      // behind here would be re-subscribed by the next reconnect resync and
      // keep mutating the store. `openSession` releases the previous session
      // itself, and a repeated ID is left alone so its scopes stay live.
      if (previous && previous !== sessionId) {
        for (const scope of sessionScopes(previous)) unsubscribe(scope)
      }
      store.update((state) => applyActiveSession(state, sessionId))
    },
    setActiveThread: (threadId) => store.update((state) => applyActiveThread(state, threadId)),
    connect() {
      if (disposed) return
      clearReconnect()
      attempts = 0
      const current = store.getState().connection
      if (current.failure && TERMINAL_CODES.has(current.failure.code)) {
        patchConnection({ failure: null })
      }
      // Any explicit connect() is a fresh start, including one the shell makes
      // on behalf of the user after retries were exhausted.
      patchConnection({ attempt: 0, retriesExhausted: false })
      // A socket that disconnect() is still closing keeps open() from creating
      // a new one; clearing the flag lets its close event schedule a reconnect.
      manualClose = false
      open()
    },
    disconnect() {
      clearReconnect()
      manualClose = true
      if (!socket) {
        patchConnection({ phase: 'closed', failure: null, retriesExhausted: false })
        return
      }
      closeSocket(1000, 'client_disconnect')
    },
    dispose() {
      if (disposed) return
      disposed = true
      clientListListeners.clear()
      scratchpadListeners.clear()
      // Waiting edits stay in the store for the client that takes it over.
      drafts.dispose()
      connectionGeneration += 1
      overtakeOpens({
        kind: 'closed',
        error: new EnvironmentClientError('unavailable', 'Client is disposed.'),
      })
      // Held sends stay in the store for the client that takes it over; a
      // disposed transport cannot mark them failed.
      for (const held of [...heldSends]) {
        takeHeldSend(held)
        held.fail(new EnvironmentClientError('unavailable', 'Client is disposed.'))
      }
      clearReconnect()
      stopSocketTimers()
      const current = socket
      socket = null
      ready = false
      rejectAllPending(new EnvironmentClientError('unavailable', 'Client is disposed.'))
      for (const submit of unsent.splice(0)) submit()
      current?.close(1000, 'client_disposed')
      backingStore.update((state) => {
        let next = state
        for (const thread of Object.values(state.threads)) {
          for (const entry of thread.outbox) {
            if (entry.status === 'pending') {
              next = applyTurnSendFailed(
                next,
                thread.thread,
                entry.commandId,
                'Connection closed before the send was confirmed.',
              )
            }
          }
          if (thread.hydration === 'loading')
            next = applyThreadHydration(next, thread.thread.threadId, 'idle')
        }
        return applyConnection(next, { phase: 'closed' })
      })
    },
  }
}
