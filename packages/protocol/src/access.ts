import { z } from 'zod'
import { AccessCapabilitySchema, type AccessCapability } from './access-grant.js'
import {
  CLIENT_LIST_CAPABILITY,
  CLIENT_OWNER_ROTATE_CAPABILITY,
  CLIENT_RENAME_CAPABILITY,
  CLIENT_REVOKE_CAPABILITY,
  CLIENT_REVOKE_OTHERS_CAPABILITY,
  ClientCommandSchemas,
} from './clients.js'
import { ProofCommandSchemas } from './commands.js'
import { ComposerCommandSchemas } from './composer.js'
import { ErrorEnvelopeSchema } from './envelopes.js'
import { ENVIRONMENT_RENAME_CAPABILITY, EnvironmentNameCommandSchemas } from './environment-name.js'
import { ProtocolErrorSchema } from './errors.js'
import { HEARTBEAT_CAPABILITY } from './heartbeat.js'
import { PROVIDER_LIMITS_REFRESH_CAPABILITY, PROVIDER_PROBE_CAPABILITY } from './providers.js'
import {
  PROVIDER_AUTH_CANCEL_CAPABILITY,
  PROVIDER_AUTH_GET_CAPABILITY,
  PROVIDER_AUTH_SIGN_OUT_CAPABILITY,
  PROVIDER_AUTH_START_CAPABILITY,
  PROVIDER_AUTH_SUBMIT_CAPABILITY,
  ProviderAuthCommandSchemas,
} from './provider-auth.js'
import type { ReplayCommand } from './replay.js'
import { UPLOAD_TICKET_CAPABILITY, UploadCommandSchemas } from './uploads.js'
import {
  ENVIRONMENT_SETTINGS_GET_CAPABILITY,
  ENVIRONMENT_SETTINGS_SET_CAPABILITY,
  FILESYSTEM_BROWSE_CAPABILITY,
  FilesystemCommandSchemas,
} from './filesystem.js'
import {
  NewProjectCommandSchemas,
  WORKSPACE_CLONE_CAPABILITY,
  WORKSPACE_CREATE_CAPABILITY,
} from './new-project.js'
import {
  DRAFT_DELETE_CAPABILITY,
  DRAFT_LIST_CAPABILITY,
  DRAFT_SAVE_CAPABILITY,
  DraftCommandSchemas,
} from './drafts.js'
import { SEARCH_MESSAGES_CAPABILITY, SearchCommandSchemas } from './search.js'
import { STEER_SEND_NOW_CAPABILITY, SteerCommandSchemas } from './steer.js'
import {
  PULL_REQUEST_ACT_CAPABILITY,
  PULL_REQUEST_GET_CAPABILITY,
  PULL_REQUEST_LIST_CAPABILITY,
  PULL_REQUEST_VIEW_CAPABILITY,
  PullRequestCommandSchemas,
} from './pull-requests.js'
import {
  SCRATCHPAD_GET_CAPABILITY,
  SCRATCHPAD_SAVE_CAPABILITY,
  SCRATCHPAD_SHARING_SET_CAPABILITY,
  ScratchpadCommandSchemas,
} from './scratchpad.js'
// Type-only: pairing.ts imports AccessGrantSchema from here.
import type { PairingCommandSchemas } from './pairing.js'

export {
  ACCESS_CAPABILITIES,
  AccessCapabilitySchema,
  AccessGrantSchema,
  type AccessCapability,
  type AccessGrant,
} from './access-grant.js'

export const ACCESS_PRESETS = Object.freeze({
  read_only: ['read'],
  standard: ['read', 'operate'],
} as const satisfies Record<string, readonly AccessCapability[]>)

