import { resolveStateDir } from '../acp-launch.js'
import type { AcpProviderConfig, AcpSessionAdapter } from '../index.js'
import { createAntigravityChildWatch, type AntigravityChildWatchOptions } from './children.js'
import { createClientReadRepair, readClientTextFile } from './files.js'
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  antigravityUnlistedModel,
  checkAntigravityVersion,
  listAntigravityModels,
  rememberAntigravityCatalog,
} from './models.js'
import {
  ANTIGRAVITY_SIGN_IN_HINT,
  antigravityAcpArgs,
  antigravityEnvironment,
  antigravityLoginInstruction,
  antigravityProfilePaths,
  prepareAntigravityProfile,
} from './profile.js'
import {
  antigravityElicitation,
  antigravityPermissionOptions,
  antigravityPermissionQuestion,
  antigravityPermissionTitle,
  type AntigravityHost,
  antigravityUsage,
  createUpdateStepsPlans,
  isAntigravityHostToolRequest,
  isAntigravityQuestionRequest,
  normalizeAntigravityToolUpdate,
} from './protocol.js'
import { antigravitySubtaskFromTool } from './subagents.js'
import {
  antigravityHandshake,
  createAntigravityTurnTracker,
  readAntigravityUsage,
} from './usage.js'

export { ANTIGRAVITY_DEFAULT_MODEL } from './models.js'
export { sameToolText } from './protocol.js'
export { ANTIGRAVITY_USAGE_READ_ENV } from './usage.js'
export {
  ANTIGRAVITY_APP_DATA_DIR,
  ANTIGRAVITY_SIGN_IN_HINT,
  antigravityAcpArgs,
  antigravityEnvironment,
  antigravityIsolationVars,
  antigravityLoginCommand,
  antigravityLoginInstruction,
  antigravityProfilePaths,
  antigravityTokenPath,
  prepareAntigravityProfile,
  type AntigravityProfilePaths,
} from './profile.js'
export {
  AntigravityAuthController,
  AntigravityAuthError,
  readAntigravitySignInStatus,
  type AntigravityAuthErrorCode,
  type AntigravityLogin,
  type AntigravityLoginPhase,
  type AntigravityLoginResult,
  type AntigravityLoginSnapshot,
  type AntigravitySignInStatus,
  type AntigravitySignOutResult,
} from './login.js'

/** The client this host introduces itself as to the CLI. */
const CLIENT_INFO = { name: 'openmanager', title: 'OpenManager', version: '0.1.0' }

/** The CLI's own words for "not signed in": -32000 "Authentication
 * required" from a session method, and, while the session opens,
 * `authenticate` with no sign-in and no browser it may open: -32603 "No
 * browser is available here (...)". Code and words both: -32000 is also
 * JSON-RPC's generic server error, which is no reason to ask for a sign-in. */
export function isAntigravitySignInRequired(
  error: { code?: number; message: string },
  phase: 'open' | 'turn' = 'open',
): boolean {
  // "Proxy Authentication Required" and "Network Authentication Required"
  // (HTTP 407 and 511, both in the CLI) are a network's sign-in, not Google's.
  if (error.code === -32000)
    return (
      /\bauthentication required\b/i.test(error.message) &&
      !/\b(proxy|network)\s+authentication required\b/i.test(error.message)
    )
  return (
    phase === 'open' &&
    error.code === -32603 &&
    error.message.startsWith('No browser is available here')
  )
}

/** The name the app knows the host's MCP server by. */
const HOST_DISPLAY_NAME = 'openmanager'

/** Per-process quirks: tool payloads bounded and lifted into OpenManager's
 * fields, the checklist as a plan, served reads reported complete, questions
 * asked through the permission method put as questions, and agy's own
 * subagents followed through its records in the profile (`children.ts`). */
export function antigravitySessionAdapter(
  context: { cwd: string; hostServerName?: string; hostDisplayName?: string; stateDir?: string },
  options: { childWatch?: Omit<AntigravityChildWatchOptions, 'geminiDir'> } = {},
): AcpSessionAdapter {
  const steps = createUpdateStepsPlans()
  const reads = createClientReadRepair()
  const turns = createAntigravityTurnTracker()
  // The stable name is reserved even when this process serves no host tools:
  // no other server shows as `openmanager`.
  const host: AntigravityHost =
    context.hostServerName !== undefined
      ? {
          server: context.hostServerName,
          displayName: context.hostDisplayName ?? context.hostServerName,
        }
      : { displayName: context.hostDisplayName ?? HOST_DISPLAY_NAME }
  return {
    update: (update) => {
      const kind = update.sessionUpdate
      if (kind !== 'tool_call' && kind !== 'tool_call_update') return update
      const plan = steps(update)
      if (plan !== null) return plan
      return normalizeAntigravityToolUpdate(reads.repair(update), host)
    },
    usage: antigravityUsage,
    permissionQuestion: antigravityPermissionQuestion,
    isQuestionRequest: isAntigravityQuestionRequest,
    permissionOptions: antigravityPermissionOptions,
    // The host's server shows by its stable name, never the random one, and
    // a server that only claims that name is marked as not the host's.
    permissionTitle: (title, request) => antigravityPermissionTitle(title, request, host),
    isHostToolRequest: isAntigravityHostToolRequest,
    elicitation: antigravityElicitation,
    readTextFile: async (params, { cwd }) => {
      try {
        const response = await readClientTextFile(params, { cwd })
        reads.attempted(params.path, true)
        return response
      } catch (error) {
        reads.attempted(params.path, false)
        throw error
      }
    },
    turnEnded: () => {
      reads.reset()
      turns.turnEnded()
    },
    handshake: antigravityHandshake,
    turnStarting: turns.turnStarting,
    turnOutcome: turns.turnOutcome,
    subtaskWatch: createAntigravityChildWatch({
      geminiDir: antigravityProfilePaths(resolveStateDir(context.stateDir)).geminiDir,
      ...options.childWatch,
    }),
  }
}

