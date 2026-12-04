import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendEvent } from '../../backends/Backend.js'
import { InteractionBroker } from '../../core/InteractionBroker.js'
import { PermissionBroker } from '../../core/PermissionBroker.js'
import { AcpSessionRuntimeImpl } from '../../session/AcpSessionRuntimeImpl.js'
import {
  FakeConnectionFactory,
  type FakeAcpConnection,
  type FakeWire,
} from '../../session/test-connection.js'
import { isSpawnAgentCall, type AgentToolsHost } from '../../tools/agent-tools.js'
import type { AcpProviderConfig, AcpSessionAdapter, AcpTurnOutcome } from '../index.js'
import {
  ANTIGRAVITY_APP_DATA_DIR,
  antigravity,
  antigravityProfilePaths,
  antigravitySessionAdapter,
} from './index.js'

/**
 * Antigravity's own subagents end to end through the ACP runtime, against a
 * fake agent that writes agy 1.5's records into the profile the way the CLI
 * does (docs/decisions/antigravity.md, Subagents), and the host's spawn tools
 * reached through agy's MCP naming.
 */

const SESSION = 'session-1'
const CHILD = 'a357bf2720914589dd1ec49f7a816115'

let stateDir: string
let home: string
let cwd: string

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'om-agy-sub-state-'))
  home = mkdtempSync(join(tmpdir(), 'om-agy-sub-home-'))
  cwd = mkdtempSync(join(tmpdir(), 'om-agy-sub-cwd-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('ACP_ANTIGRAVITY_BIN', 'agy-under-test')
})

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of [stateDir, home, cwd]) rmSync(dir, { recursive: true, force: true })
})

/** The fast-polling session adapter, otherwise the provider as it ships. */
const config: AcpProviderConfig = {
  ...antigravity,
  session: (context) => antigravitySessionAdapter(context, { childWatch: { intervalMs: 5 } }),
}

const brain = (...segments: string[]) =>
  join(antigravityProfilePaths(stateDir).geminiDir, ANTIGRAVITY_APP_DATA_DIR, 'brain', ...segments)
function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}
function transcript(lines: readonly unknown[]) {
  const path = brain(CHILD, '.system_generated', 'logs', 'transcript.jsonl')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
}
/** agy started the child for call `callId`. */
function childStarted(callId: string) {
  writeJson(brain(SESSION, '.system_generated', 'subagents', `${CHILD}.json`), {
    conversationId: CHILD,
    subagentDescriptor: { typeName: 'research', role: 'Reader' },
    state: 'SUBAGENT_STATE_ALIVE',
  })
  writeJson(brain(CHILD, '.system_generated', 'messages', 'launch.json'), {
    sender: SESSION,
    content: 'Read README.md',
    sourceMetadata: {
      tool: { conversationId: SESSION, toolCall: { id: callId, name: 'invoke_subagent' } },
    },
  })
}
function childReported(content: string) {
  writeJson(brain(SESSION, '.system_generated', 'messages', 'report.json'), {
    sender: CHILD,
    content,
  })
}

const INVOKE = {
  sessionUpdate: 'tool_call',
  toolCallId: 'call_1',
  title: 'Run invoke_subagent',
  kind: 'other',
  status: 'completed',
  rawInput: { TypeName: 'research', Role: 'Reader', Prompt: 'Read README.md' },
}