/** Every command name the protocol package knows about. */
export type CommandName =
  | 'protocol.handshake'
  | typeof HEARTBEAT_CAPABILITY
  | typeof PROVIDER_PROBE_CAPABILITY
  | typeof PROVIDER_LIMITS_REFRESH_CAPABILITY
  | keyof typeof ProofCommandSchemas
  | keyof typeof ComposerCommandSchemas
  | keyof typeof UploadCommandSchemas
  | keyof typeof FilesystemCommandSchemas
  | keyof typeof NewProjectCommandSchemas
  | keyof typeof DraftCommandSchemas
  | keyof typeof SearchCommandSchemas
  | keyof typeof SteerCommandSchemas
  | keyof typeof PullRequestCommandSchemas
  | keyof typeof ScratchpadCommandSchemas
  | keyof typeof PairingCommandSchemas
  | keyof typeof ClientCommandSchemas
  | keyof typeof EnvironmentNameCommandSchemas
  | keyof typeof ProviderAuthCommandSchemas
  | ReplayCommand['name']

/**
 * The capability each command requires, or `null` for connection plumbing
 * that runs after the socket is authenticated but is not a grant check.
 *
 * The mapping is total: `satisfies` fails to compile when a command is added
 * without a row, and `tests/access.test.ts` checks the key set against the
 * schemas at runtime.
 */
