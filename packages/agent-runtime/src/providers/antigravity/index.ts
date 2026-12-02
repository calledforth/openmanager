import type { AcpProviderConfig } from '../index.js'

/** Google Antigravity, reached by spawning Google's own CLI in ACP mode. See
 * docs/decisions/antigravity.md. */
export const antigravity: AcpProviderConfig = {
  kind: 'acp',
  id: 'antigravity',
  displayName: 'Antigravity',
  command: {
    bin: 'agy',
    args: ['acp'],
    envOverride: 'ACP_ANTIGRAVITY_BIN',
  },
  auth: {
    methodHints: ['oauth-personal'],
    tolerateAuthenticateFailure: false,
    loginInstruction: 'Sign in to Antigravity and retry.',
  },
  quirks: {},
  capabilities: {
    canSetModel: true,
    canSetMode: true,
    canSetConfigOption: true,
    canDeleteSession: false,
    canLoadSession: true,
    canListSessions: false,
    canCancelPrompt: true,
    canSteer: false,
    supportsPlans: true,
    supportsAvailableCommands: true,
    supportsUsage: true,
    supportsPermissionRequests: true,
    supportsAuthentication: true,
    supportsThoughtStreaming: true,
    supportsSubtasks: false,
    supportsExtensions: false,
    supportsQuestions: true,
    supportsBackgroundTasks: false,
  },
  extensions: {},
}
