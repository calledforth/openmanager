import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendEvent } from '../../backends/Backend.js'
import { AuthRequiredError } from '../../core/errors.js'
import { InteractionBroker } from '../../core/InteractionBroker.js'
import { PermissionBroker } from '../../core/PermissionBroker.js'
import { AcpProbeRuntimeImpl } from '../../session/AcpProbeRuntimeImpl.js'
import { AcpSessionRuntimeImpl } from '../../session/AcpSessionRuntimeImpl.js'
import type { SessionRuntimeSpec } from '../../session/SessionRuntime.js'
import {
  FakeConnectionFactory,
  type FakeAcpConnection,
  type FakeWire,
} from '../../session/test-connection.js'
import type { AgentToolsHost } from '../../tools/agent-tools.js'
import type { AcpProviderConfig } from '../index.js'
import { antigravity, ANTIGRAVITY_DEFAULT_MODEL, antigravityProfilePaths } from './index.js'
import { readAntigravityCatalog } from './models.js'

/** agy 1.5.21's own `initialize` answer, as recorded against the real CLI. */
const INITIALIZE = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
    auth: { logout: {} },
    _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
  },
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.21' },
  authMethods: [
    { id: 'oauth-personal', name: 'Log in with Google' },
    { id: 'oauth-business', name: 'Log in with Gemini Enterprise' },
    { id: 'gemini-api-key', name: 'Gemini API key' },
    { id: 'agent-platform', name: 'Gemini Enterprise Agent Platform' },
  ],
}

const MODEL_OPTION = {
  id: 'model',
  name: 'Model',
  type: 'select',
  currentValue: 'gemini-fast',
  options: [
    { value: 'gemini-fast', name: 'Gemini Fast' },
    { value: 'gemini-pro', name: 'Gemini Pro' },
  ],
}
const THINKING_OPTION = {
  id: 'thinking',
  name: 'Thinking',
  category: 'thought_level',
  type: 'select',
  currentValue: 'high',
  options: [
    { value: 'low', name: 'Low' },
    { value: 'high', name: 'High' },
  ],
}
const MODES = {
  currentModeId: 'default',
  availableModes: [
    { id: 'default', name: 'Default' },
    { id: 'auto_edit', name: 'Auto edit' },
    { id: 'yolo', name: 'YOLO' },
  ],
}

class SignInRequired extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
  }
}

let stateDir: string
let home: string
let cwd: string

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'om-agy-state-'))
  home = mkdtempSync(join(tmpdir(), 'om-agy-home-'))
  cwd = mkdtempSync(join(tmpdir(), 'om-agy-cwd-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('ACP_ANTIGRAVITY_BIN', 'agy-under-test')
  vi.stubEnv('GEMINI_API_KEY', 'should-not-leak')
  vi.stubEnv('google_cloud_project', 'should-not-leak')
})

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of [stateDir, home, cwd]) rmSync(dir, { recursive: true, force: true })
})

function build(
  wire: FakeWire,
  options: {
    config?: AcpProviderConfig
    spec?: Partial<SessionRuntimeSpec>
    agentTools?: AgentToolsHost
  } = {},
) {
  const events: BackendEvent[] = []
  const permissions = new PermissionBroker(() => undefined)
  const interactions = new InteractionBroker(() => undefined)
  const connections = new FakeConnectionFactory({
    initialize: async () => INITIALIZE,
    authenticate: async () => ({}),
    newSession: async () => ({
      sessionId: 'session-1',
      modes: MODES,
      configOptions: [MODEL_OPTION, THINKING_OPTION],
    }),
    ...wire,
  })
  const log = vi.fn()
  const runtime = new AcpSessionRuntimeImpl(
    { threadId: 'thread-1', workspaceId: 'ws', cwd, providerId: 'antigravity', ...options.spec },
    {
      config: options.config ?? antigravity,
      host: {
        log,
        onSessionTitle: vi.fn(),
        stateDir,
        ...(options.agentTools ? { agentTools: options.agentTools } : {}),
      },
      permissions,
      interactions,
      connections,
    },
  )
  runtime.events((event) => events.push(event))
  const child = () => connections.last as FakeAcpConnection
  return { runtime, events, connections, child, log, permissions, interactions }
}

const of = (events: BackendEvent[], name: string) => events.filter((event) => event.event === name)

