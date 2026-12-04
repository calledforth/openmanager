import type { AgentEvent, PromptInput, SessionConfigOption } from '@agentpack/contract'
import { describe, expect, it, vi } from 'vitest'
import { antigravity } from '../providers/antigravity/index.js'
import { claude } from '../providers/claude.js'
import { codex } from '../providers/codex.js'
import { cursor } from '../providers/cursor.js'
import { opencode } from '../providers/opencode.js'
import type { ProviderConfig } from '../providers/index.js'
import type { AcpConnectionSpec } from '../session/AcpConnection.js'
import { FakeClaudeSdk } from '../session/claude/test-sdk.js'
import { CodexAppServerClient } from '../session/codex/CodexAppServerClient.js'
import type { CodexStarter } from '../session/codex/start.js'
import {
  codexBuilders,
  FakeCodexAppServer,
  fakeCodexStarter,
  type FakeCodexTurn,
} from '../session/codex/testing/index.js'
import { FakeConnectionFactory, type FakeWire } from '../session/test-connection.js'
import { AgentRuntime, type AgentRuntimeOptions, type ProviderCatalog } from './AgentRuntime.js'
import { ProviderHeldError } from './errors.js'

/** Cursor on its own modes, without the shared access levels: these tests
 * cover the runtime's routing and restore paths, with nothing answered for
 * the user. The probe tests use Cursor as it ships. */
const { access: _access, ...CURSOR_OWN_MODES } = cursor
const configs = { cursor: CURSOR_OWN_MODES, opencode, claude, codex, antigravity }
const ROUTE = {
  providerId: 'cursor' as const,
  workspaceId: 'C:/workspace',
  cwd: 'C:/workspace',
}
const PROMPT: PromptInput = { text: 'hi', blocks: [{ type: 'text', text: 'hi' }] }

function stringProperty(value: unknown, property: string): string {
  if (value === null || typeof value !== 'object') {
    throw new Error('Expected ' + property + ' on an object')
  }
  const propertyValue = Reflect.get(value, property)
  if (typeof propertyValue !== 'string') {
    throw new Error('Expected ' + property + ' to be a string')
  }
  return propertyValue
}

function build(wire: FakeWire | ((spec: AcpConnectionSpec) => FakeWire)) {
  const events: AgentEvent[] = []
  const connections = new FakeConnectionFactory(wire)
  const runtime = new AgentRuntime(
    { emitEvent: (event) => events.push(event), log: vi.fn() },
    configs,
    { connections },
  )
  return { runtime, events, connections }
}

/** One `session/new` per process, ids handed out in spawn order. */
function sequentialSessions() {
  let counter = 0
  return (): FakeWire => {
    const sessionId = `session-${++counter}`
    return { newSession: async () => ({ sessionId }) }
  }
}

