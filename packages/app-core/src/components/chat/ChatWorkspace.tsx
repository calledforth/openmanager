import { useSessionState } from '../../providers/session-provider'
import { useActiveThreadState } from '../../providers/active-thread-provider'
import { ChatView } from './ChatView'
import { FloatingChatComposer } from './FloatingChatComposer'
import { MessageInput } from './MessageInput'
import { SessionBackgroundTasks } from './BackgroundTasksPill'
import { ChatColumn, ChatColumnLine, useChatColumn } from './ChatColumn'
import { PaneColumn } from './PaneColumn'
import { useComposerDraftStore } from './composerDraftStore'
import { AskBar } from '../pull-requests/AskBar'
import {
  PullRequestPage,
  PullRequestStatus,
  usePullRequestPage,
} from '../pull-requests/PullRequestPage'
import {
  AskAgentContext,
  appendAsk,
  takeAsk,
  usePendingAsk,
} from '../../lib/pull-requests/ask-agent'
import type { PullRequestTarget } from '../../lib/pull-requests/navigation'
import { SessionQueuedMessages } from './QueuedMessages'
import { SessionLaunchPill } from './SessionLaunchPill'
import { SyncingPill } from './SyncingPill'
import { usePlanStateOptional } from '../../providers/plan-provider'
import { useQuestionStateOptional } from '../../providers/question-provider'
import {
  SubagentReadOnlyFooter,
  useChildSessionView,
  type ChildSessionView,
} from './SubagentSession'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react'
import { noticeAnchorRef } from '../../lib/notice-anchors'
import { cn } from '../../lib/utils'
import { describeUnavailableWorkspace } from '../../lib/workspace-availability'
import { useFailureNamer } from '../../providers/environment-availability'
import type { EnvironmentState } from '@openmanager/environment-client'
import {
  useEnvironmentClientOptional,
  useEnvironmentState,
} from '../../providers/environment-client'

const ACTION_CLASS =
  'rounded-md border border-[var(--basis-border-muted)] px-3 py-2 hover:bg-[var(--basis-surface)] focus-visible:outline focus-visible:outline-2 disabled:opacity-50'