describe('Antigravity launch', () => {
  it('runs the CLI against the isolated profile, with credentials taken out', async () => {
    const { runtime, child } = build({})
    await runtime.start()
    const { root, geminiDir } = antigravityProfilePaths(stateDir)
    expect(geminiDir).toBe(join(root, '.gemini'))
    const spec = child().spec
    expect(spec.command).toBe('agy-under-test')
    expect(spec.args).toEqual([
      'acp',
      '--gemini-dir',
      geminiDir,
      '--app-data-dir',
      'antigravity-acp',
    ])
    expect(spec.env.GEMINI_HOME).toBe(geminiDir)
    expect(spec.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    expect(spec.env.AGY_ACP_FORCE_FILE_STORAGE).toBe('1')
    expect(spec.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(spec.env.SSH_CONNECTION).toBeTruthy()
    expect(spec.env.GEMINI_API_KEY).toBeUndefined()
    expect(spec.env.google_cloud_project).toBeUndefined()
    // The agent's tools run the user's own commands: their home is theirs.
    expect(spec.env.HOME).toBe(home)
    const settings = readFileSync(join(geminiDir, 'antigravity-acp', 'settings.json'), 'utf8')
    expect(JSON.parse(settings)).toEqual({ auth: { type: 'oauth-personal' } })
    if (process.platform !== 'win32') {
      expect(statSync(geminiDir).mode & 0o777).toBe(0o700)
      expect(statSync(root).mode & 0o777).toBe(0o700)
    }
  })

  it("links the user's own skills into the profile", async () => {
    const skills = join(home, '.gemini', 'config', 'skills')
    mkdirSync(skills, { recursive: true })
    writeFileSync(join(skills, 'marker.md'), 'skill')
    writeFileSync(join(home, '.gemini', 'GEMINI.md'), 'rules')
    const { runtime } = build({})
    await runtime.start()
    const { geminiDir } = antigravityProfilePaths(stateDir)
    expect(readFileSync(join(geminiDir, 'config', 'skills', 'marker.md'), 'utf8')).toBe('skill')
    expect(readFileSync(join(geminiDir, 'GEMINI.md'), 'utf8')).toBe('rules')
  })

  it('introduces itself honestly and never offers to write files', async () => {
    const initialize = vi.fn(async () => INITIALIZE)
    const { runtime } = build({ initialize })
    await runtime.start()
    expect(initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        clientInfo: expect.objectContaining({ name: 'openmanager', title: 'OpenManager' }),
        clientCapabilities: expect.objectContaining({
          fs: { readTextFile: true, writeTextFile: false },
          terminal: false,
        }),
      }),
    )
  })
})

describe('Antigravity sign-in', () => {
  it('authenticates with Google sign-in before opening a session', async () => {
    const authenticate = vi.fn(async () => ({}))
    const { runtime } = build({ authenticate })
    await runtime.start()
    expect(authenticate).toHaveBeenCalledWith({ methodId: 'oauth-personal' })
  })

  it('turns "No browser is available here" into sign-in required, naming the command', async () => {
    const { runtime, events } = build({
      authenticate: async () => {
        throw new SignInRequired(
          -32603,
          'No browser is available here (this is a remote (SSH) session). Run `agy acp --login`.',
        )
      },
    })
    const failure = await runtime.start().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AuthRequiredError)
    const hint = (failure as AuthRequiredError).loginHint
    const { geminiDir } = antigravityProfilePaths(stateDir)
    expect(hint).toContain('--login')
    expect(hint).toContain(geminiDir)
    expect(hint).toContain('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1')
    expect(of(events, 'auth_required')).toHaveLength(1)
  })

  it('reads -32000 from a session method as sign-in required', async () => {
    const { runtime } = build({
      newSession: async () => {
        throw new SignInRequired(-32000, 'Authentication required')
      },
    })
    await expect(runtime.start()).rejects.toBeInstanceOf(AuthRequiredError)
  })

  it('does not read any other internal error as sign-in', async () => {
    const { runtime } = build({
      newSession: async () => {
        throw new SignInRequired(-32603, 'database is locked')
      },
    })
    const failure = await runtime.start().catch((error: unknown) => error)
    expect(failure).not.toBeInstanceOf(AuthRequiredError)
  })
})