describe('AgentRuntime session routing', () => {
  it('gives every thread its own process', async () => {
    const { runtime, connections } = build(sequentialSessions())
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-2' })
    expect(connections.connections).toHaveLength(2)
  })

  it('rebinds a newly created session to its stable thread without a second process', async () => {
    const loadSession = vi.fn()
    const { runtime, connections, events } = build({
      newSession: async () => ({ sessionId: 'session-1' }),
      loadSession,
    })

    await expect(
      runtime.ensureSession({ ...ROUTE, threadId: 'provisional-thread' }),
    ).resolves.toMatchObject({ sessionId: 'session-1', state: 'created' })
    await expect(
      runtime.ensureSession({ ...ROUTE, threadId: 'session-1', sessionId: 'session-1' }),
    ).resolves.toMatchObject({ sessionId: 'session-1', state: 'reused' })

    expect(connections.connections).toHaveLength(1)
    expect(loadSession).not.toHaveBeenCalled()

    await connections.last.sessionUpdate({
      sessionId: 'session-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'routed' } },
    })
    expect(events.at(-1)).toMatchObject({
      threadId: 'session-1',
      sessionId: 'session-1',
      event: 'agent_message_chunk',
    })
  })

  it('drops provisional provider and sequence bookkeeping when a created session is rebound', async () => {
    let session = 0
    const { runtime, events } = build(() => ({
      newSession: async () => ({ sessionId: 'session-' + ++session }),
    }))

    await runtime.ensureSession({ ...ROUTE, threadId: 'provisional-thread' })
    await runtime.ensureSession({
      ...ROUTE,
      threadId: 'session-1',
      sessionId: 'session-1',
    })
    const eventCount = events.length

    // The provisional id is dead after the rebind. Reusing that string for a
    // new thread must not inherit either its old provider binding or sequence.
    await expect(
      runtime.ensureSession({
        ...ROUTE,
        providerId: 'opencode',
        threadId: 'provisional-thread',
      }),
    ).resolves.toMatchObject({ sessionId: 'session-2' })
    expect(
      events.slice(eventCount).filter((event) => event.threadId === 'provisional-thread')[0],
    ).toMatchObject({ providerId: 'opencode', seq: 1 })
  })

  it('runs two threads on one provider concurrently', async () => {
    const started: string[] = []
    let release: (() => void) | undefined
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    let counter = 0
    const { runtime } = build(() => {
      const sessionId = `session-${++counter}`
      return {
        newSession: async () => ({ sessionId }),
        prompt: async (params: unknown) => {
          const id = (params as { sessionId: string }).sessionId
          started.push(id)
          if (id === 'session-1') await blocked
          return { stopReason: 'end_turn' }
        },
      }
    })

    const first = runtime.prompt({ ...ROUTE, threadId: 'thread-1', prompt: PROMPT })
    // The second thread must not queue behind the first: `promptTail` used to
    // serialise every Cursor prompt in the whole app.
    await runtime.prompt({ ...ROUTE, threadId: 'thread-2', prompt: PROMPT })
    expect(started).toEqual(['session-1', 'session-2'])
    release?.()
    await first
  })

  it('stamps events with a per-thread sequence and the active assistant message id', async () => {
    const { runtime, events } = build({
      newSession: async () => ({ sessionId: 'session-1' }),
      prompt: async () => ({ stopReason: 'end_turn' }),
    })
    await runtime.prompt({ ...ROUTE, threadId: 'thread-1', prompt: PROMPT })
    const forThread = events.filter((event) => event.threadId === 'thread-1')
    expect(forThread.map((event) => event.seq)).toEqual(forThread.map((_event, index) => index + 1))
    const started = forThread.find((event) => event.event === 'prompt_started')
    const completed = forThread.find((event) => event.event === 'prompt_completed')
    expect(started?.messageId).toBeDefined()
    expect(completed?.messageId).toBe(started?.messageId)
  })

  it('refuses to move a thread to another provider', async () => {
    const { runtime } = build(sequentialSessions())
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    await expect(
      runtime.ensureSession({ ...ROUTE, providerId: 'opencode', threadId: 'thread-1' }),
    ).rejects.toThrow('already bound to provider cursor')
  })

  it('reports capability gaps without spawning anything', async () => {
    const { runtime, connections, events } = build(sequentialSessions())
    await expect(
      runtime.listSessions({ ...ROUTE, providerId: 'opencode', threadId: 'session-metadata' }),
    ).rejects.toThrow(/list sessions/)
    expect(connections.connections).toHaveLength(0)
    expect(events.find((event) => event.event === 'capability_missing')).toBeDefined()
  })

  it('routes a question response to the thread that raised it', async () => {
    const { runtime, connections, events } = build(sequentialSessions())
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-2' })

    // No sessionId on the wire; the second process owns the second session.
    const pending = connections.connections[1].extMethod('cursor/ask_question', {
      toolCallId: 'tool-1',
      title: 'Pick',
      questions: [{ id: 'q1', prompt: 'Pick', options: [{ id: 'o1', label: 'One' }] }],
    })
    const request = events.find((event) => event.event === 'question_request')
    expect(request).toMatchObject({ threadId: 'thread-2', sessionId: 'session-2' })

    runtime.respondQuestion({
      providerId: 'cursor',
      requestId: (request?.data as { requestId: string }).requestId,
      outcome: { outcome: 'answered', answers: [{ questionId: 'q1', selectedOptionIds: ['o1'] }] },
    })
    await expect(pending).resolves.toMatchObject({ outcome: { outcome: 'answered' } })
  })

  it('settles pending work as runtime_disposed on app shutdown', async () => {
    const { runtime, connections, events } = build({
      newSession: async () => ({ sessionId: 'session-1' }),
    })
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    const pending = connections.last.requestPermission({
      sessionId: 'session-1',
      toolCall: { toolCallId: 'tool-1', title: 'Write', kind: 'edit' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    })

    runtime.dispose()

    await expect(pending).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(events.find((event) => event.event === 'permission_resolved')).toMatchObject({
      threadId: 'thread-1',
      data: { outcome: { outcome: 'cancelled', reason: 'runtime_disposed' } },
    })
  })
})

describe('AgentRuntime desired config', () => {
  /** Cursor's shape: a `category: 'model'` select, refreshed by the
   * `set_config_option` response. */
  function modelWire() {
    let currentValue = 'composer-2.5'
    const options = (): SessionConfigOption[] => [
      {
        type: 'select',
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue,
        options: [
          { value: 'claude-opus-5', name: 'Opus 5' },
          { value: 'composer-2.5', name: 'Composer 2.5' },
        ],
      },
      { type: 'boolean', id: 'fast', name: 'Fast', currentValue: false },
    ]
    const setSessionConfigOption = vi.fn(async (params: unknown) => {
      const args = params as { configId: string; value: string }
      if (args.configId === 'model') currentValue = args.value
      return { configOptions: options() }
    })
    return {
      wire: {
        newSession: async () => ({ sessionId: 'session-1', configOptions: options() }),
        setSessionConfigOption,
        prompt: async () => ({ stopReason: 'end_turn' }),
      } satisfies FakeWire,
      setSessionConfigOption,
    }
  }

  it('enforces the desired selection once and then costs nothing per message', async () => {
    const { wire, setSessionConfigOption } = modelWire()
    const { runtime, connections } = build(wire)
    const args = {
      ...ROUTE,
      threadId: 'thread-1',
      desiredConfig: { modelId: 'claude-opus-5' },
    }

    await runtime.ensureSession(args)
    expect(setSessionConfigOption).toHaveBeenCalledTimes(1)

    // The reused runtime never sees the spec again, so `ensureSession` has to
    // reconcile on every message — which the cache makes free.
    await runtime.ensureSession(args)
    await runtime.prompt({ ...args, prompt: PROMPT })
    expect(setSessionConfigOption).toHaveBeenCalledTimes(1)
    expect(connections.connections).toHaveLength(1)
  })

  it('applies a changed selection on the next message', async () => {
    const { wire, setSessionConfigOption } = modelWire()
    const { runtime } = build(wire)
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })

    await runtime.ensureSession({
      ...ROUTE,
      threadId: 'thread-1',
      desiredConfig: { modelId: 'claude-opus-5' },
    })

    expect(setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: 'session-1',
      configId: 'model',
      value: 'claude-opus-5',
    })
  })

  it('dispatches queued prompts on their own desired config', async () => {
    let currentModel = 'composer-2.5'
    let releaseFirst: (() => void) | undefined
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const dispatchedModels: string[] = []
    let promptCount = 0
    const configOptions = (): SessionConfigOption[] => [
      {
        type: 'select',
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: currentModel,
        options: [
          { value: 'claude-opus-5', name: 'Opus 5' },
          { value: 'composer-2.5', name: 'Composer 2.5' },
        ],
      },
    ]
    const { runtime } = build({
      newSession: async () => ({ sessionId: 'session-1', configOptions: configOptions() }),
      setSessionConfigOption: async (params) => {
        currentModel = stringProperty(params, 'value')
        return { configOptions: configOptions() }
      },
      prompt: async () => {
        dispatchedModels.push(currentModel)
        promptCount += 1
        if (promptCount === 1) await firstBlocked
        return { stopReason: 'end_turn' }
      },
    })
    const route = { ...ROUTE, threadId: 'thread-1' }

    const first = runtime.prompt({
      ...route,
      desiredConfig: { modelId: 'composer-2.5' },
      prompt: PROMPT,
    })
    await vi.waitFor(() => expect(dispatchedModels).toEqual(['composer-2.5']))

    // Both turns sit behind the first one. Applying their config before the
    // queue would leave the process on Composer and make the Opus turn wrong.
    const second = runtime.prompt({
      ...route,
      desiredConfig: { modelId: 'claude-opus-5' },
      prompt: PROMPT,
    })
    const third = runtime.prompt({
      ...route,
      desiredConfig: { modelId: 'composer-2.5' },
      prompt: PROMPT,
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    releaseFirst?.()
    await Promise.all([first, second, third])

    expect(dispatchedModels).toEqual(['composer-2.5', 'claude-opus-5', 'composer-2.5'])
  })

  it('asks the host per thread, so two sessions in one workspace keep their own model', async () => {
    const desiredSessionConfig = vi.fn(({ threadId }: { threadId: string }) => ({
      modelId: threadId === 'thread-1' ? 'claude-opus-5' : 'composer-2.5',
    }))
    // One process per thread, each with its own wire and applied state.
    const wires: ReturnType<typeof modelWire>[] = []
    const runtime = new AgentRuntime(
      { emitEvent: vi.fn(), log: vi.fn(), desiredSessionConfig },
      configs,
      {
        connections: new FakeConnectionFactory(() => {
          wires.push(modelWire())
          return wires.at(-1)!.wire
        }),
      },
    )

    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-2' })

    expect(desiredSessionConfig).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: ROUTE.providerId, threadId: 'thread-2' }),
    )
    // The first thread is moved to its own model; the second already reports
    // the one it wants, so it is left alone rather than dragged along.
    expect(wires[0]!.setSessionConfigOption).toHaveBeenCalledWith(
      expect.objectContaining({ configId: 'model', value: 'claude-opus-5' }),
    )
    expect(wires[1]!.setSessionConfigOption).not.toHaveBeenCalled()
  })

  it("lays a caller's config over the host's instead of replacing it", async () => {
    // A plan build names only the mode; this caller names only a value, which
    // takes the same path on a wire with no mode. Replacing the durable config
    // with either cold-started the process on the CLI's default model.
    const { wire, setSessionConfigOption } = modelWire()
    const runtime = new AgentRuntime(
      {
        emitEvent: vi.fn(),
        log: vi.fn(),
        desiredSessionConfig: () => ({ modelId: 'claude-opus-5' }),
      },
      configs,
      { connections: new FakeConnectionFactory(wire) },
    )

    await runtime.ensureSession({
      ...ROUTE,
      threadId: 'thread-1',
      desiredConfig: { values: { fast: true } },
    })

    expect(setSessionConfigOption).toHaveBeenCalledWith(
      expect.objectContaining({ configId: 'model', value: 'claude-opus-5' }),
    )
    expect(setSessionConfigOption).toHaveBeenCalledWith(
      expect.objectContaining({ configId: 'fast', value: true }),
    )
  })

  /** A host's mode restores a restarted session; it is not per-message
   * state. An agent with no mode option to read back (legacy
   * `session/set_mode`) would otherwise take a blind write before every
   * prompt. */
  const MODES = {
    currentModeId: 'default',
    availableModes: [
      { id: 'default', name: 'Default' },
      { id: 'bypassPermissions', name: 'Bypass' },
    ],
  }
  function modeWire(setSessionMode: (params: unknown) => Promise<unknown>) {
    const spy = vi.fn(setSessionMode)
    return {
      wire: {
        newSession: async () => ({ sessionId: 'session-1', modes: MODES }),
        setSessionMode: spy,
        prompt: async () => ({ stopReason: 'end_turn' }),
      } as FakeWire,
      setSessionMode: spy,
    }
  }
  const hostWithMode = (log = vi.fn(), emitEvent = vi.fn()) => ({
    emitEvent,
    log,
    desiredSessionConfig: () => ({ modeId: 'bypassPermissions' }),
  })

  it("restores the host's mode when a process starts, and not before every prompt", async () => {
    const { wire, setSessionMode } = modeWire(async () => ({}))
    const runtime = new AgentRuntime(hostWithMode(), configs, {
      connections: new FakeConnectionFactory(wire),
    })
    const route = { ...ROUTE, threadId: 'thread-1' }

    await runtime.prompt({ ...route, prompt: PROMPT })
    await runtime.prompt({ ...route, prompt: PROMPT })

    expect(setSessionMode).toHaveBeenCalledTimes(1)
    expect(setSessionMode).toHaveBeenCalledWith(
      expect.objectContaining({ modeId: 'bypassPermissions' }),
    )
  })

  /** What the composer ends up holding. `session_created` has already told
   * it the agent's default, and a legacy `session/set_mode` reads nothing
   * back, so without an explicit report it would persist the wrong mode and
   * the next restart would restore that. */
  const reportedModes = (emitEvent: ReturnType<typeof vi.fn>) =>
    emitEvent.mock.calls
      .map(([event]) => event as AgentEvent)
      .filter((event) => event.event === 'current_mode_update')
      .map((event) => (event.data as { currentModeId?: string }).currentModeId)

  it('reports the restored mode even when the write reads nothing back', async () => {
    const { wire } = modeWire(async () => ({}))
    const emitEvent = vi.fn()
    const runtime = new AgentRuntime(hostWithMode(vi.fn(), emitEvent), configs, {
      connections: new FakeConnectionFactory(wire),
    })

    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })

    expect(reportedModes(emitEvent)).toEqual(['bypassPermissions'])
  })

  it('reports the mode the agent read back, not the one it was asked for', async () => {
    // An agent with a mode option answers the write with its effective state,
    // which need not be the requested mode.
    const modeOption = (currentValue: string): SessionConfigOption[] => [
      {
        type: 'select',
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        currentValue,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'bypassPermissions', name: 'Bypass' },
        ],
      },
    ]
    const wire = {
      newSession: async () => ({ sessionId: 'session-1', configOptions: modeOption('default') }),
      setSessionConfigOption: vi.fn(async () => ({ configOptions: modeOption('default') })),
      prompt: async () => ({ stopReason: 'end_turn' }),
    } satisfies FakeWire
    const emitEvent = vi.fn()
    const runtime = new AgentRuntime(hostWithMode(vi.fn(), emitEvent), configs, {
      connections: new FakeConnectionFactory(wire),
    })

    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })

    expect(wire.setSessionConfigOption).toHaveBeenCalledWith(
      expect.objectContaining({ configId: 'mode', value: 'bypassPermissions' }),
    )
    expect(reportedModes(emitEvent).at(-1)).toBe('default')
  })

  it("reports the agent's own mode when it refuses the restore", async () => {
    const { wire } = modeWire(async () => {
      throw new Error('Unknown mode')
    })
    const emitEvent = vi.fn()
    const runtime = new AgentRuntime(hostWithMode(vi.fn(), emitEvent), configs, {
      connections: new FakeConnectionFactory(wire),
    })

    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })

    expect(reportedModes(emitEvent)).toEqual(['default'])
  })

  it('starts anyway when the agent refuses a restored mode', async () => {
    // Failing the start would also block the setMode the user reaches for to
    // get out of it, since that needs a started process too.
    const { wire } = modeWire(async () => {
      throw new Error('Unknown mode')
    })
    const log = vi.fn()
    const runtime = new AgentRuntime(hostWithMode(log), configs, {
      connections: new FakeConnectionFactory(wire),
    })

    await expect(runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })).resolves.toBeDefined()
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('restore') }),
    )
  })

  it('still fails a prompt on a mode its caller asked for', async () => {
    const { wire } = modeWire(async () => {
      throw new Error('Unknown mode')
    })
    const runtime = new AgentRuntime(hostWithMode(), configs, {
      connections: new FakeConnectionFactory(wire),
    })

    await expect(
      runtime.prompt({
        ...ROUTE,
        threadId: 'thread-1',
        desiredConfig: { modeId: 'plan' },
        prompt: PROMPT,
      }),
    ).rejects.toThrow()
  })

  it('drops what the provider cannot do at all', async () => {
    const { wire, setSessionConfigOption } = modelWire()
    const events: AgentEvent[] = []
    const runtime = new AgentRuntime(
      { emitEvent: (event) => events.push(event), log: vi.fn() },
      {
        cursor: { ...cursor, capabilities: { ...cursor.capabilities, canSetModel: false } },
        opencode,
        claude,
        codex,
        antigravity,
      },
      { connections: new FakeConnectionFactory(wire) },
    )

    await runtime.ensureSession({
      ...ROUTE,
      threadId: 'thread-1',
      desiredConfig: { modelId: 'claude-opus-5' },
    })

    expect(setSessionConfigOption).not.toHaveBeenCalled()
  })
})

