import {
  EnvironmentClientError,
  createEnvironmentStore,
  type EnvironmentClient,
  type EnvironmentCommands,
} from '@openmanager/environment-client'

const reject = (command: string) => () =>
  Promise.reject<never>(EnvironmentClientError.unsupported(command))

const commands: EnvironmentCommands = {
  getEnvironment: reject('getEnvironment'),
  listWorkspaces: reject('listWorkspaces'),
  addWorkspace: reject('addWorkspace'),
  removeWorkspace: reject('removeWorkspace'),
  resolveWorkspaceIcon: reject('resolveWorkspaceIcon'),
  createSession: reject('createSession'),
  openSession: reject('openSession'),
  renameSession: reject('renameSession'),
  regenerateSessionTitle: reject('regenerateSessionTitle'),
  deleteSession: reject('deleteSession'),
  settleSession: reject('settleSession'),
  pinSession: reject('pinSession'),
  cookSession: reject('cookSession'),
  acknowledgeSession: reject('acknowledgeSession'),
  stopBackgroundTasks: reject('stopBackgroundTasks'),
  stopSubagent: reject('stopSubagent'),
  sendTurn: reject('sendTurn'),
  interruptTurn: reject('interruptTurn'),
  queueMessage: reject('queueMessage'),
  removeQueuedMessage: reject('removeQueuedMessage'),
  resumeQueue: reject('resumeQueue'),
  steerTurn: reject('steerTurn'),
  sendSteerNow: reject('sendSteerNow'),
  respondToInteraction: reject('respondToInteraction'),
  getProviderCatalog: reject('getProviderCatalog'),
  probeProvider: reject('probeProvider'),
  refreshProviderLimits: reject('refreshProviderLimits'),
  getProviderAuth: reject('getProviderAuth'),
  startProviderSignIn: reject('startProviderSignIn'),
  submitProviderSignInCode: reject('submitProviderSignInCode'),
  cancelProviderSignIn: reject('cancelProviderSignIn'),
  signOutProvider: reject('signOutProvider'),
  setComposerPreference: reject('setComposerPreference'),
  setSessionModel: reject('setSessionModel'),
  setSessionMode: reject('setSessionMode'),
  setSessionConfigOption: reject('setSessionConfigOption'),
  browseFolders: reject('browseFolders'),
  cloneRepository: reject('cloneRepository'),
  createProjectFolder: reject('createProjectFolder'),
  searchMessages: reject('searchMessages'),
  getPullRequest: reject('getPullRequest'),
  listPullRequests: reject('listPullRequests'),
  viewPullRequest: reject('viewPullRequest'),
  actOnPullRequest: reject('actOnPullRequest'),
  getScratchpad: reject('getScratchpad'),
  saveScratchpad: reject('saveScratchpad'),
  setScratchpadSharing: reject('setScratchpadSharing'),
  getEnvironmentSettings: reject('getEnvironmentSettings'),
  setEnvironmentSettings: reject('setEnvironmentSettings'),
  renameEnvironment: reject('renameEnvironment'),
  listDrafts: reject('listDrafts'),
  saveDraft: reject('saveDraft'),
  deleteDraft: reject('deleteDraft'),
  listAuthorizedClients: reject('listAuthorizedClients'),
  renameAuthorizedClient: reject('renameAuthorizedClient'),
  revokeAuthorizedClient: reject('revokeAuthorizedClient'),
  revokeOtherAuthorizedClients: reject('revokeOtherAuthorizedClients'),
  rotateOwnerCredential: reject('rotateOwnerCredential'),
  createPairingLink: reject('createPairingLink'),
  listPairingLinks: reject('listPairingLinks'),
  revokePairingLink: reject('revokePairingLink'),
  redeemPairingLink: reject('redeemPairingLink'),
}

/**
 * The client the shell holds while no environment is ready: empty state,
 * no capabilities, every command rejected. It keeps the application
 * providers mounted across connect and disconnect, so route content (a
 * half-typed settings form, scroll position) survives the transition instead
 * of remounting under a different provider tree.
 */
export function createOfflineEnvironmentClient(): EnvironmentClient {
  const store = createEnvironmentStore()
  const noop = () => undefined
  return {
    commands,
    getState: store.getState,
    subscribe: store.subscribe,
    supports: () => false,
    setActiveSession: noop,
    setActiveThread: noop,
    connect: noop,
    disconnect: noop,
    dispose: noop,
  }
}
