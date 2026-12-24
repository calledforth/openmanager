import {
  ClientResponseSchemas,
  ComposerResponseSchemas,
  DraftResponseSchemas,
  EnvironmentNameResponseSchemas,
  FilesystemResponseSchemas,
  PairingResponseSchemas,
  SearchResponseSchemas,
  STEER_SEND_NOW_CAPABILITY,
  SteerResponseSchemas,
  PullRequestResponseSchemas,
  ScratchpadResponseSchemas,
  ProofResponseSchemas,
  NewProjectResponseSchemas,
  ProviderAuthResponseSchemas,
  ProviderLimitsRefreshResponseSchema,
  ProviderProbeResponseSchema,
  SessionSchema,
  UPLOAD_TICKET_CAPABILITY,
  UploadResponseSchemas,
} from '@openmanager/protocol'
import { z } from 'zod'
import type { EnvironmentCommandName } from './types'

/**
 * Command name on the wire for each client command. Names the protocol has
 * not defined yet are provisional; an environment that does not advertise them
 * in its handshake capabilities rejects with `capability_missing` before any
 * bytes are sent. Server-side work is tracked in CAL-58 (session rename/delete).
 */
export const WIRE_COMMANDS = {
  getEnvironment: 'environment.get',
  listWorkspaces: 'workspace.list',
  addWorkspace: 'workspace.add',
  cloneRepository: 'workspace.clone',
  createProjectFolder: 'workspace.create',
  removeWorkspace: 'workspace.remove',
  resolveWorkspaceIcon: 'workspace.icon',
  createSession: 'session.create',
  openSession: 'session.open',
  renameSession: 'session.rename',
  deleteSession: 'session.delete',
  regenerateSessionTitle: 'session.title.regenerate',
  settleSession: 'session.settle',
  pinSession: 'session.pin',
  cookSession: 'session.cook',
  acknowledgeSession: 'session.acknowledge',
  stopBackgroundTasks: 'session.background.stop',
  stopSubagent: 'subagent.stop',
  sendTurn: 'turn.send',
  interruptTurn: 'turn.interrupt',
  queueMessage: 'queue.add',
  removeQueuedMessage: 'queue.remove',
  resumeQueue: 'queue.resume',
  steerTurn: 'turn.steer',
  sendSteerNow: STEER_SEND_NOW_CAPABILITY,
  respondToInteraction: 'interaction.respond',
  getProviderCatalog: 'provider.catalog.get',
  probeProvider: 'provider.probe',
  refreshProviderLimits: 'provider.limits.refresh',
  getProviderAuth: 'provider.auth.get',
  startProviderSignIn: 'provider.auth.start',
  submitProviderSignInCode: 'provider.auth.submit',
  cancelProviderSignIn: 'provider.auth.cancel',
  signOutProvider: 'provider.auth.sign_out',
  setComposerPreference: 'composer.preferences.set',
  setSessionModel: 'composer.model.set',
  setSessionMode: 'composer.mode.set',
  setSessionConfigOption: 'composer.config_option.set',
  browseFolders: 'filesystem.browse',
  searchMessages: 'search.messages',
  getPullRequest: 'pull_request.get',
  listPullRequests: 'pull_request.list',
  viewPullRequest: 'pull_request.view',
  actOnPullRequest: 'pull_request.act',
  getScratchpad: 'scratchpad.get',
  saveScratchpad: 'scratchpad.save',
  setScratchpadSharing: 'scratchpad.sharing.set',
  getEnvironmentSettings: 'environment.settings.get',
  setEnvironmentSettings: 'environment.settings.set',
  renameEnvironment: 'environment.rename',
  listDrafts: 'draft.list',
  saveDraft: 'draft.save',
  deleteDraft: 'draft.delete',
  listAuthorizedClients: 'client.list',
  renameAuthorizedClient: 'client.rename',
  revokeAuthorizedClient: 'client.revoke',
  revokeOtherAuthorizedClients: 'client.revoke_others',
  rotateOwnerCredential: 'client.owner.rotate',
  createPairingLink: 'pairing.create',
  listPairingLinks: 'pairing.list',
  revokePairingLink: 'pairing.revoke',
  redeemPairingLink: 'pairing.redeem',
} as const satisfies Record<EnvironmentCommandName, string>

/**
 * Sent by `uploadArtifact`, not a `commands` member: the ticket is one half of
 * a transfer whose other half is an HTTP `PUT`, and views never see it.
 */
export const UPLOAD_TICKET_COMMAND = UPLOAD_TICKET_CAPABILITY

export type WireCommandName =
  (typeof WIRE_COMMANDS)[EnvironmentCommandName] | typeof UPLOAD_TICKET_COMMAND

const payload = <P extends z.ZodType>(schema: P) => z.object({ payload: schema })

