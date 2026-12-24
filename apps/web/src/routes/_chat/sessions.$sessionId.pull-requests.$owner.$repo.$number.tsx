import { createFileRoute } from '@tanstack/react-router'

/**
 * One of a session's pull requests. The `_chat` layout renders the pane, so
 * the chat stays open under it and its composer keeps what is typed.
 */
export const Route = createFileRoute(
  '/_chat/sessions/$sessionId/pull-requests/$owner/$repo/$number',
)({})