describe('AgentRuntime model image input', () => {
  it('asks the provider hook once per runtime with the resolved binary, and nobody else', async () => {
    const lookup = vi.fn(async (ids: readonly string[]) => new Map(ids.map((id) => [id, id.endsWith('vision')])))
    const imageInput = vi.fn(() => lookup)
    const withHook: Record<string, ProviderConfig> = {
      ...configs,
      opencode: { ...opencode, models: { imageInput } },
    }
    const runtime = new AgentRuntime({ emitEvent: vi.fn(), log: vi.fn() }, withHook as typeof configs, {
      connections: new FakeConnectionFactory({}),
    })
    await expect(runtime.modelImageInputSupport('opencode', ['a/vision', 'a/text'])).resolves.toEqual(
      new Map([
        ['a/vision', true],
        ['a/text', false],
      ]),
    )
    await runtime.modelImageInputSupport('opencode', ['a/vision'])
    // Built once, with the binary sessions and probes would spawn.
    expect(imageInput).toHaveBeenCalledTimes(1)
    expect(imageInput).toHaveBeenCalledWith(
      expect.objectContaining({ command: process.env.ACP_OPENCODE_BIN ?? 'opencode' }),
    )
    // Providers without a hook and unknown providers answer "nobody can say"
    // for every id — an answer, so the caller does not keep asking.
    await expect(runtime.modelImageInputSupport('cursor', ['x/y'])).resolves.toEqual(
      new Map([['x/y', null]]),
    )
    await expect(runtime.modelImageInputSupport('claude', ['sonnet'])).resolves.toEqual(
      new Map([['sonnet', null]]),
    )
    await expect(runtime.modelImageInputSupport('nope', ['x/y'])).resolves.toEqual(
      new Map([['x/y', null]]),
    )
    await expect(runtime.modelImageInputSupport('opencode', [])).resolves.toEqual(new Map())
    expect(lookup).toHaveBeenCalledTimes(2)
  })
})

describe('AgentRuntime provider probes', () => {
  it('probes in a throwaway process and disposes it', async () => {
    const { runtime, connections, events } = build({
      initialize: async () => ({
        protocolVersion: 1,
        agentInfo: { name: 'cursor-agent' },
        authMethods: [],
      }),
    })
    await expect(
      runtime.probeProvider({ ...ROUTE, threadId: 'desktop-bootstrap:cursor' }),
    ).resolves.toMatchObject({ result: { authenticated: true } })
    expect(connections.last.terminated).toEqual({ reason: 'disposed' })
    expect(events.find((event) => event.event === 'initialized')).toMatchObject({
      threadId: 'desktop-bootstrap:cursor',
      providerId: 'cursor',
    })
  })

  it('answers session/list on the handshake process instead of spawning a second CLI', async () => {
    const { runtime, connections } = build({
      initialize: async () => ({
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { list: {} } },
        authMethods: [],
      }),
      listSessions: async () => ({
        sessions: [{ sessionId: 'session-1', cwd: 'C:/workspace', title: 'Bootstrapped' }],
      }),
    })

    const bootstrap = await runtime.probeProvider({
      ...ROUTE,
      threadId: 'desktop-bootstrap:cursor',
    })

    expect(bootstrap.sessions).toEqual([
      { sessionId: 'session-1', cwd: 'C:/workspace', title: 'Bootstrapped' },
    ])
    // The whole point: handshake and listing share one throwaway process.
    expect(connections.connections).toHaveLength(1)
    expect(connections.last.terminated).toEqual({ reason: 'disposed' })
  })

  it('reports no session list, rather than failing, when the agent does not advertise one', async () => {
    const { runtime, connections } = build({
      initialize: async () => ({ protocolVersion: 1, authMethods: [] }),
    })

    const bootstrap = await runtime.probeProvider({
      ...ROUTE,
      threadId: 'desktop-bootstrap:cursor',
    })

    expect(bootstrap.result.authenticated).toBe(true)
    expect(bootstrap.sessions).toBeUndefined()
    expect(connections.connections).toHaveLength(1)
  })

  it('still bootstraps when session/list fails on the probe', async () => {
    const { runtime } = build({
      initialize: async () => ({
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { list: {} } },
        authMethods: [],
      }),
      listSessions: async () => {
        throw new Error('listing blew up')
      },
    })

    const bootstrap = await runtime.probeProvider({
      ...ROUTE,
      threadId: 'desktop-bootstrap:cursor',
    })

    expect(bootstrap.result.authenticated).toBe(true)
    expect(bootstrap.sessions).toBeUndefined()
  })

  it('lists sessions silently, so the post-prompt refresh does not replay the handshake', async () => {
    const { runtime, connections, events } = build({
      initialize: async () => ({
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { list: {} } },
        authMethods: [],
      }),
      listSessions: async () => ({ sessions: [{ sessionId: 'session-1', cwd: 'C:/workspace' }] }),
    })
    await expect(
      runtime.listSessions({ ...ROUTE, threadId: 'session-metadata:cursor' }),
    ).resolves.toEqual([{ sessionId: 'session-1', cwd: 'C:/workspace' }])
    expect(connections.last.terminated).toEqual({ reason: 'disposed' })
    expect(events).toHaveLength(0)
  })
})

describe('AgentRuntime session listing reuse', () => {
  const LISTING_INITIALIZE = {
    protocolVersion: 1,
    agentCapabilities: { sessionCapabilities: { list: {} } },
    authMethods: [],
  }

  it('borrows the live runtime instead of spawning a CLI per title refresh', async () => {
    const listSessions = vi.fn(async () => ({
      sessions: [{ sessionId: 'session-1', cwd: 'C:/workspace', title: 'Live' }],
    }))
    const { runtime, connections } = build({
      initialize: async () => LISTING_INITIALIZE,
      newSession: async () => ({ sessionId: 'session-1' }),
      listSessions,
    })
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    expect(connections.connections).toHaveLength(1)

    // What `refreshSessionTitles` does after every `prompt_completed`.
    await expect(
      runtime.listSessions({ ...ROUTE, threadId: 'session-metadata:cursor' }),
    ).resolves.toEqual([{ sessionId: 'session-1', cwd: 'C:/workspace', title: 'Live' }])

    // No second process, and the live one was never terminated.
    expect(connections.connections).toHaveLength(1)
    expect(connections.last.terminated).toBeUndefined()
    expect(listSessions).toHaveBeenCalledWith({ cwd: 'C:/workspace' })
  })

  it('does not reset a borrowed runtime idle clock during session listing', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(0)
      const connections = new FakeConnectionFactory({
        initialize: async () => LISTING_INITIALIZE,
        newSession: async () => ({ sessionId: 'session-1' }),
        listSessions: async () => ({ sessions: [] }),
      })
      const runtime = new AgentRuntime({ emitEvent: vi.fn(), log: vi.fn() }, configs, {
        connections,
        reaper: { idleMs: 50, schedule: () => ({ cancel: vi.fn() }) },
      })
      await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })

      vi.setSystemTime(100)
      await runtime.listSessions({ ...ROUTE, threadId: 'session-metadata:cursor' })

      await expect(runtime.reaper.sweep()).resolves.toEqual(['thread-1'])
      expect(connections.last.terminated).toEqual({ reason: 'reaped' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not borrow a runtime pointed at another directory', async () => {
    const { runtime, connections } = build({
      initialize: async () => LISTING_INITIALIZE,
      newSession: async () => ({ sessionId: 'session-1' }),
      listSessions: async () => ({ sessions: [] }),
    })
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    await runtime.listSessions({
      providerId: 'cursor',
      threadId: 'session-metadata:cursor',
      workspaceId: 'C:/other',
      cwd: 'C:/other',
    })
    expect(connections.connections).toHaveLength(2)
    expect(connections.last.terminated).toEqual({ reason: 'disposed' })
  })

  it('falls back to a throwaway process when the agent never advertised session/list', async () => {
    // The live session's process claims no list support, so borrowing it is
    // not an option; the probe's does.
    let spawns = 0
    const { runtime, connections } = build(() => {
      const first = ++spawns === 1
      return {
        initialize: async () =>
          first ? { protocolVersion: 1, authMethods: [] } : LISTING_INITIALIZE,
        newSession: async () => ({ sessionId: 'session-1' }),
        listSessions: async () => ({ sessions: [] }),
      }
    })
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    await runtime.listSessions({ ...ROUTE, threadId: 'session-metadata:cursor' })
    expect(connections.connections).toHaveLength(2)
  })
})