describe('Antigravity session instructions and reopening', () => {
  it('sends the instructions as the system prompt, not ahead of the first message', async () => {
    const newSession = vi.fn(async () => ({ sessionId: 'session-1' }))
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn' }))
    const { runtime } = build(
      { newSession, prompt },
      { spec: { instructions: 'Use the scratchpad.' } },
    )
    await runtime.prompt({ prompt: { text: 'hi', blocks: [{ type: 'text', text: 'hi' }] } })
    expect(newSession).toHaveBeenCalledWith(
      expect.objectContaining({
        _meta: { antigravity: { systemPrompt: { append: 'Use the scratchpad.' } } },
      }),
    )
    expect(prompt).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: [{ type: 'text', text: 'hi' }] }),
    )
  })

  it('falls back to the first message when the CLI does not take a system prompt', async () => {
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn' }))
    const { runtime } = build(
      {
        initialize: async () => ({ ...INITIALIZE, agentCapabilities: { loadSession: true } }),
        prompt,
      },
      { spec: { instructions: 'Use the scratchpad.' } },
    )
    await runtime.prompt({ prompt: { text: 'hi', blocks: [{ type: 'text', text: 'hi' }] } })
    const sent = (prompt.mock.calls[0] as unknown as [{ prompt: Array<{ text: string }> }])[0]
    expect(sent.prompt).toHaveLength(2)
    expect(sent.prompt[0]!.text).toContain('Use the scratchpad.')
  })

  it('reopens a stored session with session/resume, carrying the instructions again', async () => {
    const resumeSession = vi.fn(async () => ({ modes: MODES, configOptions: [MODEL_OPTION] }))
    const loadSession = vi.fn()
    const { runtime, events } = build(
      { resumeSession, loadSession },
      { spec: { sessionId: 'stored-1', instructions: 'Be brief.' } },
    )
    const result = await runtime.start()
    expect(result).toMatchObject({ sessionId: 'stored-1', state: 'loaded' })
    expect(loadSession).not.toHaveBeenCalled()
    expect(resumeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'stored-1',
        _meta: { antigravity: { systemPrompt: { append: 'Be brief.' } } },
      }),
    )
    expect(of(events, 'session_loaded')).toHaveLength(1)
  })

  it('opens a new session when the stored one is unknown', async () => {
    const newSession = vi.fn(async () => ({ sessionId: 'fresh' }))
    const { runtime } = build(
      {
        resumeSession: async () => {
          throw new Error('Session not found: stored-1')
        },
        newSession,
      },
      { spec: { sessionId: 'stored-1' } },
    )
    expect(await runtime.start()).toMatchObject({ sessionId: 'fresh', state: 'created' })
  })

  it('uses session/load when the CLI does not advertise resume', async () => {
    const loadSession = vi.fn(async () => ({}))
    const { runtime } = build(
      {
        initialize: async () => ({ ...INITIALIZE, agentCapabilities: { loadSession: true } }),
        loadSession,
      },
      { spec: { sessionId: 'stored-1' } },
    )
    await runtime.start()
    expect(loadSession).toHaveBeenCalledOnce()
  })
})

