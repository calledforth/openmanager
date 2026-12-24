import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import {
  createMockEnvironmentClient,
  type EnvironmentCommandName,
  type MockEnvironmentClientOptions,
} from '@openmanager/environment-client'
import { ENVIRONMENT_STORAGE_KEY } from '@openmanager/environment-client/connection'
import { listState } from '@openmanager/app-core/lib/pull-requests/list-state'
import { PROTOCOL_VERSION, type PullRequestView } from '@openmanager/protocol'
import {
  FAILING,
  listOf,
  pullRequestView,
  summaryOf,
} from '@openmanager/app-core/testing/pull-request-fixtures'
import { idleUntilDialled, renderWebApp } from './test-utils'

vi.mock('@openmanager/app-core/components/ui/Tooltip', () => ({
  Tooltip: ({ children }: { children: ReactElement }) => children,
}))

const WORKSPACE = '/work/app'
const chat = { sessionId: 's1', title: 'Harden sessions', providerId: 'claude' }
const FAILED = pullRequestView({
  number: 418,
  title: 'Rotate tokens',
  checkRuns: FAILING,
  sessions: [chat],
})
const READY = pullRequestView({ number: 209, title: 'Delivery dates' })
const MERGED = pullRequestView({
  number: 411,
  title: 'Scrub logs',
  state: 'merged',
  sessions: [chat],
})

beforeEach(() => {
  localStorage.setItem(
    ENVIRONMENT_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      selectedId: 'env-local',
      environments: [
        {
          environmentId: 'env-local',
          label: 'Desk',
          credential: 'token',
          endpoints: ['http://127.0.0.1:8787'],
        },
      ],
    }),
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: ['connection.heartbeat'],
        environmentId: 'env-local',
        label: 'Desk',
      }),
    })),
  )
  listState.reset()
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})

function app(path: string, options: Partial<MockEnvironmentClientOptions> = {}) {
  const held = new Map<number, PullRequestView>(
    [FAILED, READY, MERGED].map((view) => [view.number, view]),
  )
  const act_ = vi.fn(({ number, action }: { number: number; action: { type: string } }) => {
    const view = held.get(number)!
    if (action.type === 'merge') held.set(number, { ...view, state: 'merged' })
    return held.get(number)!
  })
  const client = createMockEnvironmentClient({
    seed: {
      environment: { environmentId: 'env-local', name: 'Desk' },
      workspaces: [
        {
          workspaceId: WORKSPACE,
          name: 'app',
          path: WORKSPACE,
          lastUsedAt: null,
          lastActivityAt: null,
          capabilities: { git: true },
          exists: true,
        },
      ],
      sessions: [
        {
          session: {
            sessionId: 's1',
            workspaceId: WORKSPACE,
            title: 'Harden sessions',
          },
          pullRequests: [summaryOf(FAILED), summaryOf(MERGED)],
          providerId: 'claude',
          threads: [{ threadId: 't1', sessionId: 's1' }],
        },
      ],
    },
    pullRequests: {
      list: () => listOf([...held.values()], { 'calledforth/openmanager': [WORKSPACE] }),
      view: ({ number }) => ({ pullRequest: held.get(number) ?? null, problem: null }),
      act: act_,
    },
    ...options,
  })
  const view = renderWebApp(path, { createEnvironmentClient: () => idleUntilDialled(client) })
  const pathname = () => view.router.state.location.pathname
  return { ...view, client, acted: act_, pathname, user: userEvent.setup() }
}

const composer = () => screen.queryByPlaceholderText<HTMLTextAreaElement>(/^Ask anything/)

describe('a chat’s pull request', () => {
  const PAGE = '/sessions/s1/pull-requests/calledforth/openmanager/418'

  it('opens the small composer, and a button adds under what is typed', async () => {
    const { user, client } = app(PAGE)
    await user.click(await screen.findByRole('button', { name: /^Ask about #418/ }))
    await user.type(composer()!, 'Look at the logs first.')
    await user.click((await screen.findAllByRole('button', { name: 'Fix with agent' }))[0]!)
    await waitFor(() =>
      expect(composer()!.value).toMatch(/^Look at the logs first\.\n\n2 checks failed on #418:/),
    )
    expect(client.calls.some((call) => call.command === 'sendTurn')).toBe(false)
  })

  it('goes to the chat’s other pull request and back to the chat', async () => {
    const { user, pathname } = app(PAGE)
    await screen.findByRole('heading', { name: 'Rotate tokens' })
    const trail = screen.getByRole('navigation', { name: 'Breadcrumb' })
    await user.click(within(trail).getByRole('button', { name: '#418' }))
    await user.click(await screen.findByRole('option', { name: /Scrub logs/ }))
    await waitFor(() =>
      expect(pathname()).toBe('/sessions/s1/pull-requests/calledforth/openmanager/411'),
    )
    await user.click(within(trail).getByRole('button', { name: 'Harden sessions' }))
    await waitFor(() => expect(pathname()).toBe('/sessions/s1'))
  })
})

describe('a pull request from the list', () => {
  const PAGE = '/pull-requests/calledforth/openmanager/209'

  it('merges only once it is confirmed', async () => {
    const { user, acted } = app(PAGE)
    const merge = () => screen.findByRole('button', { name: 'Squash and merge' })
    await user.click(await merge())
    expect(await screen.findByText('Squash and merge #209 into main?')).toBeTruthy()
    expect(acted).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(await merge())
    await user.click(await merge())
    await waitFor(() =>
      expect(acted).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          number: 209,
          action: { type: 'merge', method: 'squash', headSha: 'a1b2c3d' },
        }),
      ),
    )
    expect(await screen.findByText('Merged into main')).toBeTruthy()
  })

  it('starts a new agent on one no chat made', async () => {
    const { user, pathname } = app(PAGE)
    await user.click(await screen.findByRole('button', { name: 'Ask a new agent about #209' }))
    await waitFor(() => expect(composer()?.value).toContain(READY.url))
    expect(pathname()).not.toContain('pull-requests')
  })

  it('takes a question to the chat that made it', async () => {
    const { user, pathname } = app('/pull-requests/calledforth/openmanager/418')
    await user.click(await screen.findByRole('button', { name: /^Ask about #418/ }))
    await waitFor(() =>
      expect(pathname()).toBe('/sessions/s1/pull-requests/calledforth/openmanager/418'),
    )
  })
})

describe('every pull request', () => {
  it('opens from the sidebar, filters, and opens one', async () => {
    const { user, pathname } = app('/')
    await user.click(await screen.findByRole('button', { name: 'Pull requests' }))
    expect(await screen.findByText('Rotate tokens')).toBeTruthy()
    expect(screen.queryByText('Scrub logs')).toBeNull()
    await user.click(screen.getByRole('tab', { name: /^Merged/ }))
    expect(await screen.findByText('Scrub logs')).toBeTruthy()
    await user.click(screen.getByText('Scrub logs'))
    await waitFor(() => expect(pathname()).toBe('/pull-requests/calledforth/openmanager/411'))
  })

  it('says so on a server too old to list them', async () => {
    const capabilities = ['openSession', 'sendTurn'] as EnvironmentCommandName[]
    app('/pull-requests', { capabilities })
    expect(
      await screen.findByText('This environment’s server can’t list pull requests yet'),
    ).toBeTruthy()
    await act(async () => undefined)
  })
})