describe('AgentRuntime provider health', () => {
  it('does not mark a provider dead because one of its sessions exited', async () => {
    let counter = 0
    const { runtime, connections } = build(() => ({
      newSession: async () => ({ sessionId: `session-${++counter}` }),
    }))
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-2' })
    expect(runtime.health.health('cursor').runtime).toMatchObject({
      state: 'running',
      liveProcesses: 2,
    })

    await connections.connections[0]?.crash(1)

    await vi.waitFor(() => {
      const health = runtime.health.health('cursor')
      expect(health.runtime.state).toBe('degraded')
      expect(health.runtime.liveProcesses).toBe(1)
      expect(health.runtime.lastUnexpectedExit).toMatchObject({ threadId: 'thread-1' })
    })
  })

  it('reports the last process dying as a provider failure', async () => {
    const { runtime, connections } = build({ newSession: async () => ({ sessionId: 'session-1' }) })
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    await connections.last.crash(1)
    await vi.waitFor(() => expect(runtime.health.health('cursor').runtime.state).toBe('failed'))
  })

  it('adopts the bootstrap probe rather than spawning a second CLI for health', async () => {
    const { runtime } = build({
      initialize: async () => ({
        protocolVersion: 1,
        agentInfo: { name: 'cursor-agent', version: '2026.07.23' },
        authMethods: [],
      }),
    })
    await runtime.probeProvider({ ...ROUTE, threadId: 'desktop-bootstrap:cursor' })
    const health = runtime.health.health('cursor')
    expect(health.install).toMatchObject({ state: 'installed', version: '2026.07.23' })
    expect(health.auth.state).toBe('authenticated')
    expect(health.lastProbe?.outcome).toBe('ok')
  })

  /** Replays `apps/desktop/src/main/index.ts`'s launch order. The regression
   * this locks down: constructing the host started the health loop, whose boot
   * sweep registered a cursor probe *before* the bootstrap could, and
   * `beginProbe` has no reciprocal guard — so every launch spawned two
   * `cursor-agent` processes for one handshake. The fix is ordering, and it
   * depends on `probeProvider` registering its adoption synchronously, which is
   * exactly what this asserts by not awaiting it before `health.start()`. */
  it('spawns one CLI per provider at launch, not two for the bootstrapped one', async () => {
    const { runtime, connections } = build({
      initialize: async () => ({
        protocolVersion: 1,
        agentInfo: { name: 'cursor-agent', version: '2026.07.23' },
        agentCapabilities: { sessionCapabilities: { list: {} } },
        authMethods: [],
      }),
      listSessions: async () => ({ sessions: [] }),
    })

    // --- AgentHost constructor: probe cwd is known, health loop is NOT started
    runtime.setDefaultProbeCwd('C:/workspace')
    // --- index.ts: bootstrap first, deliberately un-awaited...
    const bootstrap = runtime.probeProvider({
      ...ROUTE,
      threadId: 'desktop-bootstrap:cursor',
    })
    // --- ...then the health loop, which must adopt it rather than duplicate it
    runtime.health.start()

    await bootstrap
    // Let the monitor's one-slot probe queue drain.
    await vi.waitFor(() => expect(runtime.health.health('opencode').lastProbe?.outcome).toBe('ok'))

    const spawned = connections.connections.map((connection) => connection.spec.providerId)
    expect(spawned.filter((providerId) => providerId === 'cursor')).toHaveLength(1)
    // The provider nobody bootstrapped still gets its badge populated.
    expect(spawned.filter((providerId) => providerId === 'opencode')).toHaveLength(1)
    expect(runtime.health.health('cursor').lastProbe?.outcome).toBe('ok')

    runtime.dispose()
  })
})

describe('AgentRuntime provider catalogs', () => {
  const HANDSHAKE = {
    protocolVersion: 1,
    agentInfo: { name: 'cursor-agent', version: '2026.07.23' },
    agentCapabilities: { promptCapabilities: { image: true } },
    authMethods: [],
  }
  const LISTING = { models: [{ value: 'composer-2.5', name: 'Composer 2.5' }] }
  const CATALOG = { availableModels: [{ id: 'composer-2.5', displayName: 'Composer 2.5' }] }

  /** Cursor only: the other two providers' probes are not what is under test,
   * and OpenCode's would run its real CLI. */
  function buildCursor(wire: FakeWire) {
    const connections = new FakeConnectionFactory(wire)
    const runtime = new AgentRuntime({ emitEvent: () => undefined, log: vi.fn() }, { cursor } as never, {
      connections,
    })
    const heard: Array<{ providerId: string; catalog: unknown }> = []
    runtime.onProviderCatalog((providerId, catalog) => heard.push({ providerId, catalog }))
    return { runtime, connections, heard }
  }

  it('learns the models of a provider nobody has opened, from the health probe', async () => {
    // Cursor names its modes only on a session, which it forgets unprompted.
    const newSession = vi.fn(async () => ({
      sessionId: 'never-prompted',
      modes: { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }] },
    }))
    const { runtime, connections, heard } = buildCursor({
      initialize: async () => HANDSHAKE,
      request: async () => LISTING,
      newSession,
    })
    runtime.setDefaultProbeCwd('C:/workspace')
    runtime.health.start()

    await vi.waitFor(() => expect(runtime.health.report('cursor').refreshing).toBe(false))
    expect(runtime.providerModels()).toEqual({ cursor: CATALOG })
    expect(runtime.health.health('cursor').models.models).toEqual(CATALOG.availableModels)
    // The handshake's answer and the catalog arrive as they are learned.
    expect(heard).toEqual([
      {
        providerId: 'cursor',
        catalog: {
          agentInfo: HANDSHAKE.agentInfo,
          promptCapabilities: { image: true, audio: false, embeddedContext: false },
        },
      },
      {
        providerId: 'cursor',
        catalog: {
          models: CATALOG,
          // In the shared levels' terms, with the default in force.
          modes: expect.objectContaining({
            currentModeId: 'full-access',
            availableModes: [
              expect.objectContaining({ id: 'full-access' }),
              expect.objectContaining({ id: 'accept-edits' }),
              expect.objectContaining({ id: 'supervised' }),
            ],
          }),
        },
      },
    ])
    // One process answered every question, with one session it never prompted.
    expect(connections.connections).toHaveLength(1)
    expect(newSession).toHaveBeenCalledTimes(1)
    await runtime.shutdown()
  })

  it('probes as soon as the host learns a directory after boot', async () => {
    const { runtime, connections } = buildCursor({
      initialize: async () => HANDSHAKE,
      request: async () => LISTING,
    })
    runtime.health.start()
    expect(connections.connections).toHaveLength(0)

    runtime.setDefaultProbeCwd('C:/workspace')
    await vi.waitFor(() => expect(runtime.health.health('cursor').lastProbe?.outcome).toBe('ok'))
    expect(connections.last.spec.cwd).toBe('C:/workspace')
    await runtime.shutdown()
  })

  it('keeps a catalog it read when a later probe cannot say', async () => {
    const request = vi.fn().mockResolvedValueOnce(LISTING).mockResolvedValue({ models: [] })
    const { runtime, heard } = buildCursor({
      initialize: async () => HANDSHAKE,
      request,
      newSession: async () => ({ sessionId: 'probe-session' }),
    })
    const first = runtime['probes'].create('cursor', 'C:/workspace')
    await first.listModels('C:/workspace')
    const second = runtime['probes'].create('cursor', 'C:/workspace')
    await expect(second.listModels('C:/workspace')).resolves.toEqual({})

    expect(runtime.providerModels()).toEqual({ cursor: CATALOG })
    expect(heard.filter(({ catalog }) => 'models' in (catalog as object))).toHaveLength(1)
    await runtime.shutdown()
  })

  it('does not let a listener that throws fail the probe that told it', async () => {
    const { runtime } = buildCursor({ initialize: async () => HANDSHAKE, request: async () => LISTING })
    runtime.onProviderCatalog(() => {
      throw new Error('the host could not store it')
    })
    await expect(
      runtime.probeProvider({ ...ROUTE, threadId: 'desktop-bootstrap:cursor' }),
    ).resolves.toMatchObject({ result: { authenticated: true } })
    await runtime.shutdown()
  })

  it('takes the probe it was holding down with it', async () => {
    const { runtime, connections } = buildCursor({
      initialize: () => new Promise<never>(() => undefined),
    })
    runtime.setDefaultProbeCwd('C:/workspace')
    runtime.health.start()
    await vi.waitFor(() => expect(connections.connections).toHaveLength(1))

    await runtime.shutdown()
    expect(connections.last.terminated).toEqual({ reason: 'disposed' })
  })
})