/** Whether `initialize` says the agent takes an appended system prompt
 * (`agentCapabilities._meta.antigravity.systemPrompt.append`). */
export function antigravityAppendsSystemPrompt(initialize: Record<string, unknown>): boolean {
  const capabilities = initialize.agentCapabilities as { _meta?: unknown } | undefined
  const meta = (capabilities?._meta ?? {}) as {
    antigravity?: { systemPrompt?: { append?: unknown } }
  }
  return meta.antigravity?.systemPrompt?.append === true
}

/** Google Antigravity, reached only through Google's own CLI (`agy acp`)
 * against a profile OpenManager keeps for it. See
 * docs/decisions/antigravity.md. */
export const antigravity: AcpProviderConfig = {
  kind: 'acp',
  id: 'antigravity',
  displayName: 'Antigravity',
  command: {
    bin: 'agy',
    fallbackBins: ['antigravity'],
    args: ['acp'],
    envOverride: 'ACP_ANTIGRAVITY_BIN',
    launch: async ({ env, command, stateDir, platform, log }) => {
      const paths = antigravityProfilePaths(stateDir)
      await prepareAntigravityProfile({ paths, platform, log })
      return {
        args: antigravityAcpArgs(paths.geminiDir),
        env: antigravityEnvironment(env, { geminiDir: paths.geminiDir }),
        loginInstruction: antigravityLoginInstruction({
          command,
          geminiDir: paths.geminiDir,
          platform,
        }),
      }
    },
  },
  auth: {
    // Google sign-in, the only method this profile is set up for. Asked
    // eagerly: a profile with no sign-in answers at once, before a session.
    methodHints: ['oauth-personal'],
    tolerateAuthenticateFailure: false,
    loginInstruction: `Antigravity is not signed in. ${ANTIGRAVITY_SIGN_IN_HINT}`,
    isAuthRequired: isAntigravitySignInRequired,
  },
  // agy keeps running a command past its turn and may ask about it then.
  quirks: { cancelPermissionsOutsideTurn: true },
  // The CLI is a large bundle; a cold first start (unpacking it) can take a
  // minute before `initialize` answers.
  timeouts: { spawnMs: 120_000, initializeMs: 120_000, newSessionMs: 60_000 },
  client: { info: CLIENT_INFO, readTextFile: true },
  reopen: 'resume',
  instructionsMeta: (initialize, instructions) =>
    antigravityAppendsSystemPrompt(initialize)
      ? { antigravity: { systemPrompt: { append: instructions } } }
      : undefined,
  // agy's own modes over ACP are default (asks), accept-edits (edits inside
  // the workspace without asking) and plan, plus auto where its CLI offers
  // Auto. It has no "allow everything": Full access runs as default, and the
  // runtime allows what agy asks (never a question it puts to the user).
  access: {
    'full-access': { agentMode: 'default', approve: 'all' },
    auto: { agentMode: 'auto', approve: 'none' },
    'accept-edits': { agentMode: 'accept-edits', approve: 'none' },
    supervised: { agentMode: 'default', approve: 'none' },
  },
  cancel: { awaitPromptMs: 10_000 },
  health: { via: 'cli', check: checkAntigravityVersion },
  // The plan and any used-up quota, as sessions found them; never a
  // process of its own unless the CLI's `/usage` can be trusted to read the
  // same sign-in (./usage.ts).
  usageLimits: { read: (deps) => readAntigravityUsage(deps) },
  session: (context) => antigravitySessionAdapter(context),
  // agy tells MCP servers apart by name only, and reads servers from many
  // places a project or plugin can add one to; a name drawn per process is
  // one none of them can take or imitate.
  hostToolServerName: 'random',
  // agy's own subagents (`invoke_subagent`, `swarm` workers): one record per
  // launching call; their work is read from agy's records by the session's
  // `subtaskWatch`. See docs/decisions/antigravity.md, Subagents.
  subtasks: { fromToolCall: antigravitySubtaskFromTool, detached: true },
  capabilities: {
    canSetModel: true,
    canSetMode: true,
    canSetConfigOption: true,
    canDeleteSession: false,
    canLoadSession: true,
    // The CLI can list sessions, but every one it lists is already a thread
    // here: nothing to import, and the probe it would cost is not cheap.
    canListSessions: false,
    canCancelPrompt: true,
    // agy 1.5 does steer a running turn with a second prompt, but ACP gives
    // no way to tell which reply belongs to which; a message sent mid-turn
    // queues until the turn ends.
    canSteer: false,
    supportsPlans: true,
    supportsAvailableCommands: true,
    supportsUsage: true,
    supportsPermissionRequests: true,
    supportsAuthentication: true,
    supportsThoughtStreaming: true,
    supportsSubtasks: true,
    supportsExtensions: false,
    supportsQuestions: true,
    // A command agy keeps running past a turn, and its own reply when it
    // ends, are not yet carried as background work.
    supportsBackgroundTasks: false,
  },
  extensions: {},
  models: {
    // Never `session/new` outside a session: the CLI keeps every session it
    // opens, prompted or not. What the last session listed, kept in the
    // profile, answers instead; a placeholder until there is one.
    catalog: { via: 'cli', list: listAntigravityModels },
    remember: rememberAntigravityCatalog,
    unlisted: antigravityUnlistedModel,
    placeholderId: ANTIGRAVITY_DEFAULT_MODEL,
  },
}