function SessionOpenBoundary({ children }: { children: ReactNode }) {
  const client = useEnvironmentClientOptional()!
  const failure = useEnvironmentState((state) => state.sessionOpenFailure)
  const workspace = useEnvironmentState((state) => {
    const sessionId = state.sessionOpenFailure?.sessionId
    const session = sessionId ? state.sessions[sessionId] : undefined
    return session ? state.workspaces[session.workspaceId] : undefined
  })
  const [retrying, setRetrying] = useState(false)
  // Keyed by session, not a bare flag: arming deletion for one session must
  // not carry over to the next failed session shown in this same pane.
  const [confirmingSessionId, setConfirmingSessionId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const nameFailure = useFailureNamer()
  if (!failure) return children
  // The folder, not the request, is what has to change, so the pane explains
  // the on-disk fix and still offers a way out that does not need the folder.
  const unavailable = failure.code === 'workspace_unavailable'
  // Nothing can bring it back (a sub-agent's chat the agent forgot), so the
  // only move is deleting it; trying again would fail the same way.
  const unrecoverable = failure.code === 'session_unrecoverable'
  // The error's own cause wins: the workspace list may not have caught up.
  const availability = failure.availability ?? workspace?.availability
  const cause = describeUnavailableWorkspace(availability)
  const confirming = confirmingSessionId === failure.sessionId
  return (
    <div className="flex min-h-0 flex-1 overflow-y-auto p-6">
      {/* A landmark so the recovery actions are reachable on their own, not
        only by reading past the alert that explains them. */}
      <section
        aria-label="Session recovery"
        className="m-auto w-full max-w-lg space-y-4 text-ui-sm text-[var(--basis-text)]"
      >
        <div role="alert" className="space-y-2">
          <h2 className="font-medium">
            {unavailable
              ? 'Project folder unavailable'
              : unrecoverable
                ? 'This chat can’t be reopened'
                : 'Could not open session'}
          </h2>
          {workspace ? <p className="break-all font-mono text-ui-xs">{workspace.path}</p> : null}
          <p>{nameFailure(failure.message)}</p>
          {unavailable ? (
            <p>
              {cause.reason} {cause.fix}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {unrecoverable ? null : (
            <button
              type="button"
              disabled={retrying || deleting}
              className={ACTION_CLASS}
              onClick={() => {
                setRetrying(true)
                setConfirmingSessionId(null)
                setDeleteError(null)
                void client.commands
                  .openSession(failure.sessionId)
                  .catch(() => undefined)
                  .finally(() => setRetrying(false))
              }}
            >
              {retrying ? 'Trying again…' : 'Try again'}
            </button>
          )}
          {unavailable || unrecoverable ? (
            <button
              type="button"
              disabled={deleting}
              className={cn(
                ACTION_CLASS,
                confirming
                  ? 'border-red-400/50 text-red-400 hover:bg-red-400/10'
                  : 'text-[var(--basis-text-muted)] hover:text-[var(--basis-text)]',
              )}
              onClick={() => {
                // Deleting a transcript is irreversible; the second click is
                // the confirmation, so nothing is lost to a stray click here.
                if (!confirming) {
                  setConfirmingSessionId(failure.sessionId)
                  setDeleteError(null)
                  return
                }
                setDeleting(true)
                void client.commands
                  .deleteSession(failure.sessionId)
                  .then(() => setConfirmingSessionId(null))
                  .catch((error: unknown) => {
                    // A refused delete leaves the session listed, so say so
                    // instead of resetting the button as if it had worked.
                    setDeleteError(
                      nameFailure(
                        error instanceof Error ? error.message : 'Could not delete this session.',
                      ),
                    )
                  })
                  .finally(() => setDeleting(false))
              }}
            >
              {confirming ? 'Delete permanently' : 'Delete session'}
            </button>
          ) : null}
        </div>
        {deleteError ? (
          <p role="alert" className="text-red-400">
            {deleteError}
          </p>
        ) : null}
        {unavailable && availability !== 'inaccessible' ? (
          <p className="text-[var(--basis-text-muted)]">
            If you moved the folder, restore its original path to reopen this session. Adding the
            new path creates a separate project and keeps this session in the original project.
          </p>
        ) : null}
      </section>
    </div>
  )
}

/** Subagent transcripts are read-only: the composer is replaced by a banner
 * linking back to the parent session. */
export function ChildSessionBanner({ onBack }: { onBack: () => void }) {
  return (
    <div className="pointer-events-auto mx-auto mb-4 flex w-fit items-center gap-2 rounded-full border border-[var(--basis-border-muted)] bg-[var(--basis-surface)] px-3 py-1.5 text-ui-xs text-[var(--basis-text-muted)] shadow-sm">
      <span>Subagent transcript · read-only</span>
      <button
        type="button"
        className="rounded-full border border-[var(--basis-border-muted)] px-2 py-0.5 text-[var(--basis-text)] hover:bg-[var(--basis-canvas-bg)]"
        onClick={onBack}
      >
        Back to session
      </button>
    </div>
  )
}

/**
 * The chat pane: conversation above, composer docked below — or the
 * read-only banner when a subagent transcript is open. Hosts wrap it in
 * their own chrome (title bar, sidebar, panels).
 */
export function ChatWorkspace({
  connectionProblem = false,
  pullRequest = null,
}: {
  connectionProblem?: boolean
  /** One of the open chat's pull requests, shown in place of its conversation. */
  pullRequest?: PullRequestTarget | null
}) {
  const client = useEnvironmentClientOptional()
  return client ? (
    <SessionOpenBoundary>
      <EnvironmentChatWorkspace connectionProblem={connectionProblem} pullRequest={pullRequest} />
    </SessionOpenBoundary>
  ) : (
    <ChatWorkspaceBody connectionProblem={connectionProblem} child={null} />
  )
}

/** The chat with what goes on beside it, or one of its pull requests in its place. */
function EnvironmentChatWorkspace({
  connectionProblem,
  pullRequest,
}: {
  connectionProblem: boolean
  pullRequest: PullRequestTarget | null
}) {
  const child = useChildSessionView()
  const content = useChatColumn()
  const [asking, setAsking] = useState(false)
  const composer = useRef<HTMLDivElement>(null)
  const { activeSessionId, newSessionDraftId, isSessionDraftOpen } = useSessionState()
  const drafts = useComposerDraftStore()
  const draftKey = activeSessionId
    ? `session:${activeSessionId}`
    : newSessionDraftId
      ? `new:${newSessionDraftId}`
      : null
  const key = pullRequest ? `${pullRequest.repository}#${pullRequest.number}` : null
  // Another page starts with its composer folded.
  const [shownKey, setShownKey] = useState(key)
  if (shownKey !== key) {
    setShownKey(key)
    setAsking(false)
  }

  const ask = useCallback(
    (text = '') => {
      if (draftKey && text) drafts.setText(draftKey, appendAsk(drafts.getText(draftKey), text))
      setAsking(true)
      // After the composer has unfolded and taken the text.
      requestAnimationFrame(() => {
        const field = composer.current?.querySelector('textarea')
        field?.focus()
        field?.setSelectionRange(field.value.length, field.value.length)
      })
    },
    [draftKey, drafts],
  )

  // Asked from a page this chat was not on.
  const pending = usePendingAsk()
  useEffect(() => {
    if (!pending || (!activeSessionId && !(isSessionDraftOpen && newSessionDraftId))) return
    const taken = takeAsk(activeSessionId ?? null)
    if (taken) ask(taken.text)
  }, [pending, activeSessionId, isSessionDraftOpen, newSessionDraftId, ask])

  // A click on the page, or Escape in the composer, folds it; the draft stays.
  const folds = pullRequest !== null && asking
  useEffect(() => {
    if (!folds) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null
      if (target?.closest('[data-page]') && !target.closest('button,a')) setAsking(false)
    }
    // Before the composer hears it: there, Escape stops the agent.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !composer.current?.contains(event.target as Node)) return
      event.stopImmediatePropagation()
      setAsking(false)
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [folds])

  if (pullRequest) {
    return (
      <AskAgentContext.Provider value={ask}>
        <SessionPullRequest
          key={key}
          target={pullRequest}
          sessionId={content.sessionId}
          connectionProblem={connectionProblem}
          asking={asking}
          onAsk={ask}
          draftKey={draftKey}
          composerRef={composer}
        />
      </AskAgentContext.Provider>
    )
  }
  return (
    <PaneColumn
      label="Pull requests and subagents"
      column={content.empty ? null : <ChatColumn key={content.sessionId} content={content} />}
    >
      {(place) => (
        <ChatWorkspaceBody
          connectionProblem={connectionProblem}
          child={child}
          composerRef={composer}
          above={place === 'none' ? <ChatColumnLine content={content} /> : null}
        />
      )}
    </PaneColumn>
  )
}

const selectActiveSession = (state: EnvironmentState) =>
  state.activeSessionId ? state.sessions[state.activeSessionId] : undefined

/**
 * A pull request over the chat it belongs to: the chat's own composer, folded
 * to one line until it is wanted.
 */
function SessionPullRequest({
  target,
  sessionId,
  connectionProblem,
  asking,
  onAsk,
  draftKey,
  composerRef,
}: {
  target: PullRequestTarget
  sessionId: string | null
  connectionProblem: boolean
  asking: boolean
  onAsk: () => void
  draftKey: string | null
  composerRef: RefObject<HTMLDivElement | null>
}) {
  const state = usePullRequestPage(target, sessionId)
  const session = useEnvironmentState(selectActiveSession)
  const drafts = useComposerDraftStore()
  const readDraft = () => (draftKey ? drafts.getText(draftKey) : '')
  const draft = useSyncExternalStore(drafts.subscribe, readDraft, readDraft)
  return (
    <PaneColumn label="Status" column={<PullRequestStatus state={state} />}>
      {(place) => (
        <>
          <PullRequestPage state={state} column={place !== 'none'} />
          <div className={asking ? 'contents' : 'hidden'}>
            <ChatComposer connectionProblem={connectionProblem} composerRef={composerRef} />
          </div>
          {asking || !session ? null : (
            <AskBar
              label={`Ask about #${target.number}`}
              draft={draft}
              providerId={session.providerId}
              tone={
                session.status === 'waiting'
                  ? 'needs'
                  : session.status === 'running'
                    ? 'working'
                    : undefined
              }
              onOpen={() => onAsk()}
            />
          )}
        </>
      )}
    </PaneColumn>
  )
}

function ChatWorkspaceBody({
  connectionProblem,
  child,
  composerRef,
  above = null,
}: {
  connectionProblem: boolean
  /** The open session as a subagent's child, from the environment; null otherwise. */
  child: ChildSessionView | null
  composerRef?: RefObject<HTMLDivElement | null>
  /** What the pane has no column for, over the composer. */
  above?: ReactNode
}) {
  const { closeChildSession } = useSessionState()
  const { activeThread } = useActiveThreadState()
  const parentExternalId = child?.parentSessionId ?? activeThread?.parentExternalId
  const backToParent = parentExternalId ? () => closeChildSession(parentExternalId) : undefined
  // A child a person can prompt takes the ordinary composer; one only its
  // parent agent can reach says so where the composer would be. Except while
  // it asks something: a question or a plan is answered in the composer.
  const pendingQuestion = useQuestionStateOptional()?.pendingQuestion
  const pendingPlan = usePlanStateOptional()?.pendingPlan
  const asking = Boolean(pendingQuestion || pendingPlan)
  const readOnly = backToParent !== undefined && !child?.promptable && !asking

  // A subagent's page has no header of its own: the host's title bar trail
  // names its parent, and the footer says what it runs on and how it stands.
  return (
    <>
      <ChatView />
      {readOnly && child ? (
        <FloatingChatComposer>
          {above}
          <SubagentReadOnlyFooter
            parentTitle={child.parentTitle}
            identity={child.identity}
            onOpenParent={backToParent}
          />
        </FloatingChatComposer>
      ) : readOnly && backToParent ? (
        <ChildSessionBanner onBack={backToParent} />
      ) : (
        <ChatComposer
          connectionProblem={connectionProblem}
          composerRef={composerRef}
          above={above}
        />
      )}
    </>
  )
}

function ChatComposer({
  connectionProblem,
  composerRef,
  above = null,
}: {
  connectionProblem: boolean
  composerRef?: RefObject<HTMLDivElement | null>
  above?: ReactNode
}) {
  return (
    <FloatingChatComposer>
      {/* Registered so a notice (a discarded draft's undo) can sit above it. */}
      <div ref={noticeAnchorRef('composer')}>
        <div ref={composerRef}>
          <SessionLaunchPill />
          <SyncingPill connectionProblem={connectionProblem} />
          {above}
          <SessionBackgroundTasks />
          <SessionQueuedMessages />
          <MessageInput />
        </div>
      </div>
    </FloatingChatComposer>
  )
}
