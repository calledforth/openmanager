import type {
  AgentInfo,
  AuthMethod,
  AvailableCommand,
  ModeListing,
  ModelListing,
  PromptCapabilities,
  ProviderId,
  ProviderPolicy,
  ProviderSessionInfo,
  UsageLimitsResult,
} from '@agentpack/contract'
import type { BackendEvent } from '../backends/Backend.js'
import type { ThreadId } from './lifecycle.js'

/** A throwaway process for provider-level questions that must not touch a live
 * session: `session/list`, health probes, model catalogs.
 *
 * A session runtime cannot answer these — it exists per thread, and the callers
 * (`AgentHost.ensureProvider`, `AgentHost.refreshSessionTitles`) have no thread
 * at all, only a workspace. They currently fake one with `desktop-bootstrap:*`
 * / `session-metadata:*` pseudo-thread ids against the shared per-provider
 * process. With per-session processes there is no shared process to borrow, so
 * these get their own short-lived one.
 *
 * Running probes out-of-process is also what makes continuous health checking
 * safe: on Cursor every model/config write is process-global, so probing
 * inside a live session process would change the model a user's turn runs on. */
export interface ProbeRuntime {
  readonly providerId: ProviderId
  /** Spawn, `initialize`, and `authenticate` if the agent offers a method. */
  probe(): Promise<ProbeResult>
  /** The periodic health check, when it is cheaper than `probe()`: a CLI
   * whose server costs too much to start every few minutes answers from its
   * version alone (`ProbeResult.authUnchecked`). Absent: `probe()`. */
  check?(): Promise<ProbeResult>
  /** Paginated `session/list`. Requires `probe()` to have reported
   * `sessionListAdvertised`. Cheap: ~55ms per page. */
  listSessions(cwd: string): Promise<ProviderSessionInfo[]>
  /** Model catalog, by whatever route the provider offers that leaves nothing
   * behind: the handshake's own list, an extension request, the provider's
   * CLI. Empty means "could not say", never "offers no models", and a
   * provider with no such route always answers empty. Asked in this
   * throwaway process, never in a live one. A provider whose route also
   * reaches its modes answers those alongside. */
  listModels(cwd: string): Promise<ModelCatalogListing>
  /** The account's plan limits, read in this throwaway process. Absent for a
   * provider with no way to report them. */
  readUsageLimits?(): Promise<UsageLimitsResult>
  /** Put away a provider session the user deleted in openmanager, where the
   * provider keeps the ones nobody uses any more (Codex: `thread/archive`),
   * never a hard delete. Resolves when it is put away or was already gone.
   * Absent for a provider that keeps no such place. */
  archiveSession?(sessionId: string): Promise<void>
  /** Always call; the process leaks otherwise. */
  dispose(): Promise<void>
}

/** A model catalog, plus the modes when the route that read it could see them. */
export type ModelCatalogListing = ModelListing & { modes?: ModeListing }

export type ProbeResult = {
  agentInfo?: AgentInfo
  protocolVersion?: string
  authMethods: AuthMethod[]
  /** True when no auth method was offered, or the offered one succeeded. */
  authenticated: boolean
  /** Populated when authentication was attempted and refused. */
  authError?: string
  /** The probe never asked whether the user is signed in (a CLI too costly
   * to start for a health check, `AcpProviderConfig.health`): `authenticated`
   * says nothing, and health keeps what a session last found out. */
  authUnchecked?: true
  /** Who is signed in, as health shows it (an email, "API key"). Absent
   * when the provider does not say. */
  accountLabel?: string
  /** How the installed version compares with what openmanager supports,
   * when the provider can tell. A version too old to run is a thrown
   * `ProviderVersionUnsupportedError` instead. */
  update?: ProbeUpdateAdvisory
  /** What the provider's own configuration rules out (a managed policy, a
   * switched-off feature), read before any session exists. Absent when the
   * probe has no way to ask; empty when it asked and nothing is. */
  policy?: ProviderPolicy
  promptCapabilities?: PromptCapabilities
  sessionListAdvertised: boolean
  loadSessionAdvertised: boolean
  /** Slash commands the provider knows about before any session exists.
   *
   * Absent over ACP, where `available_commands_update` only ever arrives as a
   * `session/update` on a live session — so an ACP probe leaves this undefined
   * rather than reporting an empty list, which would read as "this agent has
   * no commands". A provider whose catalog is static and readable at handshake
   * time fills it in, and the bootstrap surfaces it without waiting for a
   * session. */
  commands?: AvailableCommand[]
  /** Model catalog the handshake itself carried.
   *
   * Absent over ACP for the same reason `commands` is: `initialize` has no
   * field for it, so an ACP probe leaves this undefined rather than reporting
   * an empty catalog. Claude Code answers it at handshake time — `initialize`
   * carries `models`. Everyone else is asked separately, through
   * `listModels`.
   *
   * One or the other has to answer before any session exists. A composer can
   * only list providers it has seen models from, so a provider that names its
   * models nowhere but on a live session is invisible and therefore
   * unselectable: it cannot produce models until it is chosen, and it cannot
   * be chosen until it has produced models. */
  models?: ModelListing
  /** Permission/mode catalog the provider knows about before any session
   * exists, on exactly the same terms as `models`.
   *
   * Absent over ACP, where modes arrive as `session/new` state. Claude Code
   * fills it in from a static list rather than a handshake field — the CLI
   * never sends one — which is still worth hoisting here: without it the
   * composer's mode picker only renders for a provider that has already run a
   * session, so a fresh Claude draft gets no mode control at all. */
  modes?: ModeListing
}

/** The shape of `ProviderHealth.update`, which this package's contract
 * cannot name. */
export type ProbeUpdateAdvisory = {
  state: 'unknown' | 'current' | 'behind' | 'unsupported'
  latestVersion?: string
  minimumVersion?: string
  message?: string
}

/** What a probe needs beyond a provider and a directory.
 *
 * All optional, and every one of them is about *observability* rather than the
 * probe's answer: the health monitor asks for none of them, while the desktop
 * bootstrap wants the handshake's lifecycle events stamped with the
 * pseudo-thread it is bootstrapping. Keeping them out of the required
 * arguments is what lets a fake factory in a test implement `create(providerId,
 * cwd)` and still satisfy this interface. */
export type ProbeRuntimeOptions = {
  /** Pseudo-thread the probe's lifecycle events are stamped with. Only used
   * when `onEvent` is supplied. */
  threadId?: ThreadId
  workspaceId?: string
  /** When present the probe emits the same `process_spawned` / `initialized` /
   * `authenticated` / `auth_required` events the shared per-provider process
   * used to emit on `AgentRuntime.start`. The renderer learns agent info and
   * prompt capabilities from `initialized`, so the bootstrap path supplies
   * this; repeat metadata probes stay silent to avoid event spam. */
  onEvent?: (event: BackendEvent) => void
}

export interface ProbeRuntimeFactory {
  create(providerId: ProviderId, cwd: string, options?: ProbeRuntimeOptions): ProbeRuntime
  /** Whether this provider's probes answer `archiveSession`, known without
   * building one. Absent: none do. */
  archives?(providerId: ProviderId): boolean
}