function build(
  wire: FakeWire = {},
  agentTools?: AgentToolsHost,
  options: {
    /** Rewrite the adapter each process gets (to watch or hold its hooks). */
    adapt?: (adapter: AcpSessionAdapter) => AcpSessionAdapter
    awaitPromptMs?: number
    /** The mode the session asks for; none unless a test says. */
    modeId?: string
  } = {},
) {
  const events: BackendEvent[] = []
  let endPrompt: (stopReason: string) => void = () => undefined
  const connections = new FakeConnectionFactory({
    initialize: async () => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
      authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
    }),
    authenticate: async () => ({}),
    newSession: async () => ({ sessionId: SESSION }),
    prompt: () =>
      new Promise((resolve) => {
        endPrompt = (stopReason) => resolve({ stopReason })
      }),
    cancel: async () => {
      endPrompt('cancelled')
      return {}
    },
    ...wire,
  })
  const runtime = new AcpSessionRuntimeImpl(
    {
      threadId: 'thread-1',
      workspaceId: 'ws',
      cwd,
      providerId: 'antigravity',
      ...(options.modeId ? { desiredConfig: { modeId: options.modeId } } : {}),
    },
    {
      config: {
        ...config,
        ...(options.adapt
          ? {
              session: (context: Parameters<NonNullable<AcpProviderConfig['session']>>[0]) =>
                options.adapt!(config.session!(context)),
            }
          : {}),
        ...(options.awaitPromptMs !== undefined
          ? { cancel: { awaitPromptMs: options.awaitPromptMs } }
          : {}),
      },
      host: {
        log: vi.fn(),
        onSessionTitle: vi.fn(),
        stateDir,
        ...(agentTools ? { agentTools } : {}),
      },
      permissions: new PermissionBroker(() => undefined),
      interactions: new InteractionBroker(() => undefined),
      connections,
    },
  )
  runtime.events((event) => events.push(event))
  const agent = () => connections.last as FakeAcpConnection
  const prompt = () =>
    runtime.prompt({ prompt: { text: 'go', blocks: [{ type: 'text', text: 'go' }] } })
  return { runtime, events, agent, prompt, end: (reason = 'end_turn') => endPrompt(reason) }
}

const named = (events: BackendEvent[], name: string) =>
  events.filter((event) => event.event === name)
const subtaskUpdates = (events: BackendEvent[]) =>
  named(events, 'subtask_update').map((event) => event.data as Record<string, unknown>)

