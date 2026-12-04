import { PROTOCOL_VERSION } from '@openmanager/protocol'
import { onlineManager } from '@tanstack/react-query'
import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockEnvironmentClient } from '@openmanager/environment-client'
import type { ComponentProps, ReactElement } from 'react'
import type { WebApp } from './app'
import { closeAddEnvironment } from './lib/add-environment-draft'
import { environmentSocketUrl } from './lib/environment-socket'
import { ENVIRONMENT_STORAGE_KEY } from '@openmanager/environment-client/connection'
import { CONNECTION_STORIES } from './stories/connection-states'
import { idleUntilDialled, renderWebApp } from './test-utils'

// Focus on a control inside a tooltip stalls jsdom for seconds (the tip's
// animation), and saving a rename hands focus back to one. No test here is
// about a tip; a real browser is checked by hand.
vi.mock('@openmanager/app-core/components/ui/Tooltip', () => ({
  Tooltip: ({ children }: { children: ReactElement }) => children,
}))

type WebAppProps = ComponentProps<typeof WebApp>

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  // A test that went offline must not leave the next one's queries paused.
  onlineManager.setOnline(true)
  closeAddEnvironment()
})

function seedRegistry(
  environments: Array<{
    environmentId: string
    label?: string
    endpoints: string[]
    credential?: string
  }>,
  selectedId: string | null = environments[0]?.environmentId ?? null,
) {
  localStorage.setItem(
    ENVIRONMENT_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      selectedId,
      environments: environments.map((item) => ({
        label: 'Local environment',
        credential: '',
        ...item,
      })),
    }),
  )
}

function mockBootstrap(byEndpoint: Record<string, { environmentId: string; label?: string }>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const match = Object.entries(byEndpoint).find(([endpoint]) => url.startsWith(`${endpoint}/`))
      const body = match?.[1] ?? {
        environmentId: 'env-local',
        label: 'Local environment',
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: ['connection.heartbeat'],
          ...body,
        }),
      }
    }),
  )
}

const TUNNEL_SOCKET = environmentSocketUrl('https://tunnel.example')

/** Stand-in sockets that record where each was dialled and with which token. */
function trackSockets() {
  const dialled: Array<{ url: string; credential: string | undefined }> = []
  const live = new Set<ReturnType<typeof createMockEnvironmentClient>>()
  const create: WebAppProps['createEnvironmentClient'] = (options) => {
    const client = idleUntilDialled(
      createMockEnvironmentClient({
        seed: {
          environment: {
            environmentId: options.environmentId ?? 'env-local',
            // What the stand-in bootstrap answers: one server, one name.
            name: 'Local environment',
          },
        },
      }),
      () => {
        dialled.push({ url: options.url, credential: options.credential })
        live.add(client)
      },
    )
    const dispose = client.dispose.bind(client)
    client.dispose = () => {
      live.delete(client)
      dispose()
    }
    return client
  }
  /** `clients` are the ones that dialled and are not yet disposed. */
  return { dialled: () => dialled, clients: () => [...live], create }
}

/** Settings keeps the add form behind its button once an environment is saved. */
async function openAddEnvironment(user: ReturnType<typeof userEvent.setup>) {
  if (screen.queryByLabelText('Environment endpoint')) return
  await user.click(await screen.findByRole('button', { name: 'Add environment' }))
}

/**
 * The saved environment in use, by its name: the one Settings offers to
 * disconnect from. Only with several saved is it also marked "Current".
 */
function currentEnvironment() {
  const list = screen.queryByRole('list', { name: 'Saved environments' })
  if (!list) return null
  const item = within(list)
    .queryAllByRole('listitem')
    .find(
      (row) =>
        row.getAttribute('aria-label') &&
        within(row).queryByRole('button', { name: /^Disconnect from / }),
    )
  return item?.getAttribute('aria-label') ?? null
}

function storedRegistry() {
  return JSON.parse(localStorage.getItem(ENVIRONMENT_STORAGE_KEY) ?? '{}') as {
    selectedId: string | null
    environments: Array<{
      environmentId: string
      label: string
      routes: Array<{
        type: string
        endpoint: string
        priority: number
        health: { status: string; changedAt?: string; message?: string }
      }>
      credential: string
    }>
  }
}