describe('AgentRuntime lazy respawn and resume', () => {
  /** A Cursor-shaped process: one model option, read back from every write.
   * `sessions` records which session id each spawned process opened and how. */
  function resumableWire(options: { loadFails?: boolean } = {}) {
    const opened: Array<{ how: 'new' | 'load'; sessionId: string }> = []
    const writes: Array<{ configId: string; value: string | boolean }> = []
    let counter = 0
    const wire = (): FakeWire => {
      // Each process reports the model Cursor left on disk, not the one the
      // user chose — the stale-global-state case a respawn has to correct.
      let currentValue = 'composer-2.5'
      const configOptions = (): SessionConfigOption[] => [
        {
          type: 'select',
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue,
          options: [
            { value: 'claude-opus-5', name: 'Opus 5' },
            { value: 'composer-2.5', name: 'Composer 2.5' },
          ],
        },
      ]
      return {
        newSession: async () => {
          const sessionId = `session-${++counter}`
          opened.push({ how: 'new', sessionId })
          return { sessionId, configOptions: configOptions() }
        },
        loadSession: async (params: unknown) => {
          const sessionId = (params as { sessionId: string }).sessionId
          if (options.loadFails) throw new Error(`Session not found: ${sessionId}`)
          opened.push({ how: 'load', sessionId })
          return { configOptions: configOptions() }
        },
        setSessionConfigOption: async (params: unknown) => {
          const args = params as { configId: string; value: string }
          writes.push({ configId: args.configId, value: args.value })
          if (args.configId === 'model') currentValue = args.value
          return { configOptions: configOptions() }
        },
        prompt: async () => ({ stopReason: 'end_turn' }),
      }
    }
    return { wire, opened, writes }
  }

  function reapable(wire: (spec: AcpConnectionSpec) => FakeWire) {
    const events: AgentEvent[] = []
    const connections = new FakeConnectionFactory(wire)
    const runtime = new AgentRuntime(
      { emitEvent: (event) => events.push(event), log: vi.fn() },
      configs,
      // Everything idle is reapable, and the sweep is driven by hand.
      { connections, reaper: { idleMs: 0, schedule: () => ({ cancel: vi.fn() }) } },
    )
    return { runtime, events, connections }
  }

  it('respawns a reaped thread and reapplies the desired config on the new process', async () => {
    const { wire, opened, writes } = resumableWire()
    const { runtime, connections } = reapable(wire)
    const args = { ...ROUTE, threadId: 'thread-1', desiredConfig: { modelId: 'claude-opus-5' } }

    await runtime.ensureSession(args)
    expect(opened).toEqual([{ how: 'new', sessionId: 'session-1' }])
    expect(writes).toEqual([{ configId: 'model', value: 'claude-opus-5' }])

    await expect(runtime.reaper.sweep()).resolves.toEqual(['thread-1'])
    expect(connections.connections[0]?.terminated).toEqual({ reason: 'reaped' })

    // A model change on a thread whose process is gone used to throw. It now
    // respawns, resumes the same ACP session, and reconciles the remembered
    // selection against the *new* process's own read-back — without which the
    // turn would run on the `composer-2.5` Cursor restored from disk.
    await runtime.setModel({
      ...ROUTE,
      threadId: 'thread-1',
      sessionId: 'session-1',
      modelId: 'claude-opus-5',
    })

    expect(connections.connections).toHaveLength(2)
    expect(opened).toEqual([
      { how: 'new', sessionId: 'session-1' },
      { how: 'load', sessionId: 'session-1' },
    ])
    expect(writes).toEqual([
      { configId: 'model', value: 'claude-opus-5' },
      { configId: 'model', value: 'claude-opus-5' },
    ])
  })

  it('stops every live process of a provider, and each thread respawns on its next use', async () => {
    const { wire, opened } = resumableWire()
    const { runtime, connections } = reapable(wire)
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-2' })
    expect(connections.connections).toHaveLength(2)

    await expect(runtime.stopProviderRuntimes(ROUTE.providerId)).resolves.toBe(2)
    expect(connections.connections.map((connection) => connection.terminated)).toEqual([
      { reason: 'credential_changed' },
      { reason: 'credential_changed' },
    ])
    await expect(runtime.stopProviderRuntimes(ROUTE.providerId)).resolves.toBe(0)

    await runtime.setModel({
      ...ROUTE,
      threadId: 'thread-1',
      sessionId: 'session-1',
      modelId: 'claude-opus-5',
    })
    expect(connections.connections).toHaveLength(3)
    expect(opened.at(-1)).toEqual({ how: 'load', sessionId: 'session-1' })
  })

  it('refuses to start a session on a held provider, and starts one once released', async () => {
    const { wire, opened } = resumableWire()
    const { runtime, connections } = reapable(wire)
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    const release = runtime.holdProvider(ROUTE.providerId, 'Sign-in is changing; try again.')
    expect(runtime.isProviderHeld(ROUTE.providerId)).toBe(true)
    // A live process is not the hold's business; stopping it is.
    await expect(runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })).resolves.toBeDefined()
    await runtime.stopProviderRuntimes(ROUTE.providerId)

    // A respawn (a model change on the stopped thread) and a fresh chat are refused.
    await expect(
      runtime.setModel({
        ...ROUTE,
        threadId: 'thread-1',
        sessionId: 'session-1',
        modelId: 'claude-opus-5',
      }),
    ).rejects.toMatchObject({ name: 'ProviderHeldError', message: 'Sign-in is changing; try again.' })
    await expect(runtime.ensureSession({ ...ROUTE, threadId: 'thread-2' })).rejects.toBeInstanceOf(
      ProviderHeldError,
    )
    expect(connections.connections).toHaveLength(1)

    // Holds nest; the last release opens the provider again.
    const second = runtime.holdProvider(ROUTE.providerId, 'again')
    release()
    release()
    expect(runtime.isProviderHeld(ROUTE.providerId)).toBe(true)
    second()
    expect(runtime.isProviderHeld(ROUTE.providerId)).toBe(false)
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-2' })
    expect(connections.connections).toHaveLength(2)
    expect(opened.at(-1)?.how).toBe('new')
  })

  it('falls back to session/new when the reaped session was never prompted', async () => {
    // `session/load` answers "Session not found" for a session that was
    // created but never prompted, so resume cannot assume load works.
    const { wire, opened } = resumableWire({ loadFails: true })
    const { runtime } = reapable(wire)
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    await runtime.reaper.sweep()

    await expect(
      runtime.setConfigOption({
        ...ROUTE,
        threadId: 'thread-1',
        sessionId: 'session-1',
        configId: 'model',
        value: 'claude-opus-5',
      }),
    ).resolves.toBeUndefined()

    expect(opened).toEqual([
      { how: 'new', sessionId: 'session-1' },
      { how: 'new', sessionId: 'session-2' },
    ])
  })

  it('never reaps a thread with a turn in flight, however long it runs', async () => {
    let release: (() => void) | undefined
    const blocked = new Promise<void>((resolve) => (release = resolve))
    const { runtime, connections } = reapable(() => ({
      newSession: async () => ({ sessionId: 'session-1' }),
      prompt: async () => {
        await blocked
        return { stopReason: 'end_turn' }
      },
    }))

    const turn = runtime.prompt({ ...ROUTE, threadId: 'thread-1', prompt: PROMPT })
    await vi.waitFor(() => expect(connections.connections).toHaveLength(1))

    await expect(runtime.reaper.sweep()).resolves.toEqual([])
    expect(connections.last.terminated).toBeUndefined()

    release?.()
    await turn
    // Once the turn is over the same runtime becomes reapable.
    await expect(runtime.reaper.sweep()).resolves.toEqual(['thread-1'])
  })

  it('does not spawn a process just to cancel a thread that has none', async () => {
    const { runtime, connections } = reapable(() => ({
      newSession: async () => ({ sessionId: 'session-1' }),
    }))
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    await runtime.reaper.sweep()

    await expect(
      runtime.cancel({ ...ROUTE, threadId: 'thread-1', sessionId: 'session-1' }),
    ).resolves.toBeUndefined()
    expect(connections.connections).toHaveLength(1)
  })

  it('waits for every child, including one mid-turn, before shutdown resolves', async () => {
    let release: (() => void) | undefined
    const blocked = new Promise<void>((resolve) => (release = resolve))
    let counter = 0
    const { runtime, connections } = reapable(() => ({
      newSession: async () => ({ sessionId: `session-${++counter}` }),
      prompt: async () => {
        await blocked
        return { stopReason: 'end_turn' }
      },
    }))
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    let turnSettled = false
    const turn = runtime.prompt({ ...ROUTE, threadId: 'thread-2', prompt: PROMPT }).then(
      () => (turnSettled = true),
      () => (turnSettled = true),
    )
    await vi.waitFor(() => expect(connections.connections).toHaveLength(2))

    await runtime.shutdown()

    // A quit is a quit: the mid-turn runtime is terminated too, and shutdown
    // does not sit waiting for a turn that could run for minutes.
    expect(turnSettled).toBe(false)
    expect(connections.connections.map((child) => child.terminated)).toEqual([
      { reason: 'disposed' },
      { reason: 'disposed' },
    ])
    release?.()
    await turn
  })
})

describe('AgentRuntime provider dispatch', () => {
  /** The dispatch keys on `ProviderConfig.kind` and never on the id, so a
   * claude-kind config wearing an ACP provider's id is the sharpest available
   * test: if the runtime ever looked at the id it would take the wrong arm. */
  const claudeKindUnderAcpId: ProviderConfig = { ...claude, id: 'cursor' }

  function buildWith(config: ProviderConfig) {
    const connections = new FakeConnectionFactory({
      newSession: async () => ({ sessionId: 'session-1' }),
    })
    const runtime = new AgentRuntime(
      { emitEvent: () => undefined, log: vi.fn() },
      { cursor: config, opencode, claude, codex, antigravity },
      { connections },
    )
    return { runtime, connections }
  }

  it('drives an acp-kind provider over the ACP transport', async () => {
    const { runtime, connections } = buildWith(cursor)
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    // The spawned command is the proof: it comes from `AcpProviderConfig.
    // command`, which only the ACP implementation reads.
    expect(connections.last.spec.command).toBe(cursor.command.bin)
  })

  /** A path that cannot exist, so the Claude arm fails at binary resolution
   * before it can reach for the SDK. That failure is the signal: the ACP arm
   * would have spawned `cursor.command.bin` and never looked at
   * `CLAUDE_CODE_BIN` at all. */
  function withMissingClaudeBinary(): void {
    vi.stubEnv('CLAUDE_CODE_BIN', 'C:/nowhere/claude-does-not-exist.exe')
  }

  it('drives a claude-kind provider through the SDK arm, not the ACP transport', async () => {
    withMissingClaudeBinary()
    const { runtime, connections } = buildWith(claudeKindUnderAcpId)
    await expect(runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })).rejects.toThrow(
      /CLAUDE_CODE_BIN/,
    )
    // Nothing was spawned: falling through to ACP would have started the
    // wrong CLI rather than failing.
    expect(connections.connections).toHaveLength(0)
    vi.unstubAllEnvs()
  })

  it('probes a claude-kind provider through the SDK arm, not the ACP transport', async () => {
    withMissingClaudeBinary()
    const { runtime, connections } = buildWith(claudeKindUnderAcpId)
    await expect(
      runtime.probeProvider({ ...ROUTE, threadId: 'desktop-bootstrap:cursor' }),
    ).rejects.toThrow(/CLAUDE_CODE_BIN/)
    expect(connections.connections).toHaveLength(0)
    vi.unstubAllEnvs()
  })
})

