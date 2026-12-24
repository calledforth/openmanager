import { useMemo } from 'react'
import { createFileRoute, useParams } from '@tanstack/react-router'
import { SessionWorkspace } from '../components/session-workspace'
import { pullRequestOf } from '../lib/pull-request-paths'

/**
 * One chat pane for the new-session landing (`/`), every draft
 * (`/drafts/$draftId`), every session (`/sessions/$sessionId`) and a session's
 * pull requests (`/sessions/$sessionId/pull-requests/…`). As
 * separate route components, sending a draft's first message (which moves its
 * URL to the new session's) tore the pane down and rebuilt it mid-launch: the
 * composer remounted and, for a frame, the landing came back. Under one
 * layout only the ids change, so the composer keeps its focus and caret when
 * the blank page takes its draft's address too.
 */
export const Route = createFileRoute('/_chat')({
  component: ChatLayout,
})

// No <Outlet />: the child routes only name URLs. A component given to one of
// them would never render; put what it needs in the pane instead.
function ChatLayout() {
  const { sessionId, owner, repo, number } = useParams({ strict: false })
  const pullRequest = useMemo(() => pullRequestOf({ owner, repo, number }), [owner, repo, number])
  return <SessionWorkspace sessionId={sessionId} pullRequest={pullRequest} />
}