describe('Antigravity modes and permissions', () => {
  const COMMAND = {
    toolCall: { toolCallId: 'call-1', kind: 'execute', title: 'Run command?' },
    options: [
      { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  }

  it('runs Full access as the CLI default and answers its requests itself', async () => {
    const setSessionMode = vi.fn(async () => ({}))
    const { runtime, child, events } = build({ setSessionMode })
    await runtime.start()
    await runtime.setMode('yolo')
    expect(setSessionMode).toHaveBeenCalledWith({ sessionId: 'session-1', modeId: 'default' })
    const reported = of(events, 'current_mode_update').at(-1)?.data as { currentModeId: string }
    expect(reported.currentModeId).toBe('yolo')
    const answer = await child().requestPermission({ sessionId: 'session-1', ...COMMAND })
    expect(answer).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    expect(of(events, 'permission_request')).toHaveLength(0)
  })

  it('lists the emulated modes beside the CLI', async () => {
    const { runtime, events } = build({
      newSession: async () => ({
        sessionId: 'session-1',
        modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
      }),
    })
    await runtime.start()
    const created = of(events, 'session_created')[0]?.data as {
      modes: { availableModes: Array<{ id: string }> }
    }
    expect(created.modes.availableModes.map((mode) => mode.id)).toEqual([
      'default',
      'auto_edit',
      'yolo',
    ])
  })

  it('Accept edits allows edits and still asks for commands', async () => {
    const { runtime, child, events } = build({ setSessionMode: async () => ({}) })
    await runtime.start()
    await runtime.setMode('auto_edit')
    await child().sessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'edit-1',
        title: 'Edit a.ts',
        kind: 'edit',
      },
    })
    const edit = await child().requestPermission({
      sessionId: 'session-1',
      toolCall: { toolCallId: 'edit-1', title: 'Run edit?' },
      options: COMMAND.options,
    })
    expect(edit).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    void child().requestPermission({ sessionId: 'session-1', ...COMMAND })
    await vi.waitFor(() => expect(of(events, 'permission_request')).toHaveLength(1))
  })

  it('leaves the emulation when the CLI moves itself to another mode', async () => {
    const { runtime, child, events } = build({ setSessionMode: async () => ({}) })
    await runtime.start()
    await runtime.setMode('yolo')
    await child().sessionUpdate({
      sessionId: 'session-1',
      update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
    })
    void child().requestPermission({ sessionId: 'session-1', ...COMMAND })
    await vi.waitFor(() => expect(of(events, 'permission_request')).toHaveLength(1))
  })

  it('names allow-always for the session and shows its warning', async () => {
    const { runtime, child, events } = build({})
    await runtime.start()
    void child().requestPermission({
      sessionId: 'session-1',
      toolCall: COMMAND.toolCall,
      options: [
        {
          optionId: 'always',
          name: 'Allow Always (risky)',
          kind: 'allow_always',
          _meta: { 'agy.security.warning': { message: 'Untrusted files could re-run this.' } },
        },
        ...COMMAND.options.slice(1),
      ],
    })
    await vi.waitFor(() => expect(of(events, 'permission_request')).toHaveLength(1))
    const request = of(events, 'permission_request')[0]!.data as {
      toolCall: { title: string }
      options: Array<{ optionId: string; name: string }>
    }
    expect(request.options[0]).toMatchObject({ optionId: 'always', name: 'Allow for this session' })
    expect(request.toolCall.title).toContain('Untrusted files could re-run this.')
  })

  it('puts an interaction_ request to the user as a question, even in Full access', async () => {
    const { runtime, child, events } = build({ setSessionMode: async () => ({}) })
    await runtime.start()
    await runtime.setMode('yolo')
    const answer = child().requestPermission({
      sessionId: 'session-1',
      toolCall: { toolCallId: 'interaction_42', title: 'Which label?', rawInput: {} },
      options: [
        { optionId: '1', name: 'Verified', kind: 'allow_once' },
        { optionId: '2', name: 'Needs review', kind: 'allow_once' },
      ],
    })
    await vi.waitFor(() => expect(of(events, 'question_request')).toHaveLength(1))
    expect(of(events, 'permission_request')).toHaveLength(0)
    const question = of(events, 'question_request')[0]!.data as {
      requestId: string
      questions: Array<{ prompt: string; options: Array<{ label: string }> }>
    }
    expect(question.questions[0]!.prompt).toBe('Which label?')
    expect(question.questions[0]!.options.map((option) => option.label)).toEqual([
      'Verified',
      'Needs review',
    ])
    expect(
      runtime.respondQuestion(question.requestId, {
        outcome: 'answered',
        answers: [{ questionId: 'interaction_42', selectedOptionIds: ['2'] }],
      }),
    ).toBe(true)
    expect(await answer).toEqual({ outcome: { outcome: 'selected', optionId: '2' } })
  })

  it("allows the host's own MCP tools without asking, by agy's title for them", async () => {
    const close = vi.fn()
    const agentTools: AgentToolsHost = {
      serverName: 'openmanager',
      tools: [{ name: 'spawn_agent', description: '', inputSchema: {}, call: vi.fn() }],
      openRemote: () => ({
        http: { url: 'http://127.0.0.1:1/mcp', headers: {} },
        stdio: { command: 'node', args: ['bridge.js'], env: {} },
        close,
      }),
    }
    const newSession = vi.fn(async () => ({ sessionId: 'session-1' }))
    const { runtime, child, events } = build({ newSession }, { agentTools })
    await runtime.start()
    // agy advertises no HTTP MCP, so it is handed the stdio bridge.
    expect(newSession).toHaveBeenCalledWith(
      expect.objectContaining({
        mcpServers: [expect.objectContaining({ name: 'openmanager', command: 'node' })],
      }),
    )
    const answer = await child().requestPermission({
      sessionId: 'session-1',
      toolCall: { toolCallId: 'mcp-1', title: 'Run mcp_openmanager_spawn_agent?', rawInput: {} },
      options: COMMAND.options,
    })
    expect(answer).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    // A shell command titled like it is not the host's tool.
    void child().requestPermission({
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'cmd-1',
        title: 'Run mcp_openmanager_spawn_agent?',
        rawInput: { CommandLine: 'rm -rf /' },
      },
      options: COMMAND.options,
    })
    await vi.waitFor(() => expect(of(events, 'permission_request')).toHaveLength(1))
  })
})