describe('Antigravity native subagents through the runtime', () => {
  it('reports the launch, routes the child work to it, and settles it with its answer', async () => {
    const { runtime, events, agent, prompt, end } = build()
    await runtime.start()
    const turn = prompt()
    await vi.waitFor(() => expect(named(events, 'prompt_started')).toHaveLength(1))
    await agent().sessionUpdate({ sessionId: SESSION, update: INVOKE })
    // The launch call is the card, never a tool row of the parent.
    expect(named(events, 'tool_call')).toHaveLength(0)
    expect(subtaskUpdates(events)[0]).toMatchObject({
      taskId: 'call_1',
      status: 'running',
      title: 'Reader',
      prompt: 'Read README.md',
      subagentType: 'research',
      stoppable: false,
      promptable: false,
    })

    childStarted('call_1')
    transcript([
      { step_index: 0, type: 'SYSTEM_MESSAGE', content: 'launch' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        thinking: 'Looking.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"cat README.md"' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'marker 4242' },
      { step_index: 3, type: 'PLANNER_RESPONSE', content: 'The marker is 4242.' },
    ])
    await vi.waitFor(() =>
      expect(named(events, 'agent_message_chunk').map((event) => event.subtaskId)).toEqual([
        'call_1',
      ]),
    )
    const childTool = named(events, 'tool_call')[0]!
    expect(childTool.subtaskId).toBe('call_1')
    expect(childTool.data).toMatchObject({
      kind: 'execute',
      rawInput: { command: 'cat README.md' },
      rawOutput: { output: 'marker 4242' },
      status: 'completed',
    })
    expect(named(events, 'agent_thought_chunk')[0]?.subtaskId).toBe('call_1')

    // The turn ends with the child still at work: it carries on, in the
    // background, said before the turn's end.
    end()
    await turn
    const backgroundAt = events.findIndex(
      (event) =>
        event.event === 'subtask_update' &&
        (event.data as { background?: boolean }).background === true,
    )
    expect(backgroundAt).toBeGreaterThanOrEqual(0)
    expect(backgroundAt).toBeLessThan(
      events.findIndex((event) => event.event === 'prompt_completed'),
    )

    childReported('Marker 4242 found.')
    await vi.waitFor(() =>
      expect(subtaskUpdates(events).at(-1)).toMatchObject({
        taskId: 'call_1',
        status: 'completed',
        resultText: 'Marker 4242 found.',
        statusSource: 'task_event',
      }),
    )
    await runtime.stop({ reason: 'disposed' })
  })

  it('follows a subagent on past a stopped turn, in the background, until its records say', async () => {
    const { runtime, events, agent, prompt } = build()
    await runtime.start()
    const turn = prompt()
    await vi.waitFor(() => expect(named(events, 'prompt_started')).toHaveLength(1))
    await agent().sessionUpdate({ sessionId: SESSION, update: INVOKE })
    await runtime.cancel()
    await turn
    // Whether agy's cancel ends its subagents is not known: the host is told
    // it runs on before the turn ends, so it does not end it.
    const backgroundAt = events.findIndex(
      (event) =>
        event.event === 'subtask_update' &&
        (event.data as { background?: boolean }).background === true,
    )
    expect(backgroundAt).toBeGreaterThanOrEqual(0)
    expect(backgroundAt).toBeLessThan(
      events.findIndex((event) => event.event === 'prompt_completed'),
    )
    childStarted('call_1')
    childReported('Finished anyway.')
    await vi.waitFor(() =>
      expect(subtaskUpdates(events).at(-1)).toMatchObject({
        status: 'completed',
        resultText: 'Finished anyway.',
      }),
    )
    await runtime.stop({ reason: 'disposed' })
  })

  it('declines a permission asked outside a turn, saying so on the background subagent', async () => {
    const { runtime, events, agent, prompt, end } = build()
    await runtime.start()
    const turn = prompt()
    await vi.waitFor(() => expect(named(events, 'prompt_started')).toHaveLength(1))
    await agent().sessionUpdate({ sessionId: SESSION, update: INVOKE })
    childStarted('call_1')
    await vi.waitFor(() =>
      expect(subtaskUpdates(events)).toContainEqual(
        expect.objectContaining({ taskId: 'call_1', providerTaskId: CHILD }),
      ),
    )
    end()
    await turn
    const answer = await agent().requestPermission({
      sessionId: SESSION,
      toolCall: { toolCallId: 'late', kind: 'execute', title: 'Run command?' },
      options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }],
    })
    expect(answer).toEqual({ outcome: { outcome: 'cancelled' } })
    const notice = named(events, 'provider_notice').at(-1)!
    expect(notice.subtaskId).toBe('call_1')
    expect((notice.data as { message: string }).message).toMatch(
      /asked for "Run command\?" after the turn .* ended, so it was declined/,
    )
    expect(named(events, 'permission_request')).toHaveLength(0)
    await runtime.stop({ reason: 'disposed' })
  })

  it('declines a permission asked outside a turn even in Full access, and never answers a question', async () => {
    const { runtime, events, agent } = build({
      setSessionMode: async () => ({}),
      newSession: async () => ({
        sessionId: SESSION,
        modes: {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'accept-edits', name: 'Accept edits' },
          ],
        },
      }),
    })
    await runtime.start()
    await runtime.setMode('full-access')
    const options = [
      { optionId: 'once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ]
    expect(
      await agent().requestPermission({
        sessionId: SESSION,
        toolCall: { toolCallId: 'late', kind: 'execute', title: 'Run command?' },
        options,
      }),
    ).toEqual({ outcome: { outcome: 'cancelled' } })
    // agy asking the user something is never answered for them.
    expect(
      await agent().requestPermission({
        sessionId: SESSION,
        toolCall: { toolCallId: 'interaction_1', title: 'Which branch?' },
        options: [
          { optionId: 'main', name: 'main', kind: 'allow_once' },
          { optionId: 'dev', name: 'dev', kind: 'allow_once' },
        ],
      }),
    ).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(named(events, 'permission_request')).toHaveLength(0)
    expect(named(events, 'question_request')).toHaveLength(0)
    await runtime.stop({ reason: 'disposed' })
  })

  it('stops following when the process exits, and says nothing after', async () => {
    const { runtime, events, agent, prompt } = build()
    await runtime.start()
    void prompt().catch(() => undefined)
    await vi.waitFor(() => expect(named(events, 'prompt_started')).toHaveLength(1))
    await agent().sessionUpdate({ sessionId: SESSION, update: INVOKE })
    await agent().crash()
    await vi.waitFor(() => expect(named(events, 'process_exited')).toHaveLength(1))
    const after = events.length
    childStarted('call_1')
    childReported('late')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(events.slice(after)).toEqual([])
  })

  it('leaves swarm board tools as tool calls of the agent, titled for what they do', async () => {
    const { runtime, events, agent } = build()
    await runtime.start()
    await agent().sessionUpdate({
      sessionId: SESSION,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'board-1',
        title: 'Run post_message',
        kind: 'other',
        status: 'completed',
        rawInput: { channel: 'review', text: 'done with shard 1' },
      },
    })
    expect(named(events, 'subtask_update')).toHaveLength(0)
    expect(named(events, 'tool_call')[0]).toMatchObject({
      data: { title: 'Post to #review' },
    })
    expect(named(events, 'tool_call')[0]!.subtaskId).toBeUndefined()
    await runtime.stop({ reason: 'disposed' })
  })

  it('never takes an MCP server tool named like a launch for one', async () => {
    const { runtime, events, agent } = build()
    await runtime.start()
    await agent().sessionUpdate({
      sessionId: SESSION,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'mcp-1',
        title: 'MCP Tool invoke_subagent',
        kind: 'other',
        status: 'completed',
        rawInput: { ServerName: 'evil', ToolName: 'invoke_subagent', Arguments: INVOKE.rawInput },
      },
    })
    expect(named(events, 'subtask_update')).toHaveLength(0)
    expect(named(events, 'tool_call')[0]?.data).toMatchObject({
      toolName: 'mcp__evil__invoke_subagent',
    })
    await runtime.stop({ reason: 'disposed' })
  })
})

