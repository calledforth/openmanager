import type { ReactNode } from 'react'
import type { EnvironmentClient } from '@openmanager/environment-client'
import { ChatWorkspace } from '../components/chat/ChatWorkspace'
import { SidebarInset, SidebarProvider } from '../components/fluid/ui/sidebar'
import { WorkspaceSidebar } from '../components/sidebar/WorkspaceSidebar'
import type { PullRequestTarget } from '../lib/pull-requests/navigation'
import { EnvironmentApplicationProviders } from '../providers/environment-application'
import { EnvironmentClientProvider } from '../providers/environment-client'
import { ThemeProvider } from '../providers/theme-provider'

/**
 * Sidebar + chat + composer over a supplied environment client. Used by
 * Storybook and the CAL-43 vitest suite so both exercise the same core UI
 * without Convex or a live server.
 */
export function MockEnvironmentApp({
  client,
  addWorkspace,
  header,
  page,
  pullRequest,
}: {
  client: EnvironmentClient
  addWorkspace?: () => Promise<void>
  /** Above the chat, as a host's title bar would be; inside the providers. */
  header?: ReactNode
  /** Another page in place of the chat. */
  page?: ReactNode
  /** One of the open chat's pull requests, in place of its conversation. */
  pullRequest?: PullRequestTarget | null
}) {
  return (
    <ThemeProvider>
      <EnvironmentClientProvider client={client}>
        <EnvironmentApplicationProviders addWorkspace={addWorkspace}>
          <SidebarProvider
            persist={false}
            className="h-screen w-screen min-w-0 overflow-hidden bg-[var(--basis-canvas-bg)] text-[var(--basis-text)]"
          >
            <WorkspaceSidebar />
            <SidebarInset className="overflow-hidden">
              {header}
              {page ?? <ChatWorkspace pullRequest={pullRequest} />}
            </SidebarInset>
          </SidebarProvider>
        </EnvironmentApplicationProviders>
      </EnvironmentClientProvider>
    </ThemeProvider>
  )
}
