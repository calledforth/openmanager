import { createFileRoute, Navigate } from '@tanstack/react-router'
import { useEnvironmentClientOptional } from '@openmanager/app-core/providers/environment-client'
import { ListedPullRequestPage } from '@openmanager/app-core/components/pull-requests'
import { NoEnvironment } from '../components/no-environment'
import { pullRequestOf } from '../lib/pull-request-paths'

/** One pull request, opened from the list. */
export const Route = createFileRoute('/pull-requests/$owner/$repo/$number')({
  component: PullRequestRoute,
})

function PullRequestRoute() {
  const client = useEnvironmentClientOptional()
  const target = pullRequestOf(Route.useParams())
  if (!client) {
    return <NoEnvironment>Connect to an environment to see this pull request.</NoEnvironment>
  }
  if (!target) return <Navigate to="/pull-requests" replace />
  return <ListedPullRequestPage key={`${target.repository}#${target.number}`} target={target} />
}
