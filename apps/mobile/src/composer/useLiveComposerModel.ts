import { useCallback, useContext, useMemo, useRef, useState } from 'react'
import {
  composerImageSupportMessage,
  DRAFT_SYNC_EXPLANATION,
  SidebarDataContext,
  configurableSessionOptions,
  readFavoriteModels,
  toggleFavoriteModel,
  useComposerDraftStore,
  useDeviceStorage,
  useDraftSyncStatus,
  useEnterWhileRunning,
  useEnvironmentClient,
  useEnvironmentState,
  usePlanStateOptional,
  useSessionState,
  useViewActions,
  writeFavoriteModels,
  type DraftImageAttachment,
  type FavoriteModelKey,
  type FollowUpAction,
  type SessionStateValue,
  type UploadedImageAttachment,
  type WorkspaceEntry,
} from '@openmanager/app-core/logic'
import { selectActiveTurn, type EnvironmentState } from '@openmanager/environment-client'

import { usePageConnectionStatus } from '../environment/PhoneEnvironmentProvider'
import { keepSentImage } from '../lib/image-cache'
import { choiceLabel, primaryAction, stopAction, whileBusyOf, type ComposerModel } from './model'
import { effortChoicesOf, modeChoicesOf, picksOf } from './controls-view'
import { useThreadPort, type ThreadPort } from './thread-port'
import { useComposerControls } from './useComposerControls'
import { useComposerDraft } from './useComposerDraft'
import { useComposerPrompt } from './useComposerPrompt'

const selectActiveTurnId = (state: EnvironmentState) => selectActiveTurn(state)?.turnId ?? null

const reasonOf = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback

const NO_WORKSPACES: WorkspaceEntry[] = []

/**
 * Why a new session's draft cannot be written in at all right now: it is
 * still being found, or its session has just been created. Null when it can.
 */
export function draftUnavailable(
  session: Pick<SessionStateValue, 'activeSessionId' | 'isSessionDraftOpen' | 'isDraftLoading'>,
): string | null {
  if (session.activeSessionId !== null) return 'Opening the session…'
  if (session.isDraftLoading || !session.isSessionDraftOpen) return 'Opening the draft…'
  return null
}

/**
 * Why a new session's draft cannot be sent as it stands, though it can be
 * written and its picks changed: it has no project, or its project is gone.
 * As web's landing says it.
 */
export function draftSendBlocked(
  session: Pick<SessionStateValue, 'activeWorkspacePath' | 'isDraftProjectRemoved'>,
  workspace: WorkspaceEntry | undefined,
): string | null {
  if (session.isDraftProjectRemoved) {
    return 'This draft’s project was removed. Pick another to send it.'
  }
  if (!session.activeWorkspacePath) return 'Pick a project to start the session'
  if (workspace && (workspace.missing || (workspace.availability ?? 'available') !== 'available')) {
    return `${workspace.name} is unavailable. Pick another project to send this draft.`
  }
  return null
}

/**
 * Whether a refused send is still in the store, waiting for a catch-up. A
 * transport replaced under a held send refuses it, but leaves it for the next
 * client to send, so the refusal does not mean it stayed unsent.
 */
export function sendHandedOver(state: EnvironmentState, sessionId: string, text: string): boolean {
  const sent = text.trim()
  return (state.sessions[sessionId]?.threadIds ?? []).some((threadId) =>
    state.threads[threadId]?.outbox.some((entry) => entry.status === 'held' && entry.text === sent),
  )
}

/**
 * The live composer's model, for `LiveComposer` and the tests. `port` must be
 * kept current by a `ThreadBridge` rendered beside whatever reads this.
 *
 * `sessionId` is the page's session; null is a new session's draft, the one
 * the shared session state holds for the new-session page in front: its
 * picks are the draft's, its send creates the session (`session.create`),
 * and its project is picked from the composer.
 */