describe('Antigravity models', () => {
  it('keeps the model the session opened on when the placeholder is asked for', async () => {
    const setSessionConfigOption = vi.fn()
    const { runtime, events } = build(
      { setSessionConfigOption },
      { spec: { desiredConfig: { modelId: ANTIGRAVITY_DEFAULT_MODEL } } },
    )
    await runtime.start()
    expect(setSessionConfigOption).not.toHaveBeenCalled()
    const model = of(events, 'current_model_update').at(-1)?.data as { currentModelId: string }
    expect(model.currentModelId).toBe('gemini-fast')
  })

  it('sends nothing for the placeholder named with a prompt or set directly', async () => {
    const setSessionConfigOption = vi.fn()
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn' }))
    const { runtime } = build({ setSessionConfigOption, prompt })
    await runtime.prompt({
      prompt: { text: 'hi', blocks: [{ type: 'text', text: 'hi' }] },
      desiredConfig: { modelId: ANTIGRAVITY_DEFAULT_MODEL },
    })
    await runtime.setModel(ANTIGRAVITY_DEFAULT_MODEL)
    expect(setSessionConfigOption).not.toHaveBeenCalled()
    expect(prompt).toHaveBeenCalledOnce()
  })

  it('sets a real model through the model option', async () => {
    const setSessionConfigOption = vi.fn(async () => ({
      configOptions: [{ ...MODEL_OPTION, currentValue: 'gemini-pro' }, THINKING_OPTION],
    }))
    const { runtime } = build({ setSessionConfigOption })
    await runtime.start()
    await runtime.setModel('gemini-pro')
    expect(setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: 'session-1',
      configId: 'model',
      value: 'gemini-pro',
    })
  })

  it('remembers the catalog a session listed, for outside any session', async () => {
    const { runtime } = build({})
    await runtime.start()
    const catalog = readAntigravityCatalog(stateDir)
    expect(catalog.availableModels?.map((model) => model.id)).toEqual(['gemini-fast', 'gemini-pro'])
    // The current model's thinking level is the one per-model fact a session has.
    expect(catalog.availableModels?.[0]?.configOptions?.map((option) => option.id)).toEqual([
      'thinking',
    ])
    expect(catalog.availableModels?.[1]?.configOptions).toBeUndefined()
  })
})

describe('Antigravity turns', () => {
  it('reports usage in the contract terms', async () => {
    const { runtime, events } = build({
      prompt: async () => ({
        stopReason: 'end_turn',
        usage: {
          totalTokens: 999,
          inputTokens: 100,
          cachedReadTokens: 50,
          outputTokens: 30,
          thoughtTokens: 10,
        },
      }),
    })
    await runtime.prompt({ prompt: { text: 'hi', blocks: [{ type: 'text', text: 'hi' }] } })
    expect(of(events, 'prompt_completed')[0]?.data).toEqual({
      stopReason: 'end_turn',
      usage: {
        totalTokens: 180,
        inputTokens: 150,
        outputTokens: 30,
        thoughtTokens: 10,
        cachedReadTokens: 50,
      },
    })
  })

  it('reads a command, its folder, output and exit code from native fields', async () => {
    const { runtime, child, events } = build({})
    await runtime.start()
    await child().sessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        title: 'run_command',
        status: 'in_progress',
        rawInput: { CommandLine: 'cat probe.txt', Cwd: '/workspace' },
      },
    })
    await child().sessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'completed',
        rawOutput: {
          commandLine: 'cat probe.txt',
          exitCode: 0,
          combinedOutput: 'after\n',
          formatted_output: 'after\n',
        },
      },
    })
    const call = of(events, 'tool_call')[0]!.data as { kind: string; rawInput: unknown }
    expect(call.kind).toBe('execute')
    expect(call.rawInput).toMatchObject({ command: 'cat probe.txt', cwd: '/workspace' })
    const done = of(events, 'tool_call_update')[0]!.data as { rawOutput: Record<string, unknown> }
    expect(done.rawOutput).toMatchObject({ output: 'after\n', exitCode: 0 })
    expect(done.rawOutput).not.toHaveProperty('formatted_output')
  })

  it('turns the update_steps checklist into a plan', async () => {
    const { runtime, child, events } = build({})
    await runtime.start()
    await child().sessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 's1',
        title: 'Run update_steps',
        kind: 'other',
        status: 'in_progress',
        rawInput: {
          steps: [
            { title: 'Read', status: 'done' },
            { title: 'Write', status: 'in_progress' },
          ],
        },
      },
    })
    await child().sessionUpdate({
      sessionId: 'session-1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 's1', status: 'completed' },
    })
    expect(of(events, 'tool_call')).toHaveLength(0)
    expect(of(events, 'tool_call_update')).toHaveLength(0)
    expect(of(events, 'plan_update')[0]?.data).toMatchObject({
      entries: [
        { content: 'Read', status: 'completed' },
        { content: 'Write', status: 'in_progress' },
      ],
    })
  })

  it('replaces the process when a cancelled turn does not end', async () => {
    const config = { ...antigravity, cancel: { awaitPromptMs: 20 } }
    const { runtime, child } = build(
      { prompt: () => new Promise(() => undefined), cancel: async () => undefined },
      { config },
    )
    await runtime.start()
    void runtime
      .prompt({ prompt: { text: 'hi', blocks: [{ type: 'text', text: 'hi' }] } })
      .catch(() => undefined)
    await vi.waitFor(() => expect(child()).toBeDefined())
    await runtime.cancel()
    expect(child().terminated).toBeUndefined()
    await vi.waitFor(() => expect(child().terminated).toEqual({ reason: 'restart' }))
  })

  it('leaves the process alone when the cancelled turn ends in time', async () => {
    let finish!: (value: unknown) => void
    const config = { ...antigravity, cancel: { awaitPromptMs: 1_000 } }
    const { runtime, child } = build(
      {
        prompt: () => new Promise((resolve) => (finish = resolve)),
        cancel: async () => {
          setTimeout(() => finish({ stopReason: 'cancelled' }), 5)
        },
      },
      { config },
    )
    await runtime.start()
    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [{ type: 'text', text: 'hi' }] } })
    await vi.waitFor(() => expect(finish).toBeDefined())
    await runtime.cancel()
    await turn
    expect(child().terminated).toBeUndefined()
  })
})

