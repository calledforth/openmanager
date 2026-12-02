import {
  PROVIDER_AUTH_CANCEL_CAPABILITY,
  PROVIDER_AUTH_CHANGED_EVENT,
  PROVIDER_AUTH_GET_CAPABILITY,
  PROVIDER_AUTH_SIGN_OUT_CAPABILITY,
  PROVIDER_AUTH_START_CAPABILITY,
  PROVIDER_AUTH_SUBMIT_CAPABILITY,
  ProviderAuthChangedEventSchema,
  ProviderAuthCommandSchemas,
  ProviderAuthResponseSchemas,
  type CommandEnvelope,
  type ErrorCode,
  type EventEnvelope,
  type ProviderAuthState,
  type ProviderBootstrap,
} from '@openmanager/protocol/node'
import {
  AntigravityAuthController,
  AntigravityAuthError,
  acpCommandBin,
  antigravity,
  antigravityLoginInstruction,
  antigravityProfilePaths,
  prepareAntigravityProfile,
  providers,
  readAntigravitySignInStatus,
  resolveStateDir,
  type AgentRuntime,
  type AntigravityAuthErrorCode,
  type AntigravityLogin,
  type AntigravityLoginSnapshot,
  type HostLogEntry,
} from '@agentpack/runtime/node'
import type { AuthenticatedClient } from './authorized-clients.ts'
import type { CommandContext } from './command-context.ts'
import type { Logger } from './logger.ts'

/** The providers a client can sign in. Antigravity only: its CLI runs here
 * and has no browser to open, so the link has to travel to the user. */
const SIGN_IN_PROVIDER = 'antigravity'

const COMMANDS = new Set<string>([
  PROVIDER_AUTH_START_CAPABILITY,
  PROVIDER_AUTH_SUBMIT_CAPABILITY,
  PROVIDER_AUTH_CANCEL_CAPABILITY,
  PROVIDER_AUTH_GET_CAPABILITY,
  PROVIDER_AUTH_SIGN_OUT_CAPABILITY,
])

const errorResult = (requestId: string, code: ErrorCode, message: string) => ({
  type: 'error' as const,
  requestId,
  error: { code, message },
})

/** The live connections sign-in states go to: each follower gets its own,
 * with the link only for the client that started the sign-in. */
export interface ProviderAuthSockets {
  hasFollowers(topic: string): boolean
  publishToFollowers(topic: string, build: (client: AuthenticatedClient) => EventEnvelope): void
}

/** The parts of the agent runtime a sign-in touches. */
export type ProviderAuthRuntime = Pick<AgentRuntime, 'stopProviderRuntimes' | 'holdProvider'> & {
  health: Pick<
    AgentRuntime['health'],
    'observeAuthenticated' | 'observeAuthRequired' | 'refresh' | 'onChange'
  >
}

const ERROR_CODES: Record<AntigravityAuthErrorCode, ErrorCode> = {
  busy: 'conflict',
  not_waiting: 'conflict',
  already_submitted: 'conflict',
  invalid_code: 'validation',
  not_active: 'not_found',
  setup_failed: 'internal',
  sign_out_failed: 'internal',
}

/** What a chat that tries to start on Antigravity meanwhile is told. */
const HOLD_MESSAGE = "Antigravity's sign-in is changing. Send again in a moment."

/**
 * Signing a provider in to its account from any client (protocol
 * `provider.auth.*`), for Antigravity: Google's own `agy acp --login` runs
 * here against OpenManager's profile, its link goes to the client that asked,
 * and the code that client pastes goes back to it.
 *
 * The rules that matter, all enforced here or by the socket before it:
 * - Changing a sign-in needs `admin`; reading the state needs `read`.
 * - The link goes only to the client that started the sign-in, while that
 *   client still holds `admin`, and only that client may answer it. Others
 *   see that a sign-in is running.
 * - The binary and the profile are this environment's own configuration
 *   (`ACP_ANTIGRAVITY_BIN`, else `agy`, else `antigravity`; the data
 *   directory). Nothing a client sends names either.
 * - While the credential changes, Antigravity is held
 *   (`AgentRuntime.holdProvider`): from the code being sent until the CLI is
 *   done, and for the whole of a sign-out. Live sessions are stopped once
 *   held and again before the hold ends, so nothing keeps running on the
 *   account being replaced or signed out, and nothing can start on it
 *   meanwhile. Starting a sign-in stops nothing: until a code goes, the
 *   stored sign-in is untouched.
 * - The pasted code is never logged or audited, and nothing here reads the
 *   stored token.
 */
