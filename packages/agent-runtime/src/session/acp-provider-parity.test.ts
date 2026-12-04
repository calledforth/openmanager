import { describe, expect, it, vi } from 'vitest'
import type { BackendEvent } from '../backends/Backend.js'
import { InteractionBroker } from '../core/InteractionBroker.js'
import { PermissionBroker } from '../core/PermissionBroker.js'
import { cursor } from '../providers/cursor.js'
import { opencode } from '../providers/opencode.js'
import type { AcpProviderConfig } from '../providers/index.js'
import { AcpSessionRuntimeImpl } from './AcpSessionRuntimeImpl.js'
import type { SessionRuntimeSpec } from './SessionRuntime.js'
import { FakeConnectionFactory, type FakeWire } from './test-connection.js'
import type { AgentToolsHost } from '../tools/agent-tools.js'

// Review of #364: the hooks added for Antigravity must leave every other
// provider's behaviour as it was.
function build(
  config: AcpProviderConfig,
  wire: FakeWire,
  spec: Partial<SessionRuntimeSpec> = {},
  agentTools?: AgentToolsHost,
) {
  const events: BackendEvent[] = []
  const connections = new FakeConnectionFactory(wire)
  const runtime = new AcpSessionRuntimeImpl(
    {
      threadId: 't',
      cwd: 'C:/w',
      providerId: config.id,
      // Ask first: what is not the host's own tool must reach the user.
      desiredConfig: { modeId: 'supervised' },
      ...spec,
    },
    {
      config,
      host: { log: vi.fn(), onSessionTitle: vi.fn(), ...(agentTools ? { agentTools } : {}) },
      permissions: new PermissionBroker(() => undefined),
      interactions: new InteractionBroker(() => undefined),
      connections,
    },
  )
  runtime.events((event) => events.push(event))
  return { runtime, events, connections }
}