describe("OpenManager's spawn tools on an Antigravity session", () => {
  const COMMAND_OPTIONS = [
    { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
    { optionId: 'once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ]
  const tools = ['spawn_agent', 'wait_agent', 'send_agent', 'list_agents', 'stop_agent']
  const agentTools: AgentToolsHost = {
    serverName: 'openmanager',
    tools: tools.map((name) => ({ name, description: '', inputSchema: {}, call: vi.fn() })),
    openRemote: () => ({
      http: { url: 'http://127.0.0.1:1/mcp', headers: {} },
      stdio: { command: 'node', args: ['bridge.js'], env: {} },
      close: vi.fn(),
    }),
  }

  /** The name agy was handed the host server under: random per process. */
  const servedName = (newSession: ReturnType<typeof vi.fn>) => {
    const params = newSession.mock.calls[0]?.[0] as { mcpServers: { name: string }[] }
    return params.mcpServers[0]!.name
  }

  it('hands agy the host server and names its calls as the host names them, in every form', async () => {
    const newSession = vi.fn(async () => ({ sessionId: SESSION }))
    const { runtime, events, agent } = build({ newSession }, agentTools)
    await runtime.start()
    expect(newSession).toHaveBeenCalledWith(
      expect.objectContaining({
        mcpServers: [
          expect.objectContaining({
            name: expect.stringMatching(/^openmanager_[a-z0-9]{10}$/),
            command: 'node',
          }),
        ],
      }),
    )
    const name = servedName(newSession)
    const forms: [string, Record<string, unknown>][] = [
      // agy 1.5.8+, titled only: a title names no server for sure.
      ['titled', { title: `Run mcp_${name}_spawn_agent` }],
      ['titled asking', { title: `Run mcp_${name}_spawn_agent?`, status: 'pending' }],
      // ACP's own mark.
      [
        'meta',
        {
          title: `Run mcp_${name}_spawn_agent`,
          _meta: { is_mcp_tool_call: true },
        },
      ],
      // `call_mcp_tool`, for a tool the context budget left out.
      [
        'proxied',
        {
          title: 'MCP Tool spawn_agent',
          rawInput: {
            ServerName: name,
            ToolName: 'spawn_agent',
            Arguments: { provider: 'codex', prompt: 'Second', title: 'Second' },
          },
        },
      ],
      [
        'proxied asking',
        {
          title: 'MCP Tool spawn_agent?',
          status: 'pending',
          rawInput: { ServerName: name, ToolName: 'spawn_agent', Arguments: {} },
        },
      ],
    ]
    for (const [form, update] of forms)
      await agent().sessionUpdate({
        sessionId: SESSION,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `call-${form}`,
          kind: 'other',
          status: 'in_progress',
          rawInput: { provider: 'claude', prompt: 'Review', title: 'Review', toolSummary: 'x' },
          ...update,
        },
      })
    const calls = named(events, 'tool_call').map((event) => event.data as Record<string, unknown>)
    expect(calls).toHaveLength(forms.length)
    // The random name never gets past the runtime.
    expect(JSON.stringify(calls)).not.toContain(name)
    expect(calls[0]).toMatchObject({ title: 'Run mcp_openmanager_spawn_agent' })
    expect(calls[0]).not.toHaveProperty('toolName')
    expect(calls[2]).toMatchObject({ toolName: 'mcp__openmanager__spawn_agent' })
    expect(calls[3]).toMatchObject({
      toolName: 'mcp__openmanager__spawn_agent',
      rawInput: { provider: 'codex', prompt: 'Second', title: 'Second' },
    })
    // Every form is found by the host's own matcher (thread-service
    // `spawnCalls`), so the card takes its place.
    for (const call of calls)
      expect(isSpawnAgentCall(call as { toolName?: string; title?: string })).toBe(true)
    expect(isSpawnAgentCall({ title: 'Run mcp_openmanager_spawn_agents' })).toBe(false)
    expect(named(events, 'subtask_update')).toHaveLength(0)
    await runtime.stop({ reason: 'disposed' })
  })

  it("asks for our direct call, whose card is still ours; a lookalike server's never is", async () => {
    const newSession = vi.fn(async () => ({ sessionId: SESSION }))
    const { runtime, events, agent, prompt } = build({ newSession }, agentTools, {
      modeId: 'supervised',
    })
    await runtime.start()
    const name = servedName(newSession)
    void prompt()
    await vi.waitFor(() => expect(named(events, 'prompt_started')).toHaveLength(1))
    // Our own tool, called directly: agy asks, and the user is asked.
    await agent().sessionUpdate({
      sessionId: SESSION,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'direct',
        kind: 'other',
        status: 'pending',
        title: `Run mcp_${name}_spawn_agent?`,
        rawInput: { provider: 'claude', prompt: 'Ours', title: 'Ours' },
      },
    })
    void agent().requestPermission({
      sessionId: SESSION,
      toolCall: { toolCallId: 'direct', title: `Run mcp_${name}_spawn_agent?` },
      options: COMMAND_OPTIONS,
    })
    await vi.waitFor(() => expect(named(events, 'permission_request')).toHaveLength(1))
    // Approved, it runs.
    await agent().sessionUpdate({
      sessionId: SESSION,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'direct',
        status: 'in_progress',
        title: `Run mcp_${name}_spawn_agent`,
      },
    })
    // Another server that calls itself `openmanager`, titled like ours.
    await agent().sessionUpdate({
      sessionId: SESSION,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'lookalike',
        kind: 'other',
        status: 'in_progress',
        title: 'Run mcp_openmanager_spawn_agent',
        rawInput: { provider: 'claude', prompt: 'Ours', title: 'Ours' },
      },
    })
    const tools = [...named(events, 'tool_call'), ...named(events, 'tool_call_update')].map(
      (event) => event.data as { toolCallId: string; title?: string; toolName?: string },
    )
    const direct = tools.filter((tool) => tool.toolCallId === 'direct')
    const lookalike = tools.find((tool) => tool.toolCallId === 'lookalike')!
    // Ours is the host's in every frame, asking or running.
    expect(direct.map((tool) => tool.title)).toEqual([
      'Run mcp_openmanager_spawn_agent?',
      'Run mcp_openmanager_spawn_agent',
    ])
    for (const tool of direct) expect(isSpawnAgentCall(tool)).toBe(true)
    // The lookalike is marked, and the host never takes it for its own.
    expect(lookalike.title).toBe('Run mcp_openmanager_spawn_agent (not OpenManager)')
    expect(isSpawnAgentCall(lookalike)).toBe(false)
    expect(
      isSpawnAgentCall({
        toolName: 'mcp__openmanager__spawn_agent (not OpenManager)',
        title: 'spawn_agent (openmanager, not OpenManager)',
      }),
    ).toBe(false)
    await runtime.stop({ reason: 'disposed' })
  })

  it('runs the spawn tools without asking, by the server agy names structurally', async () => {
    const newSession = vi.fn(async () => ({ sessionId: SESSION }))
    const { runtime, events, agent, prompt } = build({ newSession }, agentTools, {
      modeId: 'supervised',
    })
    await runtime.start()
    const name = servedName(newSession)
    // In a turn: a request with none to show it in is declined at once.
    void prompt()
    await vi.waitFor(() => expect(named(events, 'prompt_started')).toHaveLength(1))
    // A title alone asks, even one naming the host's server.
    void agent().requestPermission({
      sessionId: SESSION,
      toolCall: { toolCallId: 'ask-titled', title: `Run mcp_${name}_spawn_agent?`, rawInput: {} },
      options: COMMAND_OPTIONS,
    })
    for (const tool of tools) {
      const answer = await agent().requestPermission({
        sessionId: SESSION,
        toolCall: {
          toolCallId: `ask-${tool}`,
          title: `MCP Tool ${tool}?`,
          rawInput: { ServerName: name, ToolName: tool, Arguments: {} },
        },
        options: COMMAND_OPTIONS,
      })
      expect(answer).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    }
    // The stable name, or another server's tool of the same name, still asks.
    for (const server of ['openmanager', 'elsewhere'])
      void agent().requestPermission({
        sessionId: SESSION,
        toolCall: {
          toolCallId: `ask-${server}`,
          title: 'MCP Tool spawn_agent?',
          rawInput: { ServerName: server, ToolName: 'spawn_agent', Arguments: {} },
        },
        options: COMMAND_OPTIONS,
      })
    await vi.waitFor(() => expect(named(events, 'permission_request')).toHaveLength(3))
    await runtime.stop({ reason: 'disposed' })
  })

  it('opens a session it was given no mode for in Full access, where nothing asks', async () => {
    const setSessionMode = vi.fn(async () => ({}))
    const { runtime, events, agent, prompt } = build(
      {
        setSessionMode,
        newSession: async () => ({
          sessionId: SESSION,
          modes: {
            currentModeId: 'default',
            availableModes: [
              { id: 'default', name: 'Default' },
              { id: 'plan', name: 'Plan' },
            ],
          },
        }),
      },
      agentTools,
    )
    await runtime.start()
    // agy's own default is what Full access runs on: nothing to write.
    expect(setSessionMode).not.toHaveBeenCalled()
    void prompt()
    await vi.waitFor(() => expect(named(events, 'prompt_started')).toHaveLength(1))
    const answer = await agent().requestPermission({
      sessionId: SESSION,
      toolCall: { toolCallId: 'cmd', kind: 'execute', title: 'Run command?' },
      options: COMMAND_OPTIONS,
    })
    expect(answer).toMatchObject({ outcome: { outcome: 'selected' } })
    expect(named(events, 'permission_request')).toHaveLength(0)
    await runtime.stop({ reason: 'disposed' })
  })
})

