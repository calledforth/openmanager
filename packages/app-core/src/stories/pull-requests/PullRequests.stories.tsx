import { useMemo, useState } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { createMockEnvironmentClient } from '@openmanager/environment-client'
import type { PullRequestView } from '@openmanager/protocol'
import {
  ListedPullRequestPage,
  PullRequestList,
  PullRequestTopbar,
} from '../../components/pull-requests'
import { SessionTrail } from '../../components/chat/SessionTrail'
import { SidebarInsetTopbar } from '../../components/fluid/sidebar-app/inset-topbar'
import {
  PullRequestNavigationContext,
  type PullRequestNavigation,
} from '../../lib/pull-requests/navigation'
import { MockEnvironmentApp } from '../../testing/mock-environment-app'
import { SCENARIOS, listOf, pullRequestView } from '../../testing/pull-request-fixtures'

const meta = {
  title: 'App/Pull requests',
  parameters: { layout: 'fullscreen' },
} satisfies Meta

export default meta
type Story = StoryObj

const WORKSPACE = '/work/openmanager'

/** The app over an environment holding one pull request of every kind. */
function App({ scenario }: { scenario?: string }) {
  const [views] = useState(() =>
    Object.entries(SCENARIOS).map(([name, view], index): PullRequestView => ({
      ...view,
      number: 400 + index,
      title: `${name}: ${view.title}`,
      sessions:
        index % 2 ? [] : [{ sessionId: 'chat', title: 'Harden sessions', providerId: 'claude' }],
    })),
  )
  const [client] = useState(() => {
    const byNumber = new Map(views.map((view) => [view.number, view]))
    return createMockEnvironmentClient({
      seed: {
        environment: { environmentId: 'env-story', name: 'Desktop' },
        workspaces: [
          {
            workspaceId: WORKSPACE,
            name: 'openmanager',
            path: WORKSPACE,
            lastUsedAt: null,
            lastActivityAt: null,
            capabilities: { git: true },
            exists: true,
          },
        ],
        sessions: [
          {
            session: { sessionId: 'chat', workspaceId: WORKSPACE, title: 'Harden sessions' },
            providerId: 'claude',
          },
        ],
      },
      pullRequests: {
        list: () => listOf([...byNumber.values()], { 'calledforth/openmanager': [WORKSPACE] }),
        view: ({ number }) => ({ pullRequest: byNumber.get(number) ?? null, problem: null }),
        act: ({ number, action }) => {
          const view = byNumber.get(number) ?? null
          if (view && action.type === 'merge') {
            byNumber.set(number, pullRequestView({ ...view, state: 'merged' }))
          }
          return byNumber.get(number) ?? null
        },
      },
    })
  })
  const start = views.find((view) => view.title?.startsWith(`${scenario}:`)) ?? null
  const [at, setAt] = useState<PullRequestNavigation['at']>({
    page: start ? 'pull-request' : 'list',
    target: start,
    sessionId: null,
  })
  const navigation = useMemo<PullRequestNavigation>(
    () => ({
      at,
      open: (target) => setAt({ page: 'pull-request', target, sessionId: null }),
      openList: () => setAt({ page: 'list', target: null, sessionId: null }),
      openSession: () => setAt(null),
    }),
    [at],
  )
  return (
    <PullRequestNavigationContext.Provider value={navigation}>
      <MockEnvironmentApp
        client={client}
        header={
          <SidebarInsetTopbar end={<PullRequestTopbar />}>
            <SessionTrail />
          </SidebarInsetTopbar>
        }
        page={
          at?.target ? (
            <ListedPullRequestPage key={at.target.number} target={at.target} />
          ) : at ? (
            <PullRequestList />
          ) : undefined
        }
      />
    </PullRequestNavigationContext.Provider>
  )
}

/** Every pull request of the environment's projects, with views and filters. */
export const List: Story = { render: () => <App /> }

/** Its page leads with what stands between it and a merge. */
export const ChecksFailing: Story = { render: () => <App scenario="Checks failing" /> }
export const ReadyToMerge: Story = { render: () => <App scenario="Ready" /> }
export const ChangesRequested: Story = { render: () => <App scenario="Changes requested" /> }
export const DraftOnAnother: Story = { render: () => <App scenario="Draft on another" /> }
export const Merged: Story = { render: () => <App scenario="Merged" /> }