/** Response payload schemas, including provisional ones the protocol will absorb. */
export const WIRE_RESPONSES = {
  'environment.get': payload(ProofResponseSchemas['environment.get'].shape.payload),
  'workspace.list': payload(ProofResponseSchemas['workspace.list'].shape.payload),
  'workspace.add': payload(ProofResponseSchemas['workspace.add'].shape.payload),
  'workspace.clone': payload(NewProjectResponseSchemas['workspace.clone'].shape.payload),
  'workspace.create': payload(NewProjectResponseSchemas['workspace.create'].shape.payload),
  'workspace.remove': payload(ProofResponseSchemas['workspace.remove'].shape.payload),
  'workspace.icon': payload(ProofResponseSchemas['workspace.icon'].shape.payload),
  'session.create': payload(ProofResponseSchemas['session.create'].shape.payload),
  'session.open': payload(ProofResponseSchemas['session.open'].shape.payload),
  'session.rename': payload(z.object({ session: SessionSchema })),
  'session.delete': payload(z.null()),
  'session.title.regenerate': payload(z.object({ session: SessionSchema })),
  'session.settle': payload(ProofResponseSchemas['session.settle'].shape.payload),
  'session.pin': payload(ProofResponseSchemas['session.pin'].shape.payload),
  'session.cook': payload(ProofResponseSchemas['session.cook'].shape.payload),
  'session.acknowledge': payload(z.null()),
  'session.background.stop': payload(z.null()),
  'subagent.stop': payload(ProofResponseSchemas['subagent.stop'].shape.payload),
  'turn.send': payload(ProofResponseSchemas['turn.send'].shape.payload),
  'turn.interrupt': payload(ProofResponseSchemas['turn.interrupt'].shape.payload),
  'queue.add': payload(ProofResponseSchemas['queue.add'].shape.payload),
  'queue.remove': payload(ProofResponseSchemas['queue.remove'].shape.payload),
  'queue.resume': payload(ProofResponseSchemas['queue.resume'].shape.payload),
  'turn.steer': payload(ProofResponseSchemas['turn.steer'].shape.payload),
  [STEER_SEND_NOW_CAPABILITY]: payload(
    SteerResponseSchemas[STEER_SEND_NOW_CAPABILITY].shape.payload,
  ),
  'interaction.respond': payload(ProofResponseSchemas['interaction.respond'].shape.payload),
  'provider.catalog.get': payload(ComposerResponseSchemas['provider.catalog.get'].shape.payload),
  'provider.probe': payload(ProviderProbeResponseSchema.shape.payload),
  'provider.limits.refresh': payload(ProviderLimitsRefreshResponseSchema.shape.payload),
  'provider.auth.get': payload(ProviderAuthResponseSchemas['provider.auth.get'].shape.payload),
  'provider.auth.start': payload(ProviderAuthResponseSchemas['provider.auth.start'].shape.payload),
  'provider.auth.submit': payload(
    ProviderAuthResponseSchemas['provider.auth.submit'].shape.payload,
  ),
  'provider.auth.cancel': payload(
    ProviderAuthResponseSchemas['provider.auth.cancel'].shape.payload,
  ),
  'provider.auth.sign_out': payload(
    ProviderAuthResponseSchemas['provider.auth.sign_out'].shape.payload,
  ),
  'composer.preferences.set': payload(
    ComposerResponseSchemas['composer.preferences.set'].shape.payload,
  ),
  'composer.model.set': payload(ComposerResponseSchemas['composer.model.set'].shape.payload),
  'composer.mode.set': payload(ComposerResponseSchemas['composer.mode.set'].shape.payload),
  'composer.config_option.set': payload(
    ComposerResponseSchemas['composer.config_option.set'].shape.payload,
  ),
  'filesystem.browse': payload(FilesystemResponseSchemas['filesystem.browse'].shape.payload),
  'search.messages': payload(SearchResponseSchemas['search.messages'].shape.payload),
  'pull_request.get': payload(PullRequestResponseSchemas['pull_request.get'].shape.payload),
  'pull_request.list': payload(PullRequestResponseSchemas['pull_request.list'].shape.payload),
  'pull_request.view': payload(PullRequestResponseSchemas['pull_request.view'].shape.payload),
  'pull_request.act': payload(PullRequestResponseSchemas['pull_request.act'].shape.payload),
  'scratchpad.get': payload(ScratchpadResponseSchemas['scratchpad.get'].shape.payload),
  'scratchpad.save': payload(ScratchpadResponseSchemas['scratchpad.save'].shape.payload),
  'scratchpad.sharing.set': payload(
    ScratchpadResponseSchemas['scratchpad.sharing.set'].shape.payload,
  ),
  'environment.settings.get': payload(
    FilesystemResponseSchemas['environment.settings.get'].shape.payload,
  ),
  'environment.settings.set': payload(
    FilesystemResponseSchemas['environment.settings.set'].shape.payload,
  ),
  'environment.rename': payload(EnvironmentNameResponseSchemas['environment.rename'].shape.payload),
  'draft.list': payload(DraftResponseSchemas['draft.list'].shape.payload),
  'draft.save': payload(DraftResponseSchemas['draft.save'].shape.payload),
  'draft.delete': payload(DraftResponseSchemas['draft.delete'].shape.payload),
  'client.list': payload(ClientResponseSchemas['client.list'].shape.payload),
  'client.rename': payload(ClientResponseSchemas['client.rename'].shape.payload),
  'client.revoke': payload(ClientResponseSchemas['client.revoke'].shape.payload),
  'client.revoke_others': payload(ClientResponseSchemas['client.revoke_others'].shape.payload),
  'client.owner.rotate': payload(ClientResponseSchemas['client.owner.rotate'].shape.payload),
  'pairing.create': payload(PairingResponseSchemas['pairing.create'].shape.payload),
  'pairing.list': payload(PairingResponseSchemas['pairing.list'].shape.payload),
  'pairing.revoke': payload(PairingResponseSchemas['pairing.revoke'].shape.payload),
  'pairing.redeem': payload(PairingResponseSchemas['pairing.redeem'].shape.payload),
  [UPLOAD_TICKET_COMMAND]: payload(UploadResponseSchemas[UPLOAD_TICKET_COMMAND].shape.payload),
} as const satisfies Record<WireCommandName, z.ZodType>

export type WireResponsePayload<N extends WireCommandName> = z.infer<
  (typeof WIRE_RESPONSES)[N]
>['payload']