/** The turn-lifetime half of `isRecoverableError`.
 *
 * `forward` stamps every event with the thread's active assistant message id
 * and releases it on the terminal ones. It used to release on ANY `rpc_error`,
 * so a Claude Code `api_retry` — the CLI saying "that request failed, I am
 * retrying" — ended the turn as far as every consumer was concerned. The
 * retry then succeeded and every event it produced arrived with no
 * `messageId`, which both the Convex projector and the live renderer drop: the
 * answer was truncated on screen and in persisted history. */
describe('AgentRuntime recoverable errors', () => {
  const CLAUDE_ROUTE = {
    providerId: 'claude' as const,
    workspaceId: 'C:/workspace',
    cwd: 'C:/workspace',
  }

  function buildClaude() {
    // The resolver stats a real file and the runtime must not care which; the
    // test's own node binary exercises real resolution without requiring
    // Claude Code to be installed.
    vi.stubEnv('CLAUDE_CODE_BIN', process.execPath)
    const events: AgentEvent[] = []
    const claudeSdk = new FakeClaudeSdk()
    const runtime = new AgentRuntime(
      { emitEvent: (event) => events.push(event), log: vi.fn() },
      configs,
      { claudeSdk },
    )
    return { runtime, events, claudeSdk }
  }

  it('reads Claude usage limits through the runtime probe, and leaves nothing running', async () => {
    const { runtime, claudeSdk } = buildClaude()
    const result = await runtime.readUsageLimits({ ...CLAUDE_ROUTE, threadId: 'usage-limits:claude' })
    expect(result).toEqual({
      outcome: 'ok',
      reading: {
        windows: [
          expect.objectContaining({ id: 'five_hour', usedPercent: 37, resetsAt: '2026-11-03T14:20:00.000Z' }),
        ],
        extraUsage: null,
      },
    })
    expect(claudeSdk.last.closed).toBe(true)
    expect(claudeSdk.last.prompts).toEqual([])
    vi.unstubAllEnvs()
  })

  it('reports usage limits as unsupported where the SDK has no route', async () => {
    const { runtime, claudeSdk } = buildClaude()
    claudeSdk.prepare = (query) => {
      query.usageResponse = null
    }
    expect(
      await runtime.readUsageLimits({ ...CLAUDE_ROUTE, threadId: 'usage-limits:claude' }),
    ).toEqual({ outcome: 'unsupported' })
    vi.unstubAllEnvs()
  })

  it('keeps the assistant message id alive across an api_retry', async () => {
    const { runtime, events, claudeSdk } = buildClaude()
    const session = await runtime.ensureSession({ ...CLAUDE_ROUTE, threadId: 'thread-1' })
    const query = claudeSdk.last
    const turn = runtime.prompt({ ...CLAUDE_ROUTE, threadId: 'thread-1', prompt: PROMPT })
    await vi.waitFor(() => expect(query.prompts).toHaveLength(1))

    query.emitText('partial ')
    query.emitSystem('api_retry', session.sessionId, {
      error: 'Overloaded',
      attempt: 1,
      max_retries: 3,
    })
    // What the retry then produces. Before the fix this text carried no
    // messageId at all and was dropped by every consumer downstream.
    query.emitText('and the rest')
    query.emitResult({ sessionId: session.sessionId })
    await turn

    const started = events.find((event) => event.event === 'prompt_started')
    const retry = events.find((event) => event.event === 'rpc_error')
    expect(retry?.data).toMatchObject({ recoverable: true })
    const chunks = events.filter((event) => event.event === 'agent_message_chunk')
    expect(chunks).toHaveLength(2)
    for (const chunk of chunks) expect(chunk.messageId).toBe(started?.messageId)
    expect(events.find((event) => event.event === 'prompt_completed')?.messageId).toBe(
      started?.messageId,
    )
    vi.unstubAllEnvs()
  })

  /** The other half, over ACP: an `rpc_error` that says nothing about
   * recoverability is still terminal, so the guard cannot be a blanket
   * exemption for the whole event. Cursor and OpenCode both reach this path. */
  it('still releases the message id for an ordinary rpc_error', async () => {
    const events: AgentEvent[] = []
    const connections = new FakeConnectionFactory({
      newSession: async () => ({ sessionId: 'session-1' }),
      prompt: async () => {
        await connections.last.sessionUpdate({
          sessionId: 'session-1',
          update: { sessionUpdate: 'something_this_build_has_never_heard_of' },
        })
        await connections.last.sessionUpdate({
          sessionId: 'session-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } },
        })
        return { stopReason: 'end_turn' }
      },
    })
    const runtime = new AgentRuntime(
      { emitEvent: (event) => events.push(event), log: vi.fn() },
      configs,
      { connections },
    )
    await runtime.prompt({ ...ROUTE, threadId: 'thread-1', prompt: PROMPT })
    const failure = events.find((event) => event.event === 'rpc_error')
    expect(failure?.data).not.toMatchObject({ recoverable: true })
    expect(events.find((event) => event.event === 'agent_message_chunk')?.messageId).toBeUndefined()
  })
})

/** A subagent's events are filed in its own child session by `subtaskId`, so
 * they cannot share the parent turn's message, and a background subagent keeps
 * working after that message has closed. */
describe('AgentRuntime subagent messages', () => {
  const CLAUDE_ROUTE = {
    providerId: 'claude' as const,
    workspaceId: 'C:/workspace',
    cwd: 'C:/workspace',
    threadId: 'thread-1',
  }
  const AGENT = 'a59f0c2b3d4e5f601'

  function buildClaude() {
    vi.stubEnv('CLAUDE_CODE_BIN', process.execPath)
    const events: AgentEvent[] = []
    const claudeSdk = new FakeClaudeSdk()
    const runtime = new AgentRuntime(
      { emitEvent: (event) => events.push(event), log: vi.fn() },
      configs,
      { claudeSdk },
    )
    return { runtime, events, claudeSdk }
  }

  it("gives each run of a subagent its own message, apart from the turn's", async () => {
    const { runtime, events, claudeSdk } = buildClaude()
    await runtime.ensureSession(CLAUDE_ROUTE)
    const query = claudeSdk.last
    const turn = runtime.prompt({ ...CLAUDE_ROUTE, prompt: PROMPT })
    await vi.waitFor(() => expect(query.prompts).toHaveLength(1))
    query.emitAgentStarted(AGENT, 'toolu_agent', { is_backgrounded: true })
    query.emitAssistantBlocks([{ type: 'text', text: 'first' }], 'toolu_agent')
    query.emitResult()
    await turn
    // After the turn: the subagent is still on its first run.
    query.emitAssistantBlocks([{ type: 'text', text: 'second' }], 'toolu_agent')
    query.emitSystem('task_notification', query.sessionId, {
      task_id: AGENT,
      status: 'completed',
      output_file: '/tmp/out',
      summary: 'done',
    })
    // Revived: a new run, so a new message.
    query.emitAgentStarted(AGENT, 'toolu_send')
    query.emitAssistantBlocks([{ type: 'text', text: 'third' }], 'toolu_agent')
    await vi.waitFor(() =>
      expect(events.filter((event) => event.event === 'agent_message_chunk')).toHaveLength(3),
    )

    const turnMessage = events.find((event) => event.event === 'prompt_started')?.messageId
    const [first, second, third] = events.filter((event) => event.event === 'agent_message_chunk')
    expect(first?.subtaskId).toBe('toolu_agent')
    expect(first?.messageId).toBeDefined()
    expect(first?.messageId).not.toBe(turnMessage)
    expect(second?.messageId).toBe(first?.messageId)
    expect(third?.messageId).toBeDefined()
    expect(third?.messageId).not.toBe(first?.messageId)
    vi.unstubAllEnvs()
  })

  it('tags the resolution of a subagent permission like its request', async () => {
    const { runtime, events, claudeSdk } = buildClaude()
    // A mode that still asks: a session started with none runs in bypass.
    await runtime.ensureSession({ ...CLAUDE_ROUTE, desiredConfig: { modeId: 'acceptEdits' } })
    const query = claudeSdk.last
    query.emitAgentStarted(AGENT, 'toolu_agent')
    await vi.waitFor(() =>
      expect(events.some((event) => event.event === 'subtask_update')).toBe(true),
    )
    query.useTool('Bash', { command: 'npm test' }, { agentID: AGENT })
    await vi.waitFor(() =>
      expect(events.some((event) => event.event === 'permission_request')).toBe(true),
    )
    const request = events.find((event) => event.event === 'permission_request')
    runtime.respondPermission({
      providerId: 'claude',
      requestId: (request?.data as { requestId: string }).requestId,
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    })
    expect(request?.subtaskId).toBe('toolu_agent')
    expect(events.find((event) => event.event === 'permission_resolved')?.subtaskId).toBe(
      'toolu_agent',
    )
    vi.unstubAllEnvs()
  })
})

/** An `AgentRuntime` whose Codex processes are fakes, one per start, kept in
 * start order. */