export const COMMAND_ACCESS = Object.freeze({
  'protocol.handshake': null,
  [HEARTBEAT_CAPABILITY]: null,
  'environment.get': 'read',
  'workspace.list': 'read',
  'workspace.icon': 'read',
  'session.open': 'read',
  'subscription.subscribe': 'read',
  'subscription.unsubscribe': 'read',
  'subscription.replay': 'read',
  'provider.catalog.get': 'read',
  [PROVIDER_PROBE_CAPABILITY]: 'read',
  // Spawns a throwaway CLI like a probe; the server throttles it.
  [PROVIDER_LIMITS_REFRESH_CAPABILITY]: 'read',
  [ENVIRONMENT_SETTINGS_GET_CAPABILITY]: 'read',
  [DRAFT_LIST_CAPABILITY]: 'read',
  // Reads what any client with `read` can already open, chat by chat.
  [SEARCH_MESSAGES_CAPABILITY]: 'read',
  // Reads what the session summary already lists, in full.
  [PULL_REQUEST_GET_CAPABILITY]: 'read',
  // The pull requests of the environment's own projects, and only theirs.
  [PULL_REQUEST_LIST_CAPABILITY]: 'read',
  [PULL_REQUEST_VIEW_CAPABILITY]: 'read',
  // A project's notes, which its agents can already read in the project.
  [SCRATCHPAD_GET_CAPABILITY]: 'read',
  'session.create': 'operate',
  'session.rename': 'operate',
  'session.delete': 'operate',
  // Runs the title model, which costs the environment's owner a model call.
  'session.title.regenerate': 'operate',
  'session.settle': 'operate',
  'session.pin': 'operate',
  'session.cook': 'operate',
  'session.acknowledge': 'operate',
  'workspace.add': 'operate',
  'workspace.remove': 'operate',
  // An empty folder, registered as Add project registers one that exists.
  [WORKSPACE_CREATE_CAPABILITY]: 'operate',
  'composer.preferences.set': 'operate',
  [UPLOAD_TICKET_CAPABILITY]: 'operate',
  // Lists any folder the environment can read, so it needs the grant that
  // registers one; `read` alone must not reveal the machine's directory tree.
  [FILESYSTEM_BROWSE_CAPABILITY]: 'operate',
  [ENVIRONMENT_SETTINGS_SET_CAPABILITY]: 'operate',
  // Typing is not running the agent: a draft only reaches it when it is sent,
  // and sending needs `agent` on its own.
  [DRAFT_SAVE_CAPABILITY]: 'operate',
  [DRAFT_DELETE_CAPABILITY]: 'operate',
  // Writing the notes is not running the agent: an agent only reads them in
  // a turn, and starting one needs `agent` on its own. Whether agents are
  // told the notes exist is the same kind of choice.
  [SCRATCHPAD_SAVE_CAPABILITY]: 'operate',
  [SCRATCHPAD_SHARING_SET_CAPABILITY]: 'operate',
  'turn.send': 'agent',
  'turn.interrupt': 'agent',
  // A queued or steered message reaches the agent, as a send does.
  'queue.add': 'agent',
  'queue.remove': 'agent',
  'queue.resume': 'agent',
  'turn.steer': 'agent',
  // Stops the agent's step for a message, as an interrupt does.
  [STEER_SEND_NOW_CAPABILITY]: 'agent',
  // Ends work the agent is doing, exactly as an interrupt does.
  'session.background.stop': 'agent',
  'subagent.stop': 'agent',
  'interaction.respond': 'agent',
  // Merges and approves as the owner's GitHub account, which only running
  // the agent could do before.
  [PULL_REQUEST_ACT_CAPABILITY]: 'agent',
  // Writes files someone else chose into any folder the environment can
  // write to (a dotfile folder, a folder on PATH), which is as good as
  // running code there; so it needs the grant that runs the agent.
  [WORKSPACE_CLONE_CAPABILITY]: 'agent',
  'composer.model.set': 'agent',
  'composer.mode.set': 'agent',
  'composer.config_option.set': 'agent',
  // Handing out access is access management: a link can carry any capability
  // its creator holds, so creating, listing and withdrawing links need admin.
  'pairing.create': 'admin',
  'pairing.list': 'admin',
  'pairing.revoke': 'admin',
  // A device redeems a link for itself. The token is the authority, exactly
  // as at `POST /pair`, so any authenticated client may present one.
  'pairing.redeem': 'read',
  // The device list names the owner's devices and when they were last used,
  // so reading it is administrative too, not only changing it.
  [CLIENT_LIST_CAPABILITY]: 'admin',
  [CLIENT_RENAME_CAPABILITY]: 'admin',
  [CLIENT_REVOKE_CAPABILITY]: 'admin',
  [CLIENT_REVOKE_OTHERS_CAPABILITY]: 'admin',
  // The service also requires the caller to be the owner itself.
  [CLIENT_OWNER_ROTATE_CAPABILITY]: 'admin',
  // The machine's name is what every paired device reads it by, so naming it
  // is the owner's kind of change, as naming a device is.
  [ENVIRONMENT_RENAME_CAPABILITY]: 'admin',
  // Signing a provider in or out binds the environment to an account whose
  // usage the owner pays for, as linking the environment's own account does.
  // Reading the state is not: the link only ever goes to the admin client
  // that started the sign-in.
  [PROVIDER_AUTH_START_CAPABILITY]: 'admin',
  [PROVIDER_AUTH_SUBMIT_CAPABILITY]: 'admin',
  [PROVIDER_AUTH_CANCEL_CAPABILITY]: 'admin',
  [PROVIDER_AUTH_SIGN_OUT_CAPABILITY]: 'admin',
  [PROVIDER_AUTH_GET_CAPABILITY]: 'read',
} as const satisfies Record<CommandName, AccessCapability | null>)

/**
 * The capability a command name requires. `null` means the command is
 * connection plumbing; `undefined` means the name is not a protocol command.
 */
export function requiredAccess(name: string): AccessCapability | null | undefined {
  return Object.hasOwn(COMMAND_ACCESS, name) ? COMMAND_ACCESS[name as CommandName] : undefined
}

export function hasAccess(
  grant: readonly AccessCapability[],
  capability: AccessCapability | null,
): boolean {
  return capability === null || grant.includes(capability)
}

/** The error a command receives when the caller's grant lacks its capability. */
export const AccessDeniedErrorSchema = ErrorEnvelopeSchema.extend({
  error: ProtocolErrorSchema.extend({
    code: z.literal('capability_missing'),
    details: z.object({ requiredCapability: AccessCapabilitySchema }),
  }),
})
export type AccessDeniedError = z.infer<typeof AccessDeniedErrorSchema>

export function accessDenied(requestId: string, capability: AccessCapability): AccessDeniedError {
  return {
    type: 'error',
    requestId,
    error: {
      code: 'capability_missing',
      message: `This command requires the ${capability} capability.`,
      details: { requiredCapability: capability },
    },
  }
}