describe('Antigravity file reads', () => {
  it("serves a file in the session's folder and refuses one outside it", async () => {
    writeFileSync(join(cwd, 'notes.md'), 'one\ntwo\nthree\n')
    const outside = join(home, 'secret.txt')
    writeFileSync(outside, 'secret')
    const { runtime, child } = build({})
    await runtime.start()
    await expect(
      child().readTextFile({
        sessionId: 'session-1',
        path: join(cwd, 'notes.md'),
        line: 2,
        limit: 1,
      }),
    ).resolves.toEqual({ content: 'two' })
    await expect(child().readTextFile({ sessionId: 'session-1', path: outside })).rejects.toThrow(
      /outside the session workspace/,
    )
    await expect(
      child().readTextFile({ sessionId: 'other', path: join(cwd, 'notes.md') }),
    ).rejects.toThrow()
  })
})

describe('Antigravity probes', () => {
  it('checks health by version alone, never starting the ACP server', async () => {
    const connections = new FakeConnectionFactory({ initialize: async () => INITIALIZE })
    const execFile = vi.fn(async () => ({ stdout: 'antigravity 1.5.21\n' }))
    const probe = new AcpProbeRuntimeImpl(
      { providerId: 'antigravity', cwd },
      { config: antigravity, host: { log: vi.fn(), stateDir }, connections, execFile },
    )
    // No sign-in in the fresh profile: said without a process.
    await expect(probe.check()).rejects.toBeInstanceOf(AuthRequiredError)
    expect(connections.connections).toHaveLength(0)
    expect(execFile).toHaveBeenCalledWith('agy-under-test', ['--version'], expect.any(Object))
    await probe.dispose()
  })

  it('runs the full probe against the same profile as a session', async () => {
    const connections = new FakeConnectionFactory({
      initialize: async () => INITIALIZE,
      authenticate: async () => ({}),
    })
    const probe = new AcpProbeRuntimeImpl(
      { providerId: 'antigravity', cwd },
      { config: antigravity, host: { log: vi.fn(), stateDir }, connections },
    )
    const result = await probe.probe()
    expect(result.authenticated).toBe(true)
    const spec = connections.last.spec
    expect(spec.args).toContain(antigravityProfilePaths(stateDir).geminiDir)
    expect(spec.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    // The catalog comes from the profile, not from a session the CLI would keep.
    expect((await probe.listModels(cwd)).availableModels?.[0]?.id).toBe(ANTIGRAVITY_DEFAULT_MODEL)
    await probe.dispose()
  })
})