function buildCodex(
  options: { onTurn?: (turn: FakeCodexTurn) => void; startDelayMs?: number } = {},
) {
  const servers: FakeCodexAppServer[] = []
  /** The most app-servers ever alive at once. */
  let peak = 0
  const codexStart: CodexStarter = async () => {
    if (options.startDelayMs)
      await new Promise((resolve) => setTimeout(resolve, options.startDelayMs))
    const server = new FakeCodexAppServer()
    server.respond('model/list', { data: [], nextCursor: null }).serveThreads(options.onTurn)
    server.respond('thread/name/set', {})
    server.respond('thread/archive', {})
    servers.push(server)
    peak = Math.max(peak, servers.filter((each) => !each.exited).length)
    const client = new CodexAppServerClient(server, {
      log: vi.fn(),
      terminateGraceMs: 50,
      requestTimeoutMs: 2_000,
      exitDrainMs: 10,
    })
    await client.initialize({ clientVersion: 'test' })
    return client
  }
  const runtime = new AgentRuntime({ emitEvent: vi.fn(), log: vi.fn() }, configs, {
    codexStart,
    timeouts: { interruptGraceMs: 200 },
  })
  return { runtime, servers, peak: () => peak }
}

const CODEX = { providerId: 'codex' as const, workspaceId: '/work', cwd: '/work' }

describe('AgentRuntime Codex titles and deletion', () => {
  it('gives a live thread a new title, and a thread with no process its title when it starts', async () => {
    const { runtime, servers } = buildCodex()
    // Nothing live: a rename starts no process.
    await runtime.setSessionTitle({ providerId: 'codex', threadId: 't1', title: 'Early' })
    expect(servers).toHaveLength(0)

    const { sessionId } = await runtime.ensureSession({ ...CODEX, threadId: 't1', title: 'First' })
    const first = await servers[0]!.nextRequest('thread/name/set')
    expect(first.params).toEqual({ threadId: sessionId, name: 'First' })

    await runtime.setSessionTitle({ providerId: 'codex', threadId: 't1', title: 'Second' })
    expect(servers[0]!.requests('thread/name/set').map((r) => r.params.name)).toEqual([
      'First',
      'Second',
    ])
    expect(servers).toHaveLength(1)
    await runtime.shutdown()
  })

  it('archives a deleted session’s thread on the process holding it, then stops it', async () => {
    const { runtime, servers } = buildCodex()
    const { sessionId } = await runtime.ensureSession({ ...CODEX, threadId: 't1' })
    await runtime.retireSession({ ...CODEX, threadId: 't1', sessionId })
    expect(servers).toHaveLength(1)
    expect(servers[0]!.requests('thread/archive')[0]!.params).toEqual({ threadId: sessionId })
    expect(servers[0]!.exited).toBe(true)
  })

  it('archives on the Codex service process when no runtime holds the thread', async () => {
    const { runtime, servers } = buildCodex()
    await runtime.retireSession({ ...CODEX, threadId: 't2', sessionId: 'stored' })
    expect(servers).toHaveLength(1)
    expect(servers[0]!.requests('thread/start')).toHaveLength(0)
    expect(servers[0]!.requests('thread/archive')[0]!.params).toEqual({ threadId: 'stored' })
    // Work outside sessions: the service process, kept for the next question.
    expect(runtime.codexService('codex')!.status.state).toBe('running')
    await runtime.shutdown()
    expect(servers[0]!.exited).toBe(true)
  })

  it('logs an archive the service process cannot do, and retires the thread anyway', async () => {
    const log = vi.fn()
    const runtime = new AgentRuntime({ emitEvent: vi.fn(), log }, configs, {
      codexStart: async () => {
        throw Object.assign(new Error('codex not found'), { code: 'ENOENT' })
      },
    })
    await expect(
      runtime.retireSession({ ...CODEX, threadId: 't2', sessionId: 'stored' }),
    ).resolves.toBeUndefined()
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Could not archive the deleted session with its provider' }),
    )
    await runtime.shutdown()
  })

  it('only stops the process of a provider that keeps no archive', async () => {
    const { runtime, connections } = build(sequentialSessions())
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    await runtime.retireSession({ ...ROUTE, threadId: 'thread-1', sessionId: 'session-1' })
    expect(connections.connections).toHaveLength(1)
    // Stopped: the thread's next use needs a process of its own again.
    await runtime.ensureSession({ ...ROUTE, threadId: 'thread-1' })
    expect(connections.connections).toHaveLength(2)
  })

  it('archives on a runtime still starting once it is up, never in a second process', async () => {
    const { runtime, servers } = buildCodex({ startDelayMs: 30 })
    const starting = runtime.ensureSession({ ...CODEX, threadId: 't1' })
    starting.catch(() => undefined)
    // Deleted before its first start has finished: no provider session id yet.
    await runtime.retireSession({ ...CODEX, threadId: 't1' })
    const { sessionId } = await starting
    expect(servers).toHaveLength(1)
    expect(servers[0]!.requests('thread/archive')[0]!.params).toEqual({ threadId: sessionId })
    expect(servers[0]!.exited).toBe(true)
  })

  it('interrupts a running turn before archiving its thread', async () => {
    let turn: FakeCodexTurn | undefined
    const { runtime, servers } = buildCodex({ onTurn: (t) => (turn = t) })
    const { sessionId } = await runtime.ensureSession({ ...CODEX, threadId: 't1' })
    const server = servers[0]!
    server.respond('turn/interrupt', () => {
      setTimeout(() => turn!.interrupted(), 5)
      return {}
    })
    const prompting = runtime.prompt({ ...CODEX, threadId: 't1', sessionId, prompt: PROMPT })
    prompting.catch(() => undefined)
    await vi.waitFor(() => expect(turn).toBeDefined())

    await runtime.retireSession({ ...CODEX, threadId: 't1', sessionId })
    const methods = server.requests().map((request) => request.method)
    expect(methods).toContain('thread/archive')
    expect(methods.indexOf('turn/interrupt')).toBeGreaterThan(-1)
    expect(methods.indexOf('turn/interrupt')).toBeLessThan(methods.indexOf('thread/archive'))
  })

  it('archives many unloaded threads on one process', async () => {
    const { runtime, servers, peak } = buildCodex()
    await Promise.all(
      ['a', 'b', 'c'].map((id) =>
        runtime.retireSession({ ...CODEX, threadId: `t-${id}`, sessionId: `stored-${id}` }),
      ),
    )
    expect(peak()).toBe(1)
    expect(servers.flatMap((server) => server.requests('thread/archive')).map((r) => r.params)).toEqual([
      { threadId: 'stored-a' },
      { threadId: 'stored-b' },
      { threadId: 'stored-c' },
    ])
    expect(servers).toHaveLength(1)
    await runtime.shutdown()
    expect(servers.every((server) => server.exited)).toBe(true)
  })

  // Review: a runtime that went away between the look and the archive left
  // the thread unarchived.
  it('archives on the service process when the live runtime dies under the archive', async () => {
    const fakes = fakeCodexStarter((server, index) => {
      server.respond('model/list', { data: [], nextCursor: null }).serveThreads()
      if (index === 0)
        server.respond('thread/archive', () => {
          setTimeout(() => server.crash(), 1)
          return new Promise(() => undefined) as never
        })
      else server.respond('thread/archive', {})
    })
    const runtime = new AgentRuntime({ emitEvent: vi.fn(), log: vi.fn() }, configs, {
      codexStart: fakes.start,
      codexService: { setTimer: () => ({ cancel: () => undefined }) },
    })
    const { sessionId } = await runtime.ensureSession({ ...CODEX, threadId: 't1' })
    await runtime.retireSession({ ...CODEX, threadId: 't1', sessionId })
    expect(fakes.servers).toHaveLength(2)
    expect(fakes.servers[1]!.requests('thread/archive')[0]!.params).toEqual({ threadId: sessionId })
    await runtime.shutdown()
  })

  // Review: the decided cap of 8 live Codex runtimes.
  it('caps live Codex runtimes on their own, evicting the least recently used', async () => {
    const fakes = fakeCodexStarter((server) =>
      server.respond('model/list', { data: [], nextCursor: null }).serveThreads(),
    )
    const runtime = new AgentRuntime({ emitEvent: vi.fn(), log: vi.fn() }, configs, {
      codexStart: fakes.start,
      maxRuntimesByProvider: { codex: 2 },
    })
    for (const threadId of ['t1', 't2', 't3']) await runtime.ensureSession({ ...CODEX, threadId })
    expect(fakes.servers[0]!.exited).toBe(true)
    expect(fakes.servers.filter((server) => !server.exited)).toHaveLength(2)
    await runtime.shutdown()
  })

  it('starts nothing for a thread with no runtime and no provider session, or no archive', async () => {
    const codex = buildCodex()
    await codex.runtime.retireSession({ ...CODEX, threadId: 't1' })
    expect(codex.servers).toHaveLength(0)

    const acp = build(sequentialSessions())
    await acp.runtime.retireSession({ ...ROUTE, threadId: 'thread-1', sessionId: 'session-1' })
    expect(acp.connections.connections).toHaveLength(0)
  })
})

