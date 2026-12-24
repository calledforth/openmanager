import { createFileRoute } from '@tanstack/react-router'
import { useEnvironmentClientOptional } from '@openmanager/app-core/providers/environment-client'
import { UsageOverview } from '@openmanager/app-core/components/usage/UsageLimits'
import { NoEnvironment } from '../components/no-environment'

export const Route = createFileRoute('/usage')({
  component: UsagePage,
})

function UsagePage() {
  const client = useEnvironmentClientOptional()
  return client ? (
    <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto">
      <UsageOverview />
    </div>
  ) : (
    <NoEnvironment>Connect to an environment to see its usage.</NoEnvironment>
  )
}