export function createProviderAuth(deps: {
  runtime: ProviderAuthRuntime
  /** The environment's data directory; the profile lives under it. */
  stateDir: string | undefined
  sockets: () => ProviderAuthSockets
  log: Logger
  /** Whether a client holds `admin` now. The owner of a sign-in whose grant
   * was narrowed since it started is no longer shown its link. */
  hasAdmin?: (clientId: string) => boolean
  /** A new sign-in was stored, and the provider is no longer held: read its
   * usage limits again (they belong to the account). */
  onSignedIn?: () => void
  /** Injected by tests; one is built otherwise. */
  controller?: AntigravityAuthController
  /** The executable to run; `acpCommandBin` of the provider's config by default. */
  binaryPath?: () => string
  /** Whether Antigravity is configured on this environment. */
  enabled?: boolean
}) {
  const enabled = deps.enabled ?? SIGN_IN_PROVIDER in providers
  const paths = antigravityProfilePaths(resolveStateDir(deps.stateDir))
  const hostLog = (entry: HostLogEntry) =>
    deps.log(entry.level, entry.message, isFields(entry.data) ? entry.data : undefined)
  const controller = deps.controller ?? new AntigravityAuthController({ log: hostLog })
  const binaryPath = deps.binaryPath ?? (() => acpCommandBin(antigravity.command, process.env))
  const hasAdmin = deps.hasAdmin ?? (() => true)

  let login: AntigravityLogin | undefined
  let owner: string | undefined
  /** The last state with no flow running: a finished one, or a sign-out. */
  let settled: AntigravityLoginSnapshot | undefined
  /** Read from the token file each time state is sent, so a sign-in made or
   * lost elsewhere (a terminal, an expiry) is current. */
  let signedIn: boolean | null = null
  let stopped = false
  let announceScheduled = false
  /** Each flow's hold on Antigravity, by flow id: from its code being sent
   * (or its sign-in landing) until it is settled. Per flow, so a stale answer
   * about one sign-in can never release another's. */
  const flowHolds = new Map<string, () => void>()
  /** One start or sign-out at a time; the controller refuses overlaps too,
   * but the session stops around them must not race either. */
  let busy: Promise<unknown> = Promise.resolve()

  /** When the sign-in stored before each flow started was written, by flow
   * id; null for none. A different value after the flow is a new sign-in. */
  const baselines = new Map<string, number | null>()

  const readStatus = async () => {
    const status = await readAntigravitySignInStatus(paths.geminiDir)
    signedIn = status.signedIn
    return status
  }
  const refreshSignedIn = async (): Promise<boolean> => (await readStatus()).signedIn

  const holdFor = (flowId: string): (() => void) => {
    let release = flowHolds.get(flowId)
    if (!release) {
      release = deps.runtime.holdProvider(SIGN_IN_PROVIDER, HOLD_MESSAGE)
      flowHolds.set(flowId, release)
    }
    return release
  }
  const dropHold = (flowId: string) => {
    flowHolds.get(flowId)?.()
    flowHolds.delete(flowId)
  }

  const stateFor = (clientId: string | undefined): ProviderAuthState => {
    const snapshot = login?.snapshot() ?? settled
    const mine = owner !== undefined && owner === clientId && hasAdmin(owner)
    if (!snapshot) {
      return {
        providerId: SIGN_IN_PROVIDER,
        flowId: null,
        phase: 'idle',
        authorizationUrl: null,
        redirectKind: null,
        message: null,
        detail: null,
        deadline: null,
        ownedByYou: false,
        signedIn,
      }
    }
    const running = !snapshot.result
    const result = snapshot.result
    return {
      providerId: SIGN_IN_PROVIDER,
      flowId: snapshot.loginId,
      phase: snapshot.phase,
      authorizationUrl: mine ? snapshot.authorizationUrl : null,
      redirectKind: snapshot.redirectKind,
      message: running && !mine ? 'Sign-in is in progress on another device.' : snapshot.message,
      detail: result?.outcome === 'failed' ? (result.detail ?? null) : null,
      deadline: snapshot.deadline,
      ownedByYou: mine,
      signedIn,
    }
  }

  /** Coalesced to one announcement per turn of the event loop. Each one
   * reads the token file again first. */
  const announce = () => {
    if (announceScheduled || stopped) return
    announceScheduled = true
    setImmediate(() => {
      void (async () => {
        try {
          await refreshSignedIn()
        } finally {
          announceScheduled = false
        }
        if (stopped) return
        const sockets = deps.sockets()
        if (!sockets.hasFollowers(PROVIDER_AUTH_CHANGED_EVENT)) return
        sockets.publishToFollowers(PROVIDER_AUTH_CHANGED_EVENT, (client) =>
          ProviderAuthChangedEventSchema.parse({
            type: 'event',
            name: PROVIDER_AUTH_CHANGED_EVENT,
            payload: { state: stateFor(client.clientId) },
          }),
        )
      })().catch((error: unknown) => {
        deps.log('error', 'provider sign-in state was not announced', { reason: String(error) })
      })
    })
  }

  // A sign-in made or lost outside these commands (a terminal, an expiry a
  // session found) shows up as a health change; tell the followers.
  const stopHealth = deps.runtime.health.onChange((providerId) => {
    if (providerId === SIGN_IN_PROVIDER) announce()
  })

  const respond = async (
    name: keyof typeof ProviderAuthResponseSchemas,
    requestId: string,
    clientId: string,
  ) => {
    await refreshSignedIn()
    return ProviderAuthResponseSchemas[name].parse({
      type: 'response',
      requestId,
      payload: { state: stateFor(clientId) },
    })
  }

  const refusal = (requestId: string, error: unknown) => {
    if (error instanceof AntigravityAuthError) {
      return errorResult(requestId, ERROR_CODES[error.code], error.message)
    }
    deps.log('error', 'provider sign-in failed', { reason: String(error) })
    return errorResult(requestId, 'internal', 'Antigravity sign-in failed. Try again.')
  }

  const stopSessions = async (why: string) => {
    const count = await deps.runtime.stopProviderRuntimes(SIGN_IN_PROVIDER)
    if (count > 0) deps.log('info', 'antigravity sessions stopped', { count, why })
  }

  /** Record a finished sign-in once, from whichever notices first: its own
   * result, or the cancel that ended it. */
  /** Each settle in progress, by flow id, so a second caller (the cancel
   * command, after the flow's own result) waits for the first one instead of
   * answering while its hold is still up. */
  const settling = new Map<string, Promise<void>>()

  const settle = (flow: AntigravityLogin): Promise<void> => {
    const running = settling.get(flow.id)
    if (running) return running
    if (login !== flow) return Promise.resolve()
    const work = settleOnce(flow).finally(() => settling.delete(flow.id))
    settling.set(flow.id, work)
    return work
  }

  const settleOnce = async (flow: AntigravityLogin) => {
    settled = flow.snapshot()
    login = undefined
    try {
      const status = await readStatus()
      const result = settled.result
      // A new sign-in landed, whatever the flow says: a cancel or a timeout
      // can come after the CLI already stored it.
      const stored = status.signedIn && status.writtenAt !== (baselines.get(flow.id) ?? null)
      if (result?.outcome === 'signed_in' || stored) {
        // Anything that started on the old sign-in goes before this flow's
        // hold lifts: under it nothing could start, but one already opening
        // when it was taken is waited for and stopped here. A sign-in that
        // landed with no code sent through here (the CLI stored it itself)
        // took no hold yet, and takes one for this stop.
        holdFor(flow.id)
        try {
          await stopSessions('signed in')
        } catch (error) {
          deps.log('error', 'antigravity sessions were not stopped after sign-in', {
            reason: String(error),
          })
        }
        // The hold lifts before anyone hears of the sign-in: what hearing it
        // starts (a health re-check, a usage read for the new account) runs
        // the CLI, and a held provider would refuse it.
        dropHold(flow.id)
        deps.runtime.health.observeAuthenticated(SIGN_IN_PROVIDER, 'oauth-personal')
        // Re-check now rather than at the next interval, so a composer that
        // refused Antigravity a moment ago offers it straight away.
        void deps.runtime.health.refresh(SIGN_IN_PROVIDER, 'user').catch(() => undefined)
        // The limits shown belong to the account; a new sign-in may be
        // another one, which health alone does not tell apart (signed in
        // before and after).
        deps.onSignedIn?.()
      }
      if (result) {
        deps.log('info', 'antigravity sign-in ended', {
          outcome: result.outcome,
          ...(result.outcome === 'failed' ? { reason: result.reason } : {}),
        })
      }
    } finally {
      dropHold(flow.id)
      baselines.delete(flow.id)
      announce()
    }
  }

  const watch = (started: AntigravityLogin) => {
    started.subscribe(() => announce())
    void started.result.then(() => settle(started))
  }

  const start = async (requestId: string, context: CommandContext) => {
    const existing = login
    if (existing && !existing.snapshot().result) {
      // Asking again from the same device shows the same link; from another,
      // the sign-in is someone else's.
      if (owner === context.clientId)
        return respond(PROVIDER_AUTH_START_CAPABILITY, requestId, context.clientId)
      return errorResult(
        requestId,
        'conflict',
        'Antigravity sign-in is already in progress on another device.',
      )
    }
    const before = await readStatus()
    const started = await controller.startLogin({
      geminiDir: paths.geminiDir,
      binaryPath: binaryPath(),
      baseEnv: process.env,
      prepare: () => prepareAntigravityProfile({ paths, log: hostLog }),
    })
    if (stopped) {
      // Shut down while the profile was being prepared: the CLI must not
      // outlive the server, nor its throwaway folder.
      await started.cancel()
      return errorResult(requestId, 'unavailable', 'The environment is shutting down.')
    }
    login = started
    owner = context.clientId
    settled = undefined
    baselines.set(started.id, before.signedIn ? before.writtenAt : null)
    watch(started)
    deps.log('info', 'antigravity sign-in started', { clientId: context.clientId })
    announce()
    return respond(PROVIDER_AUTH_START_CAPABILITY, requestId, context.clientId)
  }

  const submit = async (
    requestId: string,
    context: CommandContext,
    flowId: string | undefined,
    code: string,
  ) => {
    const current = login
    if (!current || current.id !== flowId || owner !== context.clientId) {
      return errorResult(requestId, 'not_found', 'This sign-in is no longer active here.')
    }
    // Refused before anything is stopped: a mistyped code costs nothing.
    current.checkCode(code)
    const mine = holdFor(current.id)
    let sent = false
    try {
      await stopSessions('code sent')
      current.submitCode(code)
      sent = true
    } catch (error) {
      // Nothing went to the CLI (the flow ended while sessions were stopping,
      // or stopping them failed), so this submit's hold goes now rather than
      // with the flow. Only this flow's, only if it is still this one, and
      // not while another submit of the same flow has a code out.
      if (!sent && flowHolds.get(current.id) === mine && current.snapshot().phase !== 'verifying')
        dropHold(current.id)
      throw error
    }
    return respond(PROVIDER_AUTH_SUBMIT_CAPABILITY, requestId, context.clientId)
  }

  const signOut = async (requestId: string, context: CommandContext) => {
    const release = deps.runtime.holdProvider(SIGN_IN_PROVIDER, HOLD_MESSAGE)
    try {
      await stopSessions('signing out')
      const running = login
      const result = await controller.signOut({
        geminiDir: paths.geminiDir,
        binaryPath: binaryPath(),
        baseEnv: process.env,
      })
      // The controller cancelled a running sign-in first; its watcher must not
      // put the cancellation back over the sign-out.
      if (running && login === running) login = undefined
      if (running) {
        dropHold(running.id)
        baselines.delete(running.id)
      }
      owner = undefined
      settled = undefined
      // Nothing could start meanwhile; this catches a start that was already
      // opening when the hold was taken.
      await stopSessions('signed out')
      await refreshSignedIn()
      deps.log('info', 'antigravity signed out', { clientId: context.clientId, via: result.via })
    } finally {
      release()
    }
    // Told once the hold is gone, as for a sign-in: what hearing it starts
    // must not be refused by a hold that is already over.
    deps.runtime.health.observeAuthRequired(
      SIGN_IN_PROVIDER,
      'Antigravity is not signed in for OpenManager.',
      antigravityLoginInstruction({
        command: binaryPath(),
        geminiDir: paths.geminiDir,
        platform: process.platform,
      }),
    )
    announce()
    return respond(PROVIDER_AUTH_SIGN_OUT_CAPABILITY, requestId, context.clientId)
  }

  /** Serialize starts and sign-outs; their answers stay theirs. */
  const exclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const next = busy.then(task)
    busy = next.catch(() => undefined)
    return next
  }

  const handle = async (command: CommandEnvelope, context: CommandContext): Promise<unknown> => {
    const { requestId } = command
    if (!enabled) return errorResult(requestId, 'not_found', 'Provider not found.')
    if (stopped) return errorResult(requestId, 'unavailable', 'The environment is shutting down.')
    const schema =
      ProviderAuthCommandSchemas[command.name as keyof typeof ProviderAuthCommandSchemas]
    const parsed = schema.safeParse(command)
    if (!parsed.success) {
      return errorResult(requestId, 'validation', 'Invalid provider sign-in request.')
    }
    const payload = parsed.data.payload as { providerId: string; flowId?: string }
    if (payload.providerId !== SIGN_IN_PROVIDER) {
      return errorResult(requestId, 'not_found', 'This provider cannot be signed in from here.')
    }
    // Every command that names the sign-in also follows it: the follow ends
    // with the connection, and a client back from the browser on a new one
    // must hear how its sign-in ends.
    context.follow?.(PROVIDER_AUTH_CHANGED_EVENT)
    try {
      switch (command.name) {
        case PROVIDER_AUTH_GET_CAPABILITY:
          return await respond(PROVIDER_AUTH_GET_CAPABILITY, requestId, context.clientId)
        case PROVIDER_AUTH_START_CAPABILITY:
          return await exclusive(() => start(requestId, context))
        case PROVIDER_AUTH_SUBMIT_CAPABILITY: {
          const { authorizationCode } = (parsed.data as { payload: { authorizationCode: string } })
            .payload
          return await submit(requestId, context, payload.flowId, authorizationCode)
        }
        case PROVIDER_AUTH_CANCEL_CAPABILITY: {
          // Any admin may cancel: a sign-in left open on a lost phone must not
          // hold the provider until it times out.
          const current = login
          if (!current || current.id !== payload.flowId) {
            return errorResult(requestId, 'not_found', 'This sign-in is no longer active here.')
          }
          await current.cancel()
          await settle(current)
          return await respond(PROVIDER_AUTH_CANCEL_CAPABILITY, requestId, context.clientId)
        }
        case PROVIDER_AUTH_SIGN_OUT_CAPABILITY:
          return await exclusive(() => signOut(requestId, context))
      }
    } catch (error) {
      return refusal(requestId, error)
    }
    return undefined
  }

  void refreshSignedIn().catch(() => undefined)

  return {
    dispatch(command: CommandEnvelope, context: CommandContext): Promise<unknown> | undefined {
      if (!COMMANDS.has(command.name)) return undefined
      return handle(command, context)
    },

    /** What a provider entry says about signing it in. */
    signInOf(providerId: string): ProviderBootstrap['signIn'] {
      return enabled && providerId === SIGN_IN_PROVIDER ? { kind: 'google' } : undefined
    },

    /** Stop any running sign-in and refuse new commands. For shutdown. */
    async stop(): Promise<void> {
      stopped = true
      stopHealth()
      await controller.dispose()
      for (const flowId of [...flowHolds.keys()]) dropHold(flowId)
    },
  }
}

export type ProviderAuthService = ReturnType<typeof createProviderAuth>

function isFields(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
