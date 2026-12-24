import { createFileRoute } from '@tanstack/react-router'
import { useEnvironmentClientOptional } from '@openmanager/app-core/providers/environment-client'
import { PullRequestList } from '@openmanager/app-core/components/pull-requests'
import { NoEnvironment } from '../components/no-environment'

/** Every pull request of the open environment's projects. */
export const Route = createFileRoute('/pull-requests/')({
  component: PullRequestsPage,
})

function PullRequestsPage() {
  const client = useEnvironmentClientOptional()
  return client ? (
    <PullRequestList />
  ) : (
    <NoEnvironment>Connect to an environment to see its pull requests.</NoEnvironment>
  )
}