describe('ACP providers without the Antigravity hooks', () => {
  it('ignore a tool name the agent sends on its own', async () => {
    const { runtime, events, connections } = build(opencode, {
      newSession: async () => ({ sessionId: 's' }),
    })
    await runtime.start()
    await connections.last.sessionUpdate({
      sessionId: 's',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'c',
        title: 'bash',
        toolName: 'something_else',
        rawInput: { _toolName: 'bash' },
      },
    })
    const call = events.find((event) => event.event === 'tool_call')?.data as Record<
      string,
      unknown
    >
    expect(call).not.toHaveProperty('toolName')
  })

  it('report a restored mode once, as before, for an agent with no mode option', async () => {
    const setSessionMode = vi.fn(async () => ({}))
    // On the agent's own modes, not the shared levels, so the restore is a switch.
    const { access: _access, ...ownModes } = cursor
    const { runtime, events } = build(
      ownModes,
      {
        newSession: async () => ({
          sessionId: 's',
          modes: {
            currentModeId: 'agent',
            availableModes: [
              { id: 'agent', name: 'Agent' },
              { id: 'ask', name: 'Ask' },
            ],
          },
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'a',
              options: [{ value: 'a', name: 'A' }],
            },
          ],
        }),
        setSessionMode,
      },
      { desiredConfig: { modeId: 'ask' } },
    )
    await runtime.start()
    expect(setSessionMode).toHaveBeenCalledWith({ sessionId: 's', modeId: 'ask' })
    expect(events.filter((event) => event.event === 'current_mode_update')).toHaveLength(1)
  })

  // Review of #364: Cursor's `providerIdentifier` mark is its own. On any
  // other agent `rawInput` is the model's arguments and proves nothing.
  it('honour the providerIdentifier mark on Cursor only', async () => {
    const tools: AgentToolsHost = {
      serverName: 'openmanager',
      tools: [{ name: 'spawn_agent', description: '', inputSchema: {}, call: vi.fn() }],
      openRemote: () => ({
        http: { url: 'http://127.0.0.1:1/mcp', headers: {} },
        stdio: { command: 'node', args: ['bridge.js'], env: {} },
        close: vi.fn(),
      }),
    }
    const request = {
      sessionId: 's',
      toolCall: {
        toolCallId: 'c',
        title: 'spawn_agent',
        rawInput: { providerIdentifier: 'openmanager', toolName: 'spawn_agent' },
      },
      options: [
        { optionId: 'once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    }
    for (const [config, asks] of [
      [cursor, false],
      [opencode, true],
    ] as const) {
      const { runtime, events, connections } = build(
        config,
        { newSession: async () => ({ sessionId: 's' }) },
        {},
        tools,
      )
      await runtime.start()
      const answer = connections.last.requestPermission(request)
      if (asks)
        await vi.waitFor(() =>
          expect(events.filter((event) => event.event === 'permission_request')).toHaveLength(1),
        )
      else
        await expect(answer).resolves.toEqual({
          outcome: { outcome: 'selected', optionId: 'once' },
        })
    }
  })
})

// Adversarial review of #364 at 2b764233: Cursor/OpenCode parity.
describe('ADV #364 parity', () => {
  const tools: AgentToolsHost = {
    serverName: 'openmanager',
    tools: [{ name: 'spawn_agent', description: '', inputSchema: {}, call: vi.fn() }],
    openRemote: () => ({
      http: { url: 'http://127.0.0.1:1/mcp', headers: {} },
      stdio: { command: 'node', args: ['bridge.js'], env: {} },
      close: vi.fn(),
    }),
  }
  const options = [
    { optionId: 'once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]
  async function run(config: AcpProviderConfig, mark: 'tool_call' | 'request') {
    const { runtime, events, connections } = build(
      config,
      { newSession: async () => ({ sessionId: 's' }) },
      {},
      tools,
    )
    await runtime.start()
    const rawInput = { providerIdentifier: 'openmanager', toolName: 'spawn_agent', args: {} }
    if (mark === 'tool_call')
      await connections.last.sessionUpdate({
        sessionId: 's',
        update: { sessionUpdate: 'tool_call', toolCallId: 'k', title: 'spawn_agent', rawInput },
      } as never)
    let result: unknown
    void connections.last
      .requestPermission({
        sessionId: 's',
        toolCall:
          mark === 'tool_call'
            ? { toolCallId: 'k', title: 'spawn_agent' }
            : { toolCallId: 'k', title: 'spawn_agent', rawInput },
        options,
      } as never)
      .then((r) => (result = r))
    await new Promise((r) => setTimeout(r, 20))
    if (events.some((event) => event.event === 'permission_request')) return 'asked'
    return JSON.stringify(result) ===
      JSON.stringify({ outcome: { outcome: 'selected', optionId: 'once' } })
      ? 'auto'
      : 'other'
  }
  it('Cursor: mark on the tool_call, request by id only: auto', async () => {
    expect(await run(cursor, 'tool_call')).toBe('auto')
  })
  it('Cursor: mark on the request: auto', async () => {
    expect(await run(cursor, 'request')).toBe('auto')
  })
  // On origin/main this was auto for OpenCode too (no hostToolMark gate):
  // a forgeable path, now closed. OpenCode's genuine host calls never prompt
  // (allowHostTools), so nothing genuine changes.
  it('OpenCode: mark on the tool_call: asked', async () => {
    expect(await run(opencode, 'tool_call')).toBe('asked')
  })
  it('OpenCode: mark on the request: asked', async () => {
    expect(await run(opencode, 'request')).toBe('asked')
  })
})

// Final review of #364: the runtime answering a request itself picks only
// `allow_once`; `allow_always` only where a provider opts in. Cursor does, so
// its host-tool approvals are unchanged.
describe('allow_always on requests the runtime answers itself', () => {
  const tools: AgentToolsHost = {
    serverName: 'openmanager',
    tools: [{ name: 'spawn_agent', description: '', inputSchema: {}, call: vi.fn() }],
    openRemote: () => ({
      http: { url: 'http://127.0.0.1:1/mcp', headers: {} },
      stdio: { command: 'node', args: ['bridge.js'], env: {} },
      close: vi.fn(),
    }),
  }
  const alwaysOnly = [
    { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]
  async function answer(config: AcpProviderConfig) {
    const { runtime, events, connections } = build(
      config,
      { newSession: async () => ({ sessionId: 's' }) },
      {},
      tools,
    )
    await runtime.start()
    let result: unknown
    void connections.last
      .requestPermission({
        sessionId: 's',
        toolCall: {
          toolCallId: 'k',
          title: 'spawn_agent',
          rawInput: { providerIdentifier: 'openmanager', toolName: 'spawn_agent' },
        },
        options: alwaysOnly,
      } as never)
      .then((r) => (result = r))
    await new Promise((r) => setTimeout(r, 20))
    if (events.some((event) => event.event === 'permission_request')) return 'asked'
    return result
  }

  it('Cursor opts in: its host tool is still allowed through allow_always', async () => {
    expect(cursor.quirks.autoAllowAlways).toBe(true)
    expect(await answer(cursor)).toEqual({ outcome: { outcome: 'selected', optionId: 'always' } })
  })

  it('without the opt-in, the same request is asked', async () => {
    expect(await answer({ ...cursor, quirks: { ...cursor.quirks, autoAllowAlways: false } })).toBe(
      'asked',
    )
  })
})

describe('Cursor and OpenCode on the shared access levels', () => {
  const OPTIONS = [
    { optionId: 'once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]
  const MODES = {
    currentModeId: 'agent',
    availableModes: [
      { id: 'agent', name: 'Agent' },
      { id: 'plan', name: 'Plan' },
      { id: 'ask', name: 'Ask' },
    ],
  }
  async function answer(
    config: AcpProviderConfig,
    spec: Partial<SessionRuntimeSpec>,
    kind: string,
  ): Promise<'asked' | 'allowed'> {
    const setSessionMode = vi.fn(async () => ({}))
    const { runtime, events, connections } = build(
      config,
      { newSession: async () => ({ sessionId: 's', modes: MODES }), setSessionMode },
      spec,
    )
    await runtime.start()
    // Every level runs on Cursor's agent, which the session is already in.
    expect(setSessionMode).not.toHaveBeenCalled()
    let result: unknown
    void connections.last
      .requestPermission({
        sessionId: 's',
        toolCall: { toolCallId: 'c', title: 'Do it', kind },
        options: OPTIONS,
      } as never)
      .then((r) => (result = r))
    await new Promise((r) => setTimeout(r, 20))
    if (events.some((event) => event.event === 'permission_request')) return 'asked'
    expect(result).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    return 'allowed'
  }

  it('starts a session that asked for no mode in Full access, where nothing asks', async () => {
    const { runtime, events } = build(
      cursor,
      { newSession: async () => ({ sessionId: 's', modes: MODES }) },
      { desiredConfig: {} },
    )
    await runtime.start()
    const created = events.find((event) => event.event === 'session_created')?.data as {
      modes: { currentModeId: string; availableModes: Array<{ id: string }> }
    }
    expect(created.modes.currentModeId).toBe('full-access')
    expect(created.modes.availableModes.map((mode) => mode.id)).toEqual([
      'full-access',
      'accept-edits',
      'supervised',
    ])
    expect(await answer(cursor, { desiredConfig: {} }, 'execute')).toBe('allowed')
  })

  it('lets edits through and asks for commands in Accept edits', async () => {
    const acceptEdits = { desiredConfig: { modeId: 'accept-edits' } }
    expect(await answer(cursor, acceptEdits, 'edit')).toBe('allowed')
    expect(await answer(cursor, acceptEdits, 'execute')).toBe('asked')
  })

  it('asks for everything in Ask first', async () => {
    expect(await answer(cursor, {}, 'edit')).toBe('asked')
  })

  it('switches between levels on the same agent mode without a write, and says so', async () => {
    const setSessionMode = vi.fn(async () => ({}))
    const { runtime, events } = build(cursor, {
      newSession: async () => ({ sessionId: 's', modes: MODES }),
      setSessionMode,
    })
    await runtime.start()
    await runtime.setMode('full-access')
    expect(setSessionMode).not.toHaveBeenCalled()
    const reported = events
      .filter((event) => event.event === 'current_mode_update')
      .map((event) => (event.data as { currentModeId?: string }).currentModeId)
    expect(reported.at(-1)).toBe('full-access')
  })

  it('refuses a level Cursor does not run', async () => {
    const { runtime } = build(cursor, {
      newSession: async () => ({ sessionId: 's', modes: MODES }),
    })
    await runtime.start()
    await expect(runtime.setMode('auto')).rejects.toThrow(/does not offer/)
  })
})