describe('web routes', () => {
  it.each(['idle', 'running', 'question'] as const)(
    'switches sessions with one open per route and opens a draft while %s',
    async (activity) => {
      const user = userEvent.setup()
      seedRegistry([{ environmentId: 'env-local', endpoints: ['http://127.0.0.1:43120'] }])
      mockBootstrap({ 'http://127.0.0.1:43120': { environmentId: 'env-local' } })
      const client = createMockEnvironmentClient({
        seed: {
          environment: { environmentId: 'env-local', name: 'Local environment' },
          workspaces: [
            {
              workspaceId: 'ws',
              name: 'Project',
              path: '/project',
              lastUsedAt: null,
              lastActivityAt: null,
              exists: true,
              capabilities: { git: false },
            },
          ],
          sessions: ['a', 'b'].map((id) => ({
            session: { sessionId: id, workspaceId: 'ws', title: `Chat ${id.toUpperCase()}` },
            threads: [{ sessionId: id, threadId: `thread-${id}` }],
          })),
        },
        respond: () => null,
      })
      if (activity !== 'idle') {
        const target = { sessionId: 'a', threadId: 'thread-a' }
        const { turn } = await client.commands.sendTurn({ ...target, text: 'Keep working' })
        if (activity === 'question')
          client.requestInteraction(
            { ...target, turnId: turn.turnId },
            {
              kind: 'question',
              interactionId: 'question-1',
              questions: [
                {
                  questionId: 'q1',
                  prompt: 'Which option?',
                  options: [{ optionId: 'yes', label: 'Yes' }],
                },
              ],
            },
          )
      }
      const { router } = renderWebApp('/sessions/a', { createEnvironmentClient: () => client })
      await waitFor(() => expect(client.getState().activeSessionId).toBe('a'))
      const opens = () =>
        client.calls.filter((call) => call.command === 'openSession').map((call) => call.input)
      expect(opens()).toEqual(['a'])
      await user.click(screen.getByRole('button', { name: /Chat B/ }))
      await waitFor(() => expect(client.getState().activeSessionId).toBe('b'))
      await act(() => client.settle())
      expect(router.state.location.pathname).toBe('/sessions/b')
      // openSession is the client command for the wire's session.open.
      expect(opens()).toEqual(['a', 'b'])

      await user.click(screen.getByRole('button', { name: /Chat A/ }))
      await waitFor(() => expect(client.getState().activeSessionId).toBe('a'))
      expect(router.state.location.pathname).toBe('/sessions/a')
      expect(opens()).toEqual(['a', 'b', 'a'])
      await user.click(screen.getByRole('button', { name: 'New agent' }))
      await waitFor(() => expect(router.state.location.pathname).toBe('/'))
      await act(() => client.settle())
      expect(client.getState().activeSessionId).toBeNull()
      expect(opens()).toEqual(['a', 'b', 'a'])

      await act(() => router.history.back())
      await waitFor(() => expect(client.getState().activeSessionId).toBe('a'))
      expect(router.state.location.pathname).toBe('/sessions/a')
      expect(opens()).toEqual(['a', 'b', 'a', 'a'])

      await act(() => client.commands.deleteSession('a'))
      await waitFor(() => expect(router.state.location.pathname).toBe('/'))
      expect(client.getState().activeSessionId).toBeNull()
      expect(opens()).toEqual(['a', 'b', 'a', 'a'])
      if (activity === 'idle') {
        await user.click(screen.getByRole('button', { name: 'New agent' }))
        await user.type(screen.getByRole('textbox'), 'A new conversation')
        await user.click(screen.getByRole('button', { name: 'Send' }))
        await waitFor(() => expect(client.getState().activeSessionId).not.toBeNull())
        const createdId = client.getState().activeSessionId!
        expect(router.state.location.pathname).toBe(`/sessions/${createdId}`)
        expect(opens()).toEqual(['a', 'b', 'a', 'a', createdId])
      }
    },
  )

  it('keeps the draft selected when an overtaken session open resolves last', async () => {
    const user = userEvent.setup()
    seedRegistry([{ environmentId: 'env-local', endpoints: ['http://127.0.0.1:43120'] }])
    mockBootstrap({ 'http://127.0.0.1:43120': { environmentId: 'env-local' } })
    const client = createMockEnvironmentClient({
      latencyMs: 250,
      seed: {
        environment: { environmentId: 'env-local', name: 'Local environment' },
        workspaces: [
          {
            workspaceId: 'ws',
            name: 'Project',
            path: '/project',
            lastUsedAt: null,
            lastActivityAt: null,
            exists: true,
            capabilities: { git: false },
          },
        ],
        sessions: ['a', 'b'].map((id) => ({
          session: { sessionId: id, workspaceId: 'ws', title: `Chat ${id.toUpperCase()}` },
          threads: [{ sessionId: id, threadId: `thread-${id}` }],
        })),
      },
      respond: () => null,
    })
    const { router } = renderWebApp('/sessions/a', { createEnvironmentClient: () => client })
    await waitFor(() => expect(client.getState().activeSessionId).toBe('a'))

    // Leave for a draft while the open for B is still in flight.
    await user.click(screen.getByRole('button', { name: /Chat B/ }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/sessions/b'))
    expect(client.getState().threads['thread-b']?.hydration).toBe('loading')
    await user.click(screen.getByRole('button', { name: 'New agent' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    await act(() => client.settle())
    expect(client.getState().activeSessionId).toBeNull()
    expect(router.state.location.pathname).toBe('/')
  })

  it('renders the no-environment screen on first run', async () => {
    renderWebApp('/')
    expect(
      await screen.findByRole('heading', { name: 'No environment configured' }),
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Environment endpoint')).toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'Primary' })).toBeInTheDocument()
  })

  it('keeps settings reachable without an environment', async () => {
    const user = userEvent.setup()
    renderWebApp('/settings')

    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'Appearance' }))
    await user.click(screen.getByRole('radio', { name: 'Light' }))
    expect(screen.getByRole('radio', { name: 'Light' })).toBeChecked()
    expect(document.documentElement.dataset.theme).toBe('lovable-light')
    expect(localStorage.getItem('openmanager-theme')).toBe('lovable-light')

    // Clicked, not arrowed to: the mode icons' tooltips stall jsdom's focus
    // move for seconds (a real browser takes ~300 ms).
    await user.click(screen.getByRole('radio', { name: 'Dark' }))
    expect(screen.getByRole('radio', { name: 'Dark' })).toBeChecked()
    expect(document.documentElement.dataset.theme).toBe('lovable')
  })

  it('picks a theme family whose one light or dark scheme follows the mode', async () => {
    const user = userEvent.setup()
    renderWebApp('/settings?tab=appearance')

    const themes = await screen.findByRole('radiogroup', { name: 'Theme' })
    await user.click(screen.getByRole('radio', { name: 'Dark' }))
    await user.click(within(themes).getByRole('radio', { name: /Lovable/ }))
    expect(document.documentElement.dataset.theme).toBe('lovable')

    await user.click(screen.getByRole('radio', { name: 'Light' }))
    expect(document.documentElement.dataset.theme).toBe('lovable-light')

    await user.click(within(themes).getByRole('radio', { name: /Claude/ }))
    expect(document.documentElement.dataset.theme).toBe('claude-light')
    await user.click(screen.getByRole('radio', { name: 'Dark' }))
    expect(document.documentElement.dataset.theme).toBe('claudeish')

    // A family is one scheme per mode: there is no variant to pick.
    expect(screen.queryByRole('radiogroup', { name: /variants/ })).toBeNull()
  })

  it('shows the connection story playground for every state', async () => {
    renderWebApp('/playground/connection')
    expect(await screen.findByRole('heading', { name: 'Connection states' })).toBeInTheDocument()
    for (const story of CONNECTION_STORIES) {
      expect(screen.getByRole('heading', { name: story.name })).toBeInTheDocument()
    }
  })

  it('claims the local owner credential on localhost and stores it by environment ID', async () => {
    const user = userEvent.setup()
    const ownerCredential = `omc1.${'B'.repeat(43)}`
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/local-owner')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              environmentId: 'env-local',
              kind: 'owner',
              credential: ownerCredential,
              grant: ['read', 'admin'],
            }),
          }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            protocolVersion: PROTOCOL_VERSION,
            environmentId: 'env-local',
            label: 'Local environment',
            capabilities: ['connection.heartbeat'],
          }),
        }
      }),
    )

    renderWebApp('/')
    await user.type(await screen.findByLabelText('Environment endpoint'), 'http://127.0.0.1:43120')
    await user.click(screen.getByRole('button', { name: 'Connect' }))

    expect((await screen.findAllByRole('button', { name: /new agent/i })).length).toBeGreaterThan(0)
    expect(storedRegistry()).toMatchObject({
      selectedId: 'env-local',
      environments: [
        {
          environmentId: 'env-local',
          label: 'Local environment',
          routes: [{ type: 'local', endpoint: 'http://127.0.0.1:43120', priority: 0 }],
          credential: ownerCredential,
        },
      ],
    })
    const requested = JSON.stringify(vi.mocked(fetch).mock.calls)
    expect(requested).toContain('/local-owner')
    expect(requested).not.toContain('tunnel.example')
  })

  it('surfaces a local owner identity mismatch without storing or connecting it', async () => {
    const user = userEvent.setup()
    const ownerCredential = `omc1.${'C'.repeat(43)}`
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        return {
          ok: true,
          status: 200,
          json: async () =>
            url.endsWith('/local-owner')
              ? {
                  environmentId: 'env-claimed',
                  kind: 'owner',
                  credential: ownerCredential,
                  grant: ['read', 'admin'],
                }
              : {
                  protocolVersion: PROTOCOL_VERSION,
                  environmentId: 'env-bootstrap',
                  label: 'Unexpected environment',
                  capabilities: ['connection.heartbeat'],
                },
        }
      }),
    )

    renderWebApp('/')
    await user.type(await screen.findByLabelText('Environment endpoint'), 'http://127.0.0.1:43120')
    await user.click(screen.getByRole('button', { name: 'Connect' }))

    expect(await screen.findByRole('heading', { name: 'Not authorized' })).toBeInTheDocument()
    expect(screen.getByText(/belongs to a different environment/i)).toBeInTheDocument()
    expect(localStorage.getItem(ENVIRONMENT_STORAGE_KEY)).toBeNull()
    expect(screen.queryByRole('button', { name: /new agent/i })).not.toBeInTheDocument()
  })

  it('connects from the first-run screen using the bootstrap response', async () => {
    const user = userEvent.setup()
    mockBootstrap({
      'http://127.0.0.1:43120': { environmentId: 'env-local', label: 'Local environment' },
    })

    renderWebApp('/')
    await user.type(await screen.findByLabelText('Environment endpoint'), 'http://127.0.0.1:43120')
    await user.type(screen.getByLabelText('Client token'), 'client-token')
    await user.click(screen.getByRole('button', { name: 'Connect' }))

    expect((await screen.findAllByRole('button', { name: /new agent/i })).length).toBeGreaterThan(0)
    expect(storedRegistry()).toMatchObject({
      selectedId: 'env-local',
      environments: [
        {
          environmentId: 'env-local',
          label: 'Local environment',
          routes: [{ type: 'local', endpoint: 'http://127.0.0.1:43120', priority: 0 }],
          credential: 'client-token',
        },
      ],
    })
  })

  it('does not claim an owner credential from a remote endpoint', async () => {
    const user = userEvent.setup()
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        protocolVersion: PROTOCOL_VERSION,
        environmentId: 'env-remote',
        label: 'Remote lab',
        capabilities: ['connection.heartbeat'],
      }),
    }))
    vi.stubGlobal('fetch', fetchMock)

    renderWebApp('/')
    await user.type(await screen.findByLabelText('Environment endpoint'), 'https://tunnel.example')
    await user.click(screen.getByRole('button', { name: 'Connect' }))

    expect((await screen.findAllByRole('button', { name: /new agent/i })).length).toBeGreaterThan(0)
    expect(storedRegistry().environments).toEqual([
      expect.objectContaining({
        environmentId: 'env-remote',
        routes: [
          expect.objectContaining({
            type: 'remote',
            endpoint: 'https://tunnel.example',
            priority: 0,
          }),
        ],
        credential: '',
      }),
    ])
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('local-owner')
  })

  it('adds a second URL for the same environment ID as another route, once agreed to', async () => {
    const user = userEvent.setup()
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['http://127.0.0.1:43120'],
        credential: 'client-token',
      },
    ])
    mockBootstrap({
      'http://127.0.0.1:43120': { environmentId: 'env-local', label: 'Local environment' },
      'https://tunnel.example': { environmentId: 'env-local', label: 'Home lab' },
    })
    const sockets = trackSockets()

    renderWebApp('/settings', { createEnvironmentClient: sockets.create })
    // The shell swaps to the shared sidebar once the client exists; type after that.
    await screen.findByText(/Connected · Local environment/)
    await openAddEnvironment(user)
    await user.type(screen.getByLabelText('Environment endpoint'), 'https://tunnel.example')
    await user.click(screen.getByRole('button', { name: 'Add environment' }))

    // The address only claims to be the saved environment. Until someone
    // agrees, it is not a route and the saved token has not gone to it.
    const prompt = await screen.findByRole('alert')
    expect(prompt).toHaveTextContent('Add a route to Local environment?')
    expect(prompt).toHaveTextContent('https://tunnel.example')
    expect(storedRegistry().environments[0]?.routes.map((route) => route.endpoint)).toEqual([
      'http://127.0.0.1:43120',
    ])
    expect(sockets.dialled().map((socket) => socket.url)).not.toContain(TUNNEL_SOCKET)

    await user.click(within(prompt).getByRole('button', { name: 'Add route' }))

    await waitFor(() => expect(currentEnvironment()).toBe('Home lab'))
    expect(sockets.dialled().at(-1)).toEqual({ url: TUNNEL_SOCKET, credential: 'client-token' })
    expect(storedRegistry().environments).toEqual([
      {
        environmentId: 'env-local',
        label: 'Home lab',
        routes: [
          expect.objectContaining({
            type: 'remote',
            endpoint: 'https://tunnel.example',
            priority: 0,
          }),
          expect.objectContaining({
            type: 'local',
            endpoint: 'http://127.0.0.1:43120',
            priority: 1,
          }),
        ],
        credential: 'client-token',
      },
    ])
    // One environment, reachable two ways: the new route is the one in use.
    const routes = within(screen.getByRole('list', { name: 'Routes to Home lab' }))
    expect(routes.getAllByRole('listitem')).toHaveLength(2)
    expect(routes.getByText('https://tunnel.example')).toBeInTheDocument()
    expect(routes.getByRole('button', { name: 'Use http://127.0.0.1:43120' })).toBeInTheDocument()
    expect(
      routes.queryByRole('button', { name: 'Use https://tunnel.example' }),
    ).not.toBeInTheDocument()
  })

  it('adds a route from the environment card as a backup, without switching to it', async () => {
    const user = userEvent.setup()
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['http://127.0.0.1:43120'],
        credential: 'client-token',
      },
    ])
    mockBootstrap({
      'http://127.0.0.1:43120': { environmentId: 'env-local', label: 'Local environment' },
      'https://tunnel.example': { environmentId: 'env-local', label: 'Local environment' },
      'https://lab.example': { environmentId: 'env-lab', label: 'Lab' },
    })
    const sockets = trackSockets()

    renderWebApp('/settings', { createEnvironmentClient: sockets.create })
    await screen.findByText(/Connected · Local environment/)
    await user.click(screen.getByRole('button', { name: 'Add a route to Local environment' }))

    // An address that answers as another environment is refused in place.
    await user.type(screen.getByLabelText('New route to Local environment'), 'https://lab.example')
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'https://lab.example reaches Lab, a different environment.',
    )
    expect(storedRegistry().environments).toHaveLength(1)
    expect(storedRegistry().environments[0]?.routes).toHaveLength(1)

    await user.clear(screen.getByLabelText('New route to Local environment'))
    await user.type(
      screen.getByLabelText('New route to Local environment'),
      'https://tunnel.example',
    )
    await user.keyboard('{Enter}')
    await waitFor(() =>
      expect(storedRegistry().environments[0]?.routes.map((route) => route.endpoint)).toEqual([
        'http://127.0.0.1:43120',
        'https://tunnel.example',
      ]),
    )
    // Saved as the last choice; the connection stays where it was, and the
    // token has gone nowhere new.
    expect(storedRegistry().selectedId).toBe('env-local')
    expect(sockets.dialled().map((socket) => socket.url)).not.toContain(TUNNEL_SOCKET)
    const routes = within(screen.getByRole('list', { name: 'Routes to Local environment' }))
    expect(routes.getByRole('button', { name: 'Use https://tunnel.example' })).toBeInTheDocument()
  })

  it('leaves a saved environment as it was when the new address is turned down', async () => {
    const user = userEvent.setup()
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['http://127.0.0.1:43120'],
        credential: 'client-token',
      },
    ])
    mockBootstrap({
      'http://127.0.0.1:43120': { environmentId: 'env-local', label: 'Local environment' },
      'https://tunnel.example': { environmentId: 'env-local', label: 'Local environment' },
    })
    const sockets = trackSockets()

    renderWebApp('/settings', { createEnvironmentClient: sockets.create })
    await screen.findByText(/Connected · Local environment/)
    await openAddEnvironment(user)
    await user.type(screen.getByLabelText('Environment endpoint'), 'https://tunnel.example')
    await user.click(screen.getByRole('button', { name: 'Add environment' }))
    await user.click(
      within(await screen.findByRole('alert')).getByRole('button', { name: 'Cancel' }),
    )

    // Back on the saved route, with a fresh form to try another address.
    await screen.findByText(/Connected · Local environment/)
    await openAddEnvironment(user)
    expect(await screen.findByLabelText('Environment endpoint')).toHaveValue('')
    expect(storedRegistry()).toMatchObject({
      selectedId: 'env-local',
      environments: [
        {
          environmentId: 'env-local',
          routes: [{ endpoint: 'http://127.0.0.1:43120', priority: 0 }],
          credential: 'client-token',
        },
      ],
    })
    expect(storedRegistry().environments).toHaveLength(1)
    expect(storedRegistry().environments[0]?.routes).toHaveLength(1)
    expect(sockets.dialled().map((socket) => socket.url)).not.toContain(TUNNEL_SOCKET)
  })

  it('keeps the Add environment form, and what was typed, when a new address fails', async () => {
    const user = userEvent.setup()
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['http://127.0.0.1:43120'],
        credential: 'client-token',
      },
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).startsWith('http://127.0.0.1:9/')) throw new TypeError('Failed to fetch')
        return {
          ok: true,
          status: 200,
          json: async () => ({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: ['connection.heartbeat'],
            environmentId: 'env-local',
            label: 'Local environment',
          }),
        }
      }),
    )

    renderWebApp('/settings')
    await screen.findByText(/Connected · Local environment/)
    await openAddEnvironment(user)
    await user.type(screen.getByLabelText('Environment endpoint'), 'http://127.0.0.1:9')
    await user.type(screen.getByLabelText('Client token'), 'typed-token')
    await user.click(screen.getByRole('button', { name: 'Add environment' }))

    // Connecting drops the old client and remounts the page; the form survives it.
    await waitFor(() => expect(screen.queryByText(/Connected · Local environment/)).toBeNull())
    expect(await screen.findByLabelText('Environment endpoint')).toHaveValue('http://127.0.0.1:9')
    expect(screen.getByLabelText('Client token')).toHaveValue('typed-token')
  })

  it('merges a new address without asking when the connect brings its own token', async () => {
    const user = userEvent.setup()
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['http://127.0.0.1:43120'],
        credential: 'client-token',
      },
    ])
    mockBootstrap({
      'http://127.0.0.1:43120': { environmentId: 'env-local', label: 'Local environment' },
      'https://tunnel.example': { environmentId: 'env-local', label: 'Local environment' },
    })
    const sockets = trackSockets()

    renderWebApp('/settings', { createEnvironmentClient: sockets.create })
    await screen.findByText(/Connected · Local environment/)
    await openAddEnvironment(user)
    await user.type(screen.getByLabelText('Environment endpoint'), 'https://tunnel.example')
    await user.type(screen.getByLabelText('Client token'), 'new-token')
    await user.click(screen.getByRole('button', { name: 'Add environment' }))

    await waitFor(() =>
      expect(storedRegistry().environments[0]?.routes.map((route) => route.endpoint)).toEqual([
        'https://tunnel.example',
        'http://127.0.0.1:43120',
      ]),
    )
    // Still one environment, and the old token never went to the new address.
    expect(storedRegistry().environments).toHaveLength(1)
    expect(storedRegistry().environments[0]?.credential).toBe('new-token')
    await waitFor(() =>
      expect(sockets.dialled().at(-1)).toEqual({ url: TUNNEL_SOCKET, credential: 'new-token' }),
    )
    expect(sockets.dialled()).not.toContainEqual({
      url: TUNNEL_SOCKET,
      credential: 'client-token',
    })
    expect(screen.queryByRole('button', { name: 'Add route' })).not.toBeInTheDocument()
  })

  it('settles a connect on the answer to it, not on the last answer from that address', async () => {
    const user = userEvent.setup()
    let answered = 0
    seedRegistry([
      {
        environmentId: 'env-a',
        label: 'Lab A',
        endpoints: ['https://tunnel.example'],
        credential: 'token-a',
      },
    ])
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        // The address answered as A; it has since been handed to B, whose
        // answer is slow to arrive.
        const first = answered++ === 0
        if (!first) await gate
        return {
          ok: true,
          status: 200,
          json: async () => ({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: ['connection.heartbeat'],
            environmentId: first ? 'env-a' : 'env-b',
            label: first ? 'Lab A' : 'Lab B',
          }),
        }
      }),
    )

    renderWebApp('/settings')
    await screen.findByText(/Connected · Lab A/)
    await openAddEnvironment(user)
    await user.type(screen.getByLabelText('Environment endpoint'), 'https://tunnel.example')
    await user.type(screen.getByLabelText('Client token'), 'token-b')
    await user.click(screen.getByRole('button', { name: 'Add environment' }))
    await act(async () => {})

    // A's earlier answer says nothing about who has B's token.
    expect(storedRegistry().environments).toMatchObject([
      { environmentId: 'env-a', credential: 'token-a' },
    ])
    release()
    await waitFor(() =>
      expect(storedRegistry().environments).toMatchObject([
        { environmentId: 'env-a', credential: 'token-a' },
        { environmentId: 'env-b', credential: 'token-b' },
      ]),
    )
  })

  it('keeps a different environment ID at a new address as its own environment', async () => {
    const user = userEvent.setup()
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['http://127.0.0.1:43120'],
        credential: 'client-token',
      },
    ])
    mockBootstrap({
      'http://127.0.0.1:43120': { environmentId: 'env-local', label: 'Local environment' },
      'https://tunnel.example': { environmentId: 'env-lab', label: 'Lab' },
    })
    const sockets = trackSockets()

    renderWebApp('/settings', { createEnvironmentClient: sockets.create })
    await screen.findByText(/Connected · Local environment/)
    await openAddEnvironment(user)
    await user.type(screen.getByLabelText('Environment endpoint'), 'https://tunnel.example')
    await user.click(screen.getByRole('button', { name: 'Add environment' }))

    await waitFor(() => expect(currentEnvironment()).toBe('Lab'))
    expect(
      storedRegistry().environments.map((item) => [item.environmentId, item.credential]),
    ).toEqual([
      ['env-local', 'client-token'],
      ['env-lab', ''],
    ])
    // A second record, and the first one's token stays with the first one.
    expect(sockets.dialled().at(-1)).toEqual({ url: TUNNEL_SOCKET, credential: undefined })
  })

  it('sends no saved token to an address before it has answered, even offline', async () => {
    const user = userEvent.setup()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    // The tunnel is on record for env-local, but something else answers there now.
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['http://127.0.0.1:43120', 'https://tunnel.example'],
        credential: 'client-token',
      },
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const tunnel = String(input).startsWith('https://tunnel.example/')
        if (tunnel) await gate
        return {
          ok: true,
          status: 200,
          json: async () => ({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: ['connection.heartbeat'],
            environmentId: tunnel ? 'env-lab' : 'env-local',
            label: tunnel ? 'Lab' : 'Local environment',
          }),
        }
      }),
    )
    // Offline keeps the socket provider dialling whatever is selected.
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const sockets = trackSockets()

    renderWebApp('/settings', { createEnvironmentClient: sockets.create })
    await waitFor(() => expect(sockets.dialled()).toHaveLength(1))
    await openAddEnvironment(user)
    await user.type(await screen.findByLabelText('Environment endpoint'), 'https://tunnel.example')
    await user.click(screen.getByRole('button', { name: 'Add environment' }))
    await waitFor(() =>
      expect(JSON.stringify(vi.mocked(fetch).mock.calls)).toContain('tunnel.example'),
    )
    expect(sockets.dialled().map((socket) => socket.url)).not.toContain(TUNNEL_SOCKET)

    release()
    await waitFor(() => expect(storedRegistry().selectedId).toBe('env-lab'))
    await waitFor(() =>
      expect(sockets.dialled().at(-1)).toEqual({ url: TUNNEL_SOCKET, credential: undefined }),
    )
    expect(sockets.dialled()).not.toContainEqual({
      url: TUNNEL_SOCKET,
      credential: 'client-token',
    })
  })

  it('opens no socket on a saved route until it has answered, even offline', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['https://tunnel.example'],
        credential: 'client-token',
      },
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await gate
        return {
          ok: true,
          status: 200,
          json: async () => ({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: ['connection.heartbeat'],
            environmentId: 'env-local',
            label: 'Local environment',
          }),
        }
      }),
    )
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const sockets = trackSockets()

    renderWebApp('/settings', { createEnvironmentClient: sockets.create })
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled())
    // Offline is not an answer: the tunnel may have been handed to someone else.
    expect(sockets.dialled()).toEqual([])

    release()
    await waitFor(() =>
      expect(sockets.dialled()).toEqual([{ url: TUNNEL_SOCKET, credential: 'client-token' }]),
    )
  })

  it('keeps the live client when the route in use is entered again while offline', async () => {
    const user = userEvent.setup()
    let answered = 0
    const gate = new Promise<void>(() => {})
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['https://tunnel.example'],
        credential: 'client-token',
      },
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        // The first answer arrives; every later one is lost to the network.
        if (answered++ > 0) await gate
        return {
          ok: true,
          status: 200,
          json: async () => ({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: ['connection.heartbeat'],
            environmentId: 'env-local',
            label: 'Local environment',
          }),
        }
      }),
    )
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    const sockets = trackSockets()

    renderWebApp('/settings', { createEnvironmentClient: sockets.create })
    await screen.findByText(/Connected · Local environment/)
    expect(sockets.clients()).toHaveLength(1)

    online.mockReturnValue(false)
    act(() => void window.dispatchEvent(new Event('offline')))
    await openAddEnvironment(user)
    await user.type(screen.getByLabelText('Environment endpoint'), 'https://tunnel.example')
    await user.click(screen.getByRole('button', { name: 'Add environment' }))
    await act(async () => {})

    // Same environment, same route, same token: the session it holds stays.
    expect(sockets.clients()).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'New agent' })).toBeInTheDocument()
  })

  it('keeps a connected socket when asking bootstrap again fails', async () => {
    let answered = 0
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['https://tunnel.example'],
        credential: 'client-token',
      },
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        // The first answer arrives; the tunnel fails every later one.
        if (answered++ > 0) throw new Error('tunnel hiccup')
        return {
          ok: true,
          status: 200,
          json: async () => ({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: ['connection.heartbeat'],
            environmentId: 'env-local',
            label: 'Local environment',
          }),
        }
      }),
    )
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    const sockets = trackSockets()

    renderWebApp('/settings', { createEnvironmentClient: sockets.create })
    await screen.findByText(/Connected · Local environment/)

    // Returning from offline asks bootstrap again, and that answer fails.
    online.mockReturnValue(false)
    act(() => void window.dispatchEvent(new Event('offline')))
    online.mockReturnValue(true)
    act(() => void window.dispatchEvent(new Event('online')))
    await waitFor(() => expect(answered).toBeGreaterThan(1))
    await act(async () => {})

    // The socket is still connected, which outweighs a failed bootstrap: same
    // client, no redial, no banner, the page stays.
    expect(sockets.clients()).toHaveLength(1)
    expect(sockets.dialled()).toHaveLength(1)
    expect(screen.queryByText(/Can't reach/)).not.toBeInTheDocument()
    expect(screen.getByText(/Connected · Local environment/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New agent' })).toBeInTheDocument()
  })

  it('keeps the client and the page through a drop that no route answers', async () => {
    let answered = 0
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['https://tunnel.example'],
        credential: 'client-token',
      },
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (answered++ > 0) throw new Error('environment down')
        return {
          ok: true,
          status: 200,
          json: async () => ({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: ['connection.heartbeat'],
            environmentId: 'env-local',
            label: 'Local environment',
          }),
        }
      }),
    )
    const sockets = trackSockets()

    renderWebApp('/', { createEnvironmentClient: sockets.create })
    await screen.findByRole('button', { name: 'New agent' })
    const [client] = sockets.clients()

    act(() =>
      client!.setConnection({
        phase: 'reconnecting',
        hasConnected: true,
        failure: { code: 'unavailable', message: 'The environment closed the connection.' },
      }),
    )
    // No route answers: the strip says so, while the client keeps redialling
    // on its own and the page stays mounted under it.
    expect(await screen.findByText("Can't reach Local environment")).toBeInTheDocument()
    expect(sockets.clients()).toEqual([client])
    expect(screen.getByRole('button', { name: 'New agent' })).toBeInTheDocument()

    act(() => client!.setConnection({ phase: 'connected', failure: null }))
    await waitFor(() =>
      expect(screen.queryByText("Can't reach Local environment")).not.toBeInTheDocument(),
    )
    expect(sockets.clients()).toEqual([client])
    expect(sockets.dialled()).toHaveLength(1)
  })

  it('does not read a route as connected after its socket is gone', async () => {
    const user = userEvent.setup()
    let answeredA = 0
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['https://a.example', 'https://b.example'],
        credential: 'client-token',
      },
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        // Route A answers once, then goes down; route B never answers.
        if (!String(input).startsWith('https://a.example/') || answeredA++ > 0) {
          throw new Error('no answer')
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: ['connection.heartbeat'],
            environmentId: 'env-local',
            label: 'Local environment',
          }),
        }
      }),
    )
    const sockets = trackSockets()

    renderWebApp('/settings', { createEnvironmentClient: sockets.create })
    await screen.findByText(/Connected · Local environment/)
    await user.click(await screen.findByRole('button', { name: 'Use https://b.example' }))
    await waitFor(() => expect(sockets.clients()).toHaveLength(0))
    await user.click(await screen.findByRole('button', { name: 'Use https://a.example' }))

    // A's old socket said it was connected, but that socket is gone and A no
    // longer answers: nothing may read as connected, and nothing is dialled.
    expect((await screen.findAllByText("Can't reach Local environment")).length).toBeGreaterThan(0)
    expect(screen.queryByText(/Connected · Local environment/)).not.toBeInTheDocument()
    expect(sockets.dialled()).toHaveLength(1)
  })

  it('renames a connected environment from Settings, everywhere at once', async () => {
    const user = userEvent.setup()
    seedRegistry([{ environmentId: 'env-local', endpoints: ['http://127.0.0.1:43120'] }])
    mockBootstrap({})
    renderWebApp('/settings')
    await screen.findByText(/Connected · Local environment/)

    const rename = await screen.findByRole('button', { name: 'Rename Local environment' })
    await user.click(rename)
    const field = screen.getByRole('textbox', { name: 'Environment name' })
    // The server's own name, ready to edit.
    expect(field).toHaveValue('Local environment')
    await user.clear(field)
    await user.type(field, 'Laptop (WSL){Enter}')

    await screen.findByText(/Connected · Laptop \(WSL\)/)
    expect(
      within(screen.getByRole('list', { name: 'Saved environments' })).getByText('Laptop (WSL)'),
    ).toBeInTheDocument()
    expect(storedRegistry().environments[0]?.label).toBe('Laptop (WSL)')
    // Back on the button that opened the field.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Rename Laptop (WSL)' })).toHaveFocus(),
    )
  })

  it('says why a device without admin cannot rename the environment', async () => {
    const user = userEvent.setup()
    seedRegistry([{ environmentId: 'env-local', endpoints: ['http://127.0.0.1:43120'] }])
    mockBootstrap({})
    renderWebApp('/settings', {
      createEnvironmentClient: (options) =>
        idleUntilDialled(
          createMockEnvironmentClient({
            seed: {
              environment: {
                environmentId: options.environmentId ?? 'env-local',
                name: 'Local environment',
              },
              authorizedClients: [
                {
                  clientId: 'client-phone',
                  label: 'Phone',
                  kind: 'paired',
                  capabilities: ['read', 'operate', 'agent'],
                  createdAt: '2026-01-01T00:00:00.000Z',
                  lastSeenAt: null,
                  expiresAt: '2027-01-01T00:00:00.000Z',
                  connected: true,
                },
              ],
            },
          }),
        ),
    })
    await user.click(await screen.findByRole('button', { name: 'Rename Local environment' }))
    const field = screen.getByRole('textbox', { name: 'Environment name' })
    await user.clear(field)
    await user.type(field, 'Mine{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This device needs admin access to rename the environment.',
    )
    expect(storedRegistry().environments[0]?.label).toBe('Local environment')
  })

  it('switches route only when asked, keeping the environment, its token and the other route', async () => {
    const user = userEvent.setup()
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['http://127.0.0.1:43120', 'https://tunnel.example'],
        credential: 'client-token',
      },
    ])
    mockBootstrap({
      'http://127.0.0.1:43120': { environmentId: 'env-local' },
      'https://tunnel.example': { environmentId: 'env-local' },
    })

    renderWebApp('/settings')
    await screen.findByText(/Connected · Local environment/)
    await user.click(await screen.findByRole('button', { name: 'Use https://tunnel.example' }))

    await waitFor(() =>
      expect(storedRegistry().environments[0]?.routes.map((route) => route.endpoint)).toEqual([
        'https://tunnel.example',
        'http://127.0.0.1:43120',
      ]),
    )
    expect(storedRegistry()).toMatchObject({
      selectedId: 'env-local',
      environments: [{ environmentId: 'env-local', credential: 'client-token' }],
    })
    expect(storedRegistry().environments).toHaveLength(1)
    expect(
      await screen.findByRole('button', { name: 'Use http://127.0.0.1:43120' }),
    ).toBeInTheDocument()
  })

  it('shows which saved routes answer and forgets one on request', async () => {
    const user = userEvent.setup()
    seedRegistry([
      {
        environmentId: 'env-local',
        endpoints: ['http://127.0.0.1:43120', 'https://tunnel.example'],
      },
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).startsWith('https://tunnel.example/'))
          throw new TypeError('Failed to fetch')
        return {
          ok: true,
          status: 200,
          json: async () => ({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: ['connection.heartbeat'],
            environmentId: 'env-local',
            label: 'Local environment',
          }),
        }
      }),
    )

    renderWebApp('/settings')
    await screen.findByText(/Connected · Local environment/)
    const routes = () => within(screen.getByRole('list', { name: 'Routes to Local environment' }))
    // The tunnel is checked because the list is on screen; it is not in use.
    // Only its row is read: the route in use reports on its own socket.
    const tunnelRow = () =>
      routes()
        .getAllByRole('listitem')
        .find((row) => row.textContent?.includes('https://tunnel.example'))!
    await waitFor(() => expect(within(tunnelRow()).getByText('Unavailable')).toBeInTheDocument())
    expect(storedRegistry().environments[0]?.routes[1]).toMatchObject({
      endpoint: 'https://tunnel.example',
      health: { status: 'unreachable' },
    })
    // A failing route is reported, never swapped: localhost is still the one in use.
    expect(storedRegistry().environments[0]?.routes[0]?.endpoint).toBe('http://127.0.0.1:43120')

    await user.click(routes().getByRole('button', { name: 'Forget https://tunnel.example' }))
    expect(storedRegistry().environments[0]?.routes.map((route) => route.endpoint)).toEqual([
      'http://127.0.0.1:43120',
    ])
    // The last route cannot be forgotten; removing the environment is the way out.
    expect(routes().queryByRole('button', { name: /^Forget/ })).not.toBeInTheDocument()
  })

  it('selects and removes saved environments without wiping the other records', async () => {
    const user = userEvent.setup()
    seedRegistry(
      [
        {
          environmentId: 'env-a',
          label: 'Home',
          endpoints: ['http://127.0.0.1:43120'],
        },
        {
          environmentId: 'env-b',
          label: 'Lab',
          endpoints: ['http://127.0.0.1:43121'],
        },
      ],
      'env-a',
    )
    mockBootstrap({
      'http://127.0.0.1:43120': { environmentId: 'env-a', label: 'Home' },
      'http://127.0.0.1:43121': { environmentId: 'env-b', label: 'Lab' },
    })

    renderWebApp('/settings')
    await screen.findByText(/Connected · Home/)
    await waitFor(() => expect(currentEnvironment()).toBe('Home'))
    await user.click(screen.getByRole('button', { name: 'Connect to Lab' }))
    // The shell remounts its content while the client is swapped, so re-query.
    await screen.findByText(/Connected · Lab/)
    await waitFor(() => expect(currentEnvironment()).toBe('Lab'))
    expect(storedRegistry().selectedId).toBe('env-b')

    await screen.findByText(/Connected · Lab/)
    await user.click(screen.getByRole('button', { name: 'Remove Home' }))
    expect(screen.queryByRole('listitem', { name: 'Home' })).not.toBeInTheDocument()
    expect(currentEnvironment()).toBe('Lab')
    expect(storedRegistry().environments.map((item) => item.environmentId)).toEqual(['env-b'])
  })

  it('keeps saved environments when changing the selection', async () => {
    const user = userEvent.setup()
    seedRegistry([
      { environmentId: 'env-local', endpoints: ['http://127.0.0.1:43120'] },
      { environmentId: 'env-other', label: 'Other', endpoints: ['http://127.0.0.1:43121'] },
    ])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 403,
        json: async () => ({ error: { code: 'auth', message: 'Origin is not allowed.' } }),
      })),
    )

    renderWebApp('/')
    // /bootstrap takes no token, so a refusal there is the route's, not the token's:
    // it waits it out in the reconnect strip, with the refusal as its cause.
    const refused = await screen.findByText(/^127\.0\.0\.1:43120 refused this page's address/)
    expect(refused.closest('[role="status"]')).toHaveTextContent("Can't reach Local environment")
    await user.click(screen.getByRole('button', { name: 'Switch environment' }))
    expect(
      await screen.findByRole('heading', { name: 'Select an environment' }),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Connect to a saved environment, or add one by its URL.'),
    ).toBeInTheDocument()
    expect(storedRegistry().environments).toHaveLength(2)
    expect(storedRegistry().selectedId).toBeNull()
  })

  it('offers no other environment while the only one saved is out of reach', async () => {
    seedRegistry([{ environmentId: 'env-local', endpoints: ['http://127.0.0.1:43120'] }])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 403,
        json: async () => ({ error: { code: 'auth', message: 'Origin is not allowed.' } }),
      })),
    )

    const user = userEvent.setup()
    const { router } = renderWebApp('/')
    const refused = await screen.findByText(/^127\.0\.0\.1:43120 refused this page's address/)
    const strip = refused.closest('[role="status"]') as HTMLElement
    expect(strip).toHaveTextContent("Can't reach Local environment")
    expect(within(strip).getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Switch environment' })).not.toBeInTheDocument()
    // Waiting won't get past a refusal, so its settings are a press away.
    await user.click(within(strip).getByRole('button', { name: 'Settings' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/settings'))
    expect(router.state.location.search).toMatchObject({ tab: 'environments' })
  })

  it('names the only saved environment on the connect screen', async () => {
    seedRegistry([{ environmentId: 'env-local', endpoints: ['http://127.0.0.1:43120'] }], null)
    mockBootstrap({
      'http://127.0.0.1:43120': { environmentId: 'env-local', label: 'Local environment' },
    })

    renderWebApp('/')
    expect(
      await screen.findByRole('heading', { name: 'Connect to Local environment' }),
    ).toBeInTheDocument()
    expect(screen.getByText('Or connect with a URL and token below.')).toBeInTheDocument()
    expect(screen.queryByText('Select an environment')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Connect to Local environment' })).toBeInTheDocument()
  })

  it('starts the page over when the environment changes', async () => {
    const user = userEvent.setup()
    seedRegistry([
      { environmentId: 'env-local', endpoints: ['http://127.0.0.1:43120'] },
      { environmentId: 'env-other', label: 'Other', endpoints: ['http://127.0.0.1:43121'] },
    ])
    mockBootstrap({
      'http://127.0.0.1:43120': { environmentId: 'env-local', label: 'Local environment' },
      'http://127.0.0.1:43121': { environmentId: 'env-other', label: 'Other' },
    })

    renderWebApp('/settings')
    await screen.findByText(/Connected · Local environment/)
    const sidebar = await screen.findByRole('button', { name: 'New agent' })
    const page = screen.getByRole('main')

    await user.click(
      await screen.findByRole('button', { name: /^(Use http:\/\/127\.0\.0\.1:43121|Connect to Other)$/ }),
    )

    await screen.findByText(/Connected · Other/)
    // What the page held was the other environment's: drafts, launches, picks.
    expect(page).not.toBeInTheDocument()
    // The sidebar lists every environment, so it has nothing to start over.
    expect(sidebar).toBeInTheDocument()
  })

  it('does not restore a removed environment from an in-flight add', async () => {
    const user = userEvent.setup()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    seedRegistry([{ environmentId: 'env-local', endpoints: ['http://127.0.0.1:43120'] }])
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('43121')) await gate
        return {
          ok: true,
          status: 200,
          json: async () => ({
            protocolVersion: PROTOCOL_VERSION,
            environmentId: 'env-local',
            capabilities: [],
            label: 'Local environment',
          }),
        }
      }),
    )

    renderWebApp('/settings')
    await screen.findByText(/Connected · Local environment/)
    await waitFor(() => expect(currentEnvironment()).toBe('Local environment'))
    await openAddEnvironment(user)
    await user.type(screen.getByLabelText('Environment endpoint'), 'http://127.0.0.1:43121')
    await user.click(screen.getByRole('button', { name: 'Add environment' }))
    await user.click(screen.getByRole('button', { name: 'Remove Local environment' }))
    expect(storedRegistry().environments).toEqual([])
    release()
    await waitFor(() => {
      expect(storedRegistry().environments).toEqual([])
    })
  })

  it('renders the shared sidebar after a stored environment is ready', async () => {
    seedRegistry([{ environmentId: 'env-local', endpoints: ['http://127.0.0.1:43120'] }])
    mockBootstrap({
      'http://127.0.0.1:43120': { environmentId: 'env-local', label: 'Local environment' },
    })

    renderWebApp('/')

    expect(await screen.findByRole('button', { name: 'New agent' })).toBeInTheDocument()
    expect(screen.getByText('No projects yet')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Settings' })).toBeInTheDocument()
  })

  it('shows an in-shell unreachable banner instead of replacing the session', async () => {
    seedRegistry([{ environmentId: 'env-local', endpoints: ['http://127.0.0.1:43120'] }])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down')
      }),
    )

    renderWebApp('/')
    // Nothing answers on this device's own address: the server is not running.
    const cause = await screen.findByText('Nothing answers at 127.0.0.1:43120 on this device')
    const strip = cause.closest('[role="status"]')
    expect(strip).toHaveTextContent("Can't reach Local environment")
    expect(strip).toHaveTextContent('Trying to reconnect…')
    expect(
      screen.getByText('Connect to an environment to see your sessions here.'),
    ).toBeInTheDocument()
  })

  it('shows the not-found surface for unknown paths once connected', async () => {
    seedRegistry([{ environmentId: 'env-local', endpoints: ['http://127.0.0.1:43120'] }])
    mockBootstrap({
      'http://127.0.0.1:43120': { environmentId: 'env-local' },
    })

    renderWebApp('/missing')
    await screen.findAllByRole('button', { name: /new agent/i })
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument(),
    )
  })
})