describe('AgentRuntime Codex service process', () => {
  function buildCodex(
    options: {
      setup?: Parameters<typeof fakeCodexStarter>[0]
      health?: AgentRuntimeOptions['health']
      service?: AgentRuntimeOptions['codexService']
      connections?: FakeConnectionFactory
    } = {},
  ) {
    const fakes = fakeCodexStarter(options.setup)
    const catalogs: Array<{ providerId: string; catalog: ProviderCatalog }> = []
    const runtime = new AgentRuntime(
      { emitEvent: () => undefined, log: vi.fn() },
      configs,
      {
        codexStart: fakes.start,
        codexService: { setTimer: () => ({ cancel: () => undefined }), ...options.service },
        ...(options.health ? { health: options.health } : {}),
        ...(options.connections ? { connections: options.connections } : {}),
      },
    )
    runtime.onProviderCatalog((providerId, catalog) => catalogs.push({ providerId, catalog }))
    return { runtime, fakes, catalogs }
  }
  const CODEX_ROUTE = { providerId: 'codex' as const, threadId: 'desktop-bootstrap:codex', cwd: '/work' }

  it('serves the boot probe and health from one process it owns, outside the session census', async () => {
    const { runtime, fakes, catalogs } = buildCodex()
    expect(runtime.codexService('cursor')).toBeUndefined()
    expect(fakes.servers).toHaveLength(0)

    const bootstrap = await runtime.probeProvider(CODEX_ROUTE)
    expect(bootstrap.models?.availableModels?.[0]?.id).toBe('gpt-6.2-sol')
    expect(catalogs.at(-1)).toMatchObject({ providerId: 'codex', catalog: { policy: {} } })
    await runtime.health.refresh('codex', 'user')
    expect(fakes.servers).toHaveLength(1)

    const health = runtime.health.health('codex')
    expect(health.auth).toMatchObject({ state: 'authenticated', accountLabel: 'user@example.com' })
    expect(health.update.state).toBe('current')
    expect(health.runtime).toMatchObject({ liveProcesses: 0, serviceProcesses: 1, state: 'never_started' })
    await runtime.shutdown()
    expect(fakes.last.exited).toBe(true)
  })

  it('tells health at once when Codex says it signed out', async () => {
    const { runtime, fakes } = buildCodex()
    await runtime.probeProvider(CODEX_ROUTE)
    fakes.last.notify('account/updated', { authMode: null, planType: null })
    await vi.waitFor(() =>
      expect(runtime.health.health('codex').auth).toMatchObject({
        state: 'unauthenticated',
        loginHint: 'codex login',
      }),
    )
    await runtime.shutdown()
  })

  // Review: signing back in left health signed out, because the update that
  // announced it dropped the account rather than saying it was back.
  it('tells health at once when Codex says it signed back in, then who', async () => {
    const { runtime, fakes } = buildCodex()
    await runtime.probeProvider(CODEX_ROUTE)
    fakes.last.notify('account/updated', { authMode: null, planType: null })
    await vi.waitFor(() =>
      expect(runtime.health.health('codex').auth.state).toBe('unauthenticated'),
    )
    fakes.last.respond('account/read', codexBuilders.buildAccountResponse({
      account: { type: 'chatgpt', email: 'back@example.com', planType: 'plus', workspaceName: null },
    }))
    fakes.last.notify('account/updated', { authMode: 'chatgpt', planType: 'plus' })
    await vi.waitFor(() =>
      expect(runtime.health.health('codex').auth).toEqual({
        state: 'authenticated',
        accountLabel: 'back@example.com',
      }),
    )
    await runtime.shutdown()
  })

  // Review: the health probe gave up (its abort) before the request timed out,
  // so every refresh waited out its budget on the same hung process.
  it('replaces a hung service process when the health probe is the one that gives up', async () => {
    let listed = 0
    const { runtime, fakes } = buildCodex({
      setup: (server, index) => {
        if (index === 0)
          server.respond('model/list', () => {
            listed += 1
            return listed === 1
              ? { data: [codexBuilders.buildModel('m', { isDefault: true })], nextCursor: null }
              : new Promise(() => undefined)
          })
      },
      health: { probeTimeoutMs: 150 },
      service: { hungAfterMs: 50 },
    })
    await runtime.probeProvider(CODEX_ROUTE)
    await expect(runtime.health.refresh('codex', 'user')).resolves.toMatchObject({
      lastProbe: { outcome: 'timeout' },
    })
    await vi.waitFor(() => expect(fakes.servers[0]!.exited).toBe(true))
    await expect(runtime.health.refresh('codex', 'user')).resolves.toMatchObject({
      lastProbe: { outcome: 'ok' },
    })
    expect(fakes.servers).toHaveLength(2)
    await runtime.shutdown()
  })

  // Review: the Codex probe skipped the one-slot queue even when it was about
  // to start a process, beside another provider's CLI.
  it('queues the Codex probe behind other CLIs unless its process is already up', async () => {
    let releaseCursor: () => void = () => undefined
    const connections = new FakeConnectionFactory(() => ({
      initialize: () =>
        new Promise((resolve) => {
          releaseCursor = () => resolve({ protocolVersion: 1, authMethods: [] })
        }),
    }))
    const { runtime, fakes } = buildCodex({ connections })
    runtime.setDefaultProbeCwd('/work')
    const cursor = runtime.health.refresh('cursor', 'user')
    const codexProbe = runtime.health.refresh('codex', 'user')
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Nothing is running for Codex, so it waits its turn.
    expect(fakes.servers).toHaveLength(0)
    releaseCursor()
    await Promise.all([cursor, codexProbe])
    expect(fakes.servers).toHaveLength(1)

    // Now its process is up: it answers while Cursor's CLI holds the queue.
    const cursorAgain = runtime.health.refresh('cursor', 'user')
    await expect(runtime.health.refresh('codex', 'user')).resolves.toMatchObject({
      lastProbe: { outcome: 'ok' },
    })
    expect(fakes.servers).toHaveLength(1)
    releaseCursor()
    await cursorAgain
    await runtime.shutdown()
  })
})

describe('AgentRuntime background tasks (CAL-272)', () => {
  /** A Codex session whose first turn leaves `sleep 300` (process 77)
   * running, on a Codex config that has or lacks `supportsBackgroundTasks`. */
  async function leftRunning(supportsBackgroundTasks: boolean) {
    const servers: FakeCodexAppServer[] = []
    const terminals = new Map<string, { threadId: string; itemId: string; command: string }>()
    const events: AgentEvent[] = []
    const codexStart: CodexStarter = async () => {
      const server = new FakeCodexAppServer()
      server
        .respond('model/list', { data: [], nextCursor: null })
        .serveThreads((turn) => {
          turn.itemStarted(
            codexBuilders.commandExecutionItem('sleep 300', { id: 'exec-sleep', processId: '77' }),
          )
          terminals.set('77', { threadId: turn.threadId, itemId: 'exec-sleep', command: 'sleep 300' })
          turn.completed()
        })
        .serveBackgroundTerminals(terminals)
      server.respond('thread/name/set', {})
      servers.push(server)
      const client = new CodexAppServerClient(server, {
        log: vi.fn(),
        terminateGraceMs: 50,
        requestTimeoutMs: 2_000,
        exitDrainMs: 10,
      })
      await client.initialize({ clientVersion: 'test' })
      return client
    }
    const runtime = new AgentRuntime(
      { emitEvent: (event) => events.push(event), log: vi.fn() },
      { ...configs, codex: { ...codex, capabilities: { ...codex.capabilities, supportsBackgroundTasks } } },
      { codexStart, timeouts: { interruptGraceMs: 200 } },
    )
    await runtime.prompt({ ...CODEX, threadId: 't1', prompt: PROMPT })
    return { runtime, servers, terminals, events }
  }

  it('reports a Codex background terminal and routes its stop to terminate', async () => {
    const { runtime, servers, terminals, events } = await leftRunning(true)
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'background_tasks_update',
          data: { tasks: [{ taskId: '77', kind: 'shell', description: 'sleep 300' }] },
        }),
      ),
    )
    await runtime.stopBackgroundTasks({ ...CODEX, threadId: 't1', taskIds: ['77'] })
    expect(servers[0]!.requests('thread/backgroundTerminals/terminate')).toHaveLength(1)
    expect(terminals.size).toBe(0)
    await runtime.shutdown()
  })

  it('routes no stop to a provider without supportsBackgroundTasks', async () => {
    const { runtime, servers, terminals } = await leftRunning(false)
    await runtime.stopBackgroundTasks({ ...CODEX, threadId: 't1' })
    expect(servers[0]!.requests('thread/backgroundTerminals/list')).toEqual([])
    expect(servers[0]!.requests('thread/backgroundTerminals/terminate')).toEqual([])
    expect(terminals.size).toBe(1)
    await runtime.shutdown()
  })
})

describe('AgentRuntime operation turns (CAL-268)', () => {
  const COMPACT: PromptInput = { text: '/compact', blocks: [{ type: 'text', text: '/compact' }] }

  it('runs an operation only on a provider that offers it', async () => {
    const { runtime, connections, events } = build(sequentialSessions())
    await expect(
      runtime.prompt({ ...ROUTE, threadId: 'thread-1', prompt: COMPACT, operation: { kind: 'compact' } }),
    ).rejects.toMatchObject({ name: 'CapabilityMissingError', capability: 'operations' })
    // Refused before anything started: no process, and the host is told why.
    expect(connections.connections).toHaveLength(0)
    expect(events.at(-1)).toMatchObject({ event: 'capability_missing', data: { capability: 'operations' } })
  })

  it('hands the operation to a Codex runtime in place of the prompt', async () => {
    let turn: FakeCodexTurn | undefined
    const fakes = fakeCodexStarter((server) =>
      server.respond('model/list', { data: [], nextCursor: null }).serveThreads((t) => (turn = t)),
    )
    const runtime = new AgentRuntime({ emitEvent: vi.fn(), log: vi.fn() }, configs, {
      codexStart: fakes.start,
      codexService: { setTimer: () => ({ cancel: () => undefined }) },
    })
    const route = { providerId: 'codex' as const, workspaceId: '/work', cwd: '/work', threadId: 't1' }
    const prompt = runtime.prompt({ ...route, prompt: COMPACT, operation: { kind: 'compact' } })
    await vi.waitFor(() => expect(turn).toBeDefined())
    turn!.compaction()
    turn!.completed()
    await prompt
    const server = fakes.servers[0]!
    expect(server.requests('thread/compact/start')).toHaveLength(1)
    expect(server.requests('turn/start')).toHaveLength(0)
    await runtime.shutdown()
  })
})