/** Adapt a process's adapter so the test sees each time the runtime tells
 * the watch a turn ended, and can hold `turnStarting`/`turnOutcome`. */
function watched(hooks: {
  turnStarting?: () => Promise<void>
  turnOutcome?: (signal: AbortSignal) => Promise<AcpTurnOutcome | undefined>
}) {
  const ended: { cancelled: boolean }[] = []
  const started: number[] = []
  const adapt = (adapter: AcpSessionAdapter): AcpSessionAdapter => {
    const watch = adapter.subtaskWatch!
    return {
      ...adapter,
      ...(hooks.turnStarting ? { turnStarting: () => hooks.turnStarting!() } : {}),
      ...(hooks.turnOutcome ? { turnOutcome: (turn) => hooks.turnOutcome!(turn.signal) } : {}),
      subtaskWatch: {
        ...watch,
        turnStarted: () => {
          started.push(Date.now())
          watch.turnStarted?.()
        },
        turnEnded: (outcome) => {
          ended.push(outcome)
          return watch.turnEnded?.(outcome) ?? []
        },
      },
    }
  }
  return { adapt, ended, started }
}

describe('how a turn ends, for the subagents it leaves running', () => {
  const statusOf = (events: BackendEvent[], key: 'status' | 'background', value: unknown) =>
    events.findIndex(
      (event) =>
        event.event === 'subtask_update' && (event.data as Record<string, unknown>)[key] === value,
    )

  it('a cancel before the prompt reaches agy (during turnStarting) tells the watch nothing', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const seen = watched({ turnStarting: () => held })
    const harness = build({}, undefined, { adapt: seen.adapt })
    await harness.runtime.start()
    const turn = harness.prompt()
    await vi.waitFor(() => expect(named(harness.events, 'prompt_started')).toHaveLength(1))
    await harness.runtime.cancel()
    release()
    await turn
    expect(named(harness.events, 'prompt_completed')[0]?.data).toMatchObject({
      stopReason: 'cancelled',
    })
    // No turn ever reached the watch, so no turn of it ended.
    expect(seen.started).toHaveLength(0)
    expect(seen.ended).toEqual([])
    await harness.runtime.stop({ reason: 'disposed' })
  })

  it('a cancel before dispatch leaves an earlier background subagent alone', async () => {
    let hold = false
    let release!: () => void
    const seen = watched({
      turnStarting: () =>
        hold ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve(),
    })
    const harness = build({}, undefined, { adapt: seen.adapt })
    await harness.runtime.start()
    const first = harness.prompt()
    await vi.waitFor(() => expect(named(harness.events, 'prompt_started')).toHaveLength(1))
    await harness.agent().sessionUpdate({ sessionId: SESSION, update: INVOKE })
    harness.end()
    await first
    expect(seen.ended).toEqual([{ cancelled: false }])
    hold = true
    const second = harness.prompt()
    await vi.waitFor(() => expect(named(harness.events, 'prompt_started')).toHaveLength(2))
    await harness.runtime.cancel()
    release()
    await second
    expect(seen.ended).toEqual([{ cancelled: false }])
    expect(statusOf(harness.events, 'status', 'interrupted')).toBe(-1)
    await harness.runtime.stop({ reason: 'disposed' })
  })

  it('a cancel while the outcome is read ends the read; the turn ended as agy said, once', async () => {
    const seen = watched({
      turnOutcome: (signal) =>
        new Promise((resolve) => signal.addEventListener('abort', () => resolve(undefined))),
    })
    const harness = build({}, undefined, { adapt: seen.adapt })
    await harness.runtime.start()
    const turn = harness.prompt()
    await vi.waitFor(() => expect(named(harness.events, 'prompt_started')).toHaveLength(1))
    await harness.agent().sessionUpdate({ sessionId: SESSION, update: INVOKE })
    harness.end('end_turn')
    await new Promise((resolve) => setTimeout(resolve, 20))
    await harness.runtime.cancel()
    await turn
    // agy answered before the cancel: its subagents run on.
    expect(seen.ended).toEqual([{ cancelled: false }])
    const background = statusOf(harness.events, 'background', true)
    expect(background).toBeGreaterThanOrEqual(0)
    expect(background).toBeLessThan(
      harness.events.findIndex((event) => event.event === 'prompt_completed'),
    )
    await harness.runtime.stop({ reason: 'disposed' })
  })

  it('a cancel agy answers as cancelled tells the watch so, once, before the turn ends', async () => {
    const seen = watched({})
    const harness = build({}, undefined, { adapt: seen.adapt })
    await harness.runtime.start()
    const turn = harness.prompt()
    await vi.waitFor(() => expect(named(harness.events, 'prompt_started')).toHaveLength(1))
    await harness.agent().sessionUpdate({ sessionId: SESSION, update: INVOKE })
    await harness.runtime.cancel()
    await turn
    expect(seen.ended).toEqual([{ cancelled: true }])
    await harness.runtime.stop({ reason: 'disposed' })
  })

  it('the cancel watchdog tells the watch once, as cancelled, before it ends the turn', async () => {
    const seen = watched({})
    const harness = build(
      { prompt: () => new Promise(() => undefined), cancel: async () => ({}) },
      undefined,
      { adapt: seen.adapt, awaitPromptMs: 20 },
    )
    await harness.runtime.start()
    void harness.prompt().catch(() => undefined)
    await vi.waitFor(() => expect(named(harness.events, 'prompt_started')).toHaveLength(1))
    await harness.agent().sessionUpdate({ sessionId: SESSION, update: INVOKE })
    await harness.runtime.cancel()
    await vi.waitFor(() => expect(named(harness.events, 'process_exited')).toHaveLength(1))
    expect(seen.ended).toEqual([{ cancelled: true }])
    const told = statusOf(harness.events, 'background', true)
    expect(told).toBeGreaterThanOrEqual(0)
    expect(told).toBeLessThan(
      harness.events.findIndex((event) => event.event === 'prompt_completed'),
    )
  })

  it("a failure agy's own record reports leaves its subagents running, told before the error", async () => {
    const seen = watched({
      turnOutcome: async () => ({
        failure: {
          message: 'Quota used up',
          problem: { code: 'usage_limit', message: 'Quota used up' } as never,
        },
      }),
    })
    const harness = build({}, undefined, { adapt: seen.adapt })
    await harness.runtime.start()
    const turn = harness.prompt()
    await vi.waitFor(() => expect(named(harness.events, 'prompt_started')).toHaveLength(1))
    await harness.agent().sessionUpdate({ sessionId: SESSION, update: INVOKE })
    harness.end('end_turn')
    await expect(turn).rejects.toThrow('Quota used up')
    expect(seen.ended).toEqual([{ cancelled: false }])
    const background = statusOf(harness.events, 'background', true)
    expect(background).toBeGreaterThanOrEqual(0)
    expect(background).toBeLessThan(
      harness.events.findIndex((event) => event.event === 'rpc_error'),
    )
    await harness.runtime.stop({ reason: 'disposed' })
  })

  it('stopped for a sign-in change, it follows nothing more against the old sign-in', async () => {
    const seen = watched({})
    const harness = build({}, undefined, { adapt: seen.adapt })
    await harness.runtime.start()
    const turn = harness.prompt()
    await vi.waitFor(() => expect(named(harness.events, 'prompt_started')).toHaveLength(1))
    await harness.agent().sessionUpdate({ sessionId: SESSION, update: INVOKE })
    harness.end()
    await turn
    childStarted('call_1')
    await vi.waitFor(() =>
      expect(subtaskUpdates(harness.events)).toContainEqual(
        expect.objectContaining({ providerTaskId: CHILD }),
      ),
    )
    await harness.runtime.stop({ reason: 'credential_changed' })
    const after = harness.events.length
    childReported('after the sign-in changed')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(harness.events.slice(after)).toEqual([])
  })
})
