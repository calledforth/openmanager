import { useMemo, type ReactNode } from 'react'
import { useNavigate } from '@tanstack/react-router'
import {
  PullRequestNavigationContext,
  type PullRequestNavigation,
} from '@openmanager/app-core/lib/pull-requests/navigation'
import { pullRequestAt } from '../lib/pull-request-paths'

/** Gives the shared views this app's addresses for pull requests. */
export function PullRequestNavigationProvider({
  pathname,
  children,
}: {
  pathname: string
  children: ReactNode
}) {
  const navigate = useNavigate()
  const value = useMemo<PullRequestNavigation>(
    () => ({
      at: pullRequestAt(pathname),
      open: ({ repository, number }, sessionId) => {
        const [owner = '', repo = ''] = repository.split('/')
        const params = { owner, repo, number: String(number) }
        void (sessionId
          ? navigate({
              to: '/sessions/$sessionId/pull-requests/$owner/$repo/$number',
              params: { ...params, sessionId },
            })
          : navigate({ to: '/pull-requests/$owner/$repo/$number', params }))
      },
      openList: () => void navigate({ to: '/pull-requests' }),
      openSession: (sessionId) =>
        void navigate({ to: '/sessions/$sessionId', params: { sessionId } }),
    }),
    [navigate, pathname],
  )
  return (
    <PullRequestNavigationContext.Provider value={value}>
      {children}
    </PullRequestNavigationContext.Provider>
  )
}