export function useLiveComposerModel(sessionId: string | null): {
  model: ComposerModel
  port: ThreadPort
} {
  const client = useEnvironmentClient()
  const connection = usePageConnectionStatus()
  const session = useSessionState()
  const { activeSessionId, activeWorkspacePath, beginDraftTurn, failTurn } = session
  const isDraft = sessionId === null
  const workspaces = useContext(SidebarDataContext)?.workspaces ?? NO_WORKSPACES
  const workspace = isDraft
    ? workspaces.find((entry) => entry.path === activeWorkspacePath)
    : undefined
  // Where the shared uploader stores, as of this render (it reads its own the
  // same way): the session, or for a draft the project it is held for.
  const owner = isDraft
    ? activeSessionId === null && activeWorkspacePath
      ? `draft:${activeWorkspacePath}`
      : null
    : activeSessionId
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const { port, status: threadStatus, busy, canSteer } = useThreadPort()
  // What a message sent while the chat is busy does on this phone (Settings).
  const [choice] = useEnterWhileRunning()
  const binding = useComposerControls(threadStatus)
  const { controls } = binding
  const { uploadAttachments } = useViewActions()
  const planState = usePlanStateOptional()
  const pendingPlan = planState?.pendingPlan ?? null
  const activeTurnId = useEnvironmentState(selectActiveTurnId)
  const storage = useDeviceStorage()
  const [favorites, setFavorites] = useState<FavoriteModelKey[]>(() =>
    readFavoriteModels(undefined, storage),
  )

  const unavailable =
    connection !== 'connected'
      ? 'Not connected to its environment'
      : isDraft
        ? draftUnavailable(session)
        : activeSessionId !== sessionId
          ? 'Opening the session…'
          : null
  const sendBlocked = isDraft
    ? (draftSendBlocked(session, workspace) ?? controls.sendBlockedReason)
    : controls.sendBlockedReason
  const modes = modeChoicesOf(controls)
  const buildModeLabel = controls.planBuildModeId
    ? choiceLabel(controls.modeOptions, controls.planBuildModeId)
    : null

  const planBuildModeId = controls.planBuildModeId
  const build = useCallback(
    (requestId: string) =>
      activeSessionId
        ? port.buildPlan(activeSessionId, requestId, planBuildModeId)
        : Promise.resolve(),
    [activeSessionId, planBuildModeId, port],
  )
  const prompt = useComposerPrompt({ build: activeSessionId ? build : null, buildModeLabel })

  // The catalog's answer, when it has one; the phone has no lookup of its own.
  const modelImageSupport = controls.catalogImageSupport ?? null
  const canUploadImages = !!uploadAttachments
  const imageSupportMessage = composerImageSupportMessage({
    canUploadImages,
    providerImageSupport: controls.providerImageSupport,
    modelImageSupport,
    currentProviderName: controls.currentProviderName,
    currentModelName:
      controls.modelOptions.find((model) => model.id === controls.currentModelId)?.name ??
      controls.currentModelId,
  })
  const imageUploadEnabled =
    canUploadImages && controls.providerImageSupport === true && modelImageSupport !== false
  // A draft's images are held for its project until the launch claims them.
  const attachBlocked = isDraft && !activeWorkspacePath ? 'Pick a project to attach images' : null

  // As web's composer: a draft's first message is on screen from the send,
  // ahead of its uploads and its session's creation (the shared launch row).
  const launching = isDraft && session.launchingMessage !== undefined

  const send = useCallback(
    async (text: string, attachments: UploadedImageAttachment[], action?: FollowUpAction) => {
      // A pending plan turns the field into a change request, as on web.
      if (pendingPlan && planState && text.trim()) {
        await planState.resolvePlan({ outcome: 'rejected', reason: text.trim() })
        return
      }
      // While the chat is busy the message waits, or joins the running turn.
      // Nothing is echoed: the queue above the dock, or the steered row in
      // the transcript, shows it once the environment has it. Refused, it
      // throws, and the draft comes back with why.
      if (action && !isDraft) {
        await port.followUp(action, text, attachments)
        return
      }
      if (!launching) {
        try {
          await port.send(text, attachments)
        } catch (error) {
          // Putting the draft back would send it twice: the next client has it.
          if (activeSessionId && sendHandedOver(client.getState(), activeSessionId, text)) return
          throw error
        }
        return
      }
      beginDraftTurn({
        text: text.trim(),
        images: attachments.map((attachment) => ({
          id: attachment.id,
          name: attachment.name,
          ...(attachment.previewUrl ? { previewUrl: attachment.previewUrl } : {}),
        })),
      })
      try {
        await port.send(text, attachments)
      } catch (error) {
        // Refused before the shared send ran (no thread state yet): the echo goes.
        failTurn()
        throw error
      }
    },
    [
      activeSessionId,
      beginDraftTurn,
      client,
      failTurn,
      isDraft,
      launching,
      pendingPlan,
      planState,
      port,
    ],
  )
  // The page's own session, whatever the client has open: text typed while
  // it opens (or after the page lets it go) stays in its draft. A new
  // session's draft is the shared one (`new:<draftId>`), synced with the
  // environment's drafts as web's is.
  const draftKey = isDraft ? controls.draftKey : `session:${sessionId}`
  // As web's "Not synced" mark: said only once an edit is at risk, never
  // while it waits out the pause in typing or is on the wire.
  const syncStatus = useDraftSyncStatus(useComposerDraftStore(), draftKey)
  const keepSent = useCallback(
    (stored: UploadedImageAttachment[]) => {
      const environmentId = client.getState().environment?.environmentId
      if (environmentId) {
        for (const image of stored) keepSentImage(environmentId, image.id, image.previewUrl)
      }
      return stored
    },
    [client],
  )
  const draft = useComposerDraft({
    draftKey,
    imageUploadEnabled,
    imageSupportMessage,
    ports: useMemo(
      () => ({
        // What the phone sends is kept on it as it is stored: the transcript
        // shows it from disk, not read back over the tunnel.
        uploadAttachments: uploadAttachments
          ? async (drafts: DraftImageAttachment[]) => keepSent(await uploadAttachments(drafts))
          : undefined,
        send,
        uploadOwner: () => ownerRef.current,
        // The environment's uploader, with the session named: the one the
        // photo was attached in, not whatever is open when it runs. A
        // draft's go through the shared uploader, held for its project.
        ...(!isDraft && uploadAttachments && client.uploadArtifact
          ? {
              // All at once, in the order attached: one at a time over the
              // tunnel costs a round trip each.
              uploadFor: async (owner: string, drafts: DraftImageAttachment[]) =>
                keepSent(
                  await Promise.all(
                    drafts.map(async (draft): Promise<UploadedImageAttachment> => {
                      const artifact = await client.uploadArtifact!({
                        sessionId: owner,
                        name: draft.file.name,
                        mimeType: draft.file.type,
                        bytes: draft.file,
                      })
                      return {
                        id: artifact.artifactId,
                        name: artifact.name,
                        mimeType: artifact.mimeType,
                        size: artifact.sizeBytes,
                        previewUrl: draft.previewUrl,
                        sessionId: owner,
                      }
                    }),
                  ),
                ),
            }
          : {}),
      }),
      [client, isDraft, keepSent, send, uploadAttachments],
    ),
  })

  const [stopError, setStopError] = useState<string | null>(null)
  const interrupt = useCallback(() => {
    if (!activeSessionId) return
    setStopError(null)
    port.abort(activeSessionId).catch((error: unknown) => {
      setStopError(reasonOf(error, 'The turn was not stopped'))
    })
  }, [activeSessionId, port])

  const toggleFavorite = useCallback(
    (key: FavoriteModelKey) => {
      setFavorites((current) => {
        const next = toggleFavoriteModel(current, key)
        writeFavoriteModels(next, undefined, storage)
        return next
      })
    },
    [storage],
  )

  const hasContent = draft.text.trim().length > 0 || draft.images.length > 0
  const planReview = !!pendingPlan
  const canInterrupt = activeTurnId !== null && client.supports('interruptTurn')
  // A new session's draft is never busy: its send creates the session.
  const whileBusy = whileBusyOf({ busy: busy && !isDraft, canSteer, choice, planReview })
  const primary = primaryAction({
    isStreaming: controls.isStreaming,
    canInterrupt,
    hasContent: planReview ? draft.text.trim().length > 0 : hasContent,
    sending: draft.sending,
    uploading: draft.uploading,
    unavailable,
    sendBlockedReason: sendBlocked,
    imageProblem: imageUploadEnabled ? null : imageSupportMessage,
    planReview,
    hasImages: draft.images.length > 0,
    whileBusy,
  })
  const stop =
    controls.isStreaming && primary.kind !== 'stop' && primary.kind !== 'send'
      ? stopAction({ canInterrupt, unavailable })
      : null

  const placeholder = !controls.providerReady
    ? `Connecting to ${controls.currentProviderName}…`
    : planReview
      ? 'Describe what should change in the plan…'
      : isDraft
        ? 'What should we build?'
        : 'Ask anything…'

  const model: ComposerModel = {
    picks: picksOf(controls, unavailable),
    groups: controls.providerModelGroups,
    currentModelId: controls.currentModelId,
    canChangeProvider: controls.canChangeProvider,
    modeChoices: modes.choices,
    effortChoices: effortChoicesOf(controls),
    settings: configurableSessionOptions(controls.configOptions),
    slashCommands: controls.slashCommands,
    favorites,
    text: draft.text,
    placeholder,
    images: draft.images,
    uploading: draft.uploading,
    attach: {
      enabled: imageUploadEnabled && !planReview && !unavailable && !attachBlocked,
      reason:
        unavailable ??
        attachBlocked ??
        (planReview ? 'Change requests for a plan take text only' : null) ??
        (imageUploadEnabled ? null : imageSupportMessage),
    },
    primary,
    stop,
    isStreaming: controls.isStreaming,
    notice: draft.error ?? stopError ?? binding.error,
    unsynced: DRAFT_SYNC_EXPLANATION[syncStatus] ?? null,
    prompt,
    setText: draft.setText,
    send: (action) => void draft.send(action),
    interrupt,
    attachPhoto: (photo) => void draft.attachPhoto(photo),
    removeImage: draft.removeImage,
    pickModel: binding.pickModel,
    pickMode: binding.pickMode,
    pickEffort: (value) => binding.setSetting(controls.effortConfigId, value),
    setSetting: binding.setSetting,
    toggleFavorite,
  }

  return { model, port }
}
