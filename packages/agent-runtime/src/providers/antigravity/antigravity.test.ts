import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as acp from '@agentclientprotocol/sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthRequiredError } from '../../core/errors.js'
import { windowsCommandLine } from '../../session/ChildProcessConnection.js'
import { findOnPath } from '../acp-launch.js'
import { acpCommandBin } from '../index.js'
import { isAntigravitySignInRequired } from './index.js'
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  checkAntigravityVersion,
  readAntigravityCatalog,
  rememberAntigravityCatalog,
} from './models.js'
import {
  antigravityEnvironment,
  antigravityLoginCommand,
  antigravityProfilePaths,
  antigravityTokenPath,
} from './profile.js'
import {
  TOOL_TEXT_TRUNCATED,
  antigravityElicitation,
  antigravityMcpIdentity,
  antigravityUsage,
  isAntigravityHostToolRequest,
  normalizeAntigravityToolUpdate,
} from './protocol.js'

describe('antigravityEnvironment', () => {
  it('drops other ways of signing in, in any letter case, and points at the profile', () => {
    const env = antigravityEnvironment(
      {
        PATH: '/usr/bin',
        HOME: '/home/me',
        gemini_api_key: 'k',
        GOOGLE_API_KEY: 'k',
        GOOGLE_APPLICATION_CREDENTIALS: '/c.json',
        GOOGLE_CLOUD_PROJECT: 'p',
        Google_Cloud_Location: 'l',
        GOOGLE_GENAI_USE_VERTEXAI: 'true',
        GCLOUD_PROJECT: 'p',
        CLOUDSDK_CORE_PROJECT: 'p',
        AGY_ACP_ENABLE_OAUTH: '1',
        GEMINI_HOME: '/home/me/.gemini',
        BROWSER: 'firefox',
        UNSET: undefined,
      },
      { geminiDir: '/state/providers/antigravity/.gemini' },
    )
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/me',
      GEMINI_HOME: '/state/providers/antigravity/.gemini',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      AGY_ACP_FORCE_FILE_STORAGE: '1',
      SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      PYTHONUNBUFFERED: '1',
    })
  })

  it('keeps a real SSH session', () => {
    expect(
      antigravityEnvironment({ SSH_CONNECTION: '10.0.0.2 5 10.0.0.1 22' }, { geminiDir: '/p' })
        .SSH_CONNECTION,
    ).toBe('10.0.0.2 5 10.0.0.1 22')
  })
})

describe('antigravityProfilePaths', () => {
  it('lays the profile out as a home of its own', () => {
    const paths = antigravityProfilePaths('/data')
    expect(paths.root).toBe(join('/data', 'providers', 'antigravity'))
    expect(paths.geminiDir).toBe(join(paths.root, '.gemini'))
    expect(antigravityTokenPath(paths.geminiDir)).toBe(
      join(paths.geminiDir, 'antigravity-acp', 'antigravity-oauth-token'),
    )
  })
})

describe('antigravityLoginCommand', () => {
  it('quotes for a POSIX shell, with the session environment', () => {
    expect(
      antigravityLoginCommand({
        command: 'agy',
        geminiDir: "/home/j o'n/.openmanager/providers/antigravity/.gemini",
        platform: 'linux',
      }),
    ).toBe(
      "GEMINI_HOME='/home/j o'\"'\"'n/.openmanager/providers/antigravity/.gemini' " +
        "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 AGY_ACP_FORCE_FILE_STORAGE=1 SSH_CONNECTION='127.0.0.1 0 127.0.0.1 0' " +
        "agy acp --gemini-dir '/home/j o'\"'\"'n/.openmanager/providers/antigravity/.gemini' " +
        '--app-data-dir antigravity-acp --login',
    )
  })

  it('quotes for PowerShell on Windows', () => {
    const command = antigravityLoginCommand({
      command: 'agy',
      geminiDir: 'C:\\Users\\Jane Doe\\.openmanager\\providers\\antigravity\\.gemini',
      platform: 'win32',
    })
    expect(command).toContain("$env:GEMINI_HOME='C:\\Users\\Jane Doe\\.openmanager")
    expect(command).toContain("$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1'")
    expect(command).toContain("& 'agy' 'acp' '--gemini-dir' 'C:\\Users\\Jane Doe")
    expect(command.endsWith("'--login'")).toBe(true)
  })
})

describe('isAntigravitySignInRequired', () => {
  it('reads only the CLI’s sign-in errors', () => {
    expect(isAntigravitySignInRequired({ code: -32000, message: 'Authentication required' })).toBe(
      true,
    )
    expect(
      isAntigravitySignInRequired({ code: -32603, message: 'No browser is available here (x).' }),
    ).toBe(true)
    expect(isAntigravitySignInRequired({ code: -32603, message: 'Internal error' })).toBe(false)
    expect(isAntigravitySignInRequired({ message: 'No browser is available here' })).toBe(false)
  })
})

describe('binary resolution', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'om-path-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const command = { bin: 'agy', fallbackBins: ['antigravity'], envOverride: 'ACP_ANTIGRAVITY_BIN' }

  it('prefers the override, then agy, then antigravity', () => {
    writeFileSync(join(dir, 'antigravity'), '')
    chmodSync(join(dir, 'antigravity'), 0o755)
    expect(acpCommandBin(command, { PATH: dir }, 'linux')).toBe('antigravity')
    writeFileSync(join(dir, 'agy'), '')
    expect(acpCommandBin(command, { PATH: dir }, 'linux')).toBe('agy')
    expect(acpCommandBin(command, { PATH: dir, ACP_ANTIGRAVITY_BIN: '/opt/agy' }, 'linux')).toBe(
      '/opt/agy',
    )
  })

  it('keeps the primary name when nothing is installed', () => {
    expect(acpCommandBin(command, { PATH: dir }, 'linux')).toBe('agy')
  })

  it('finds a Windows install by its PATHEXT extension', () => {
    writeFileSync(join(dir, 'agy.exe'), '')
    expect(findOnPath('agy', { Path: dir, PATHEXT: '.COM;.EXE;.CMD' }, 'win32')).toBe(
      join(dir, 'agy.exe'),
    )
  })
})

describe('windowsCommandLine', () => {
  it('quotes arguments cmd.exe would split or act on', () => {
    expect(
      windowsCommandLine(
        'agy',
        ['acp', '--gemini-dir', 'C:\\Users\\Jane Doe\\.gemini', 'a&b', ''],
        () => false,
      ),
    ).toBe('agy acp --gemini-dir "C:\\Users\\Jane Doe\\.gemini" "a&b" ""')
  })

  it('quotes the command only when it is a file that exists', () => {
    expect(windowsCommandLine('C:\\Program Files\\agy.exe', ['acp'], () => true)).toBe(
      '"C:\\Program Files\\agy.exe" acp',
    )
    expect(windowsCommandLine('node C:\\dev\\agy.js', ['acp'], () => false)).toBe(
      'node C:\\dev\\agy.js acp',
    )
  })
})

describe('antigravityUsage', () => {
  it('counts cache reads in input and keeps thought within output', () => {
    expect(
      antigravityUsage({ inputTokens: 10, cachedReadTokens: 5, outputTokens: 4, thoughtTokens: 9 }),
    ).toEqual({
      totalTokens: 19,
      inputTokens: 15,
      outputTokens: 4,
      thoughtTokens: 4,
      cachedReadTokens: 5,
    })
  })

  it('answers nothing for nothing, and ignores nonsense', () => {
    expect(antigravityUsage(undefined)).toBeUndefined()
    expect(antigravityUsage({ inputTokens: 'x' })).toBeUndefined()
    expect(antigravityUsage({ inputTokens: -3, outputTokens: 2 })).toEqual({
      totalTokens: 2,
      inputTokens: 0,
      outputTokens: 2,
    })
  })
})

describe('normalizeAntigravityToolUpdate', () => {
  it('bounds long output to its tail and drops inline images', () => {
    const output = `${'x'.repeat(20_000)}last line`
    const next = normalizeAntigravityToolUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c',
      rawOutput: {
        combinedOutput: output,
        shot: 'data:image/png;base64,AAAA',
        image: { type: 'image', data: 'AAAA' },
      },
    })
    const raw = next.rawOutput as Record<string, unknown>
    expect(String(raw.combinedOutput).startsWith(TOOL_TEXT_TRUNCATED)).toBe(true)
    expect(String(raw.combinedOutput).endsWith('last line')).toBe(true)
    expect(raw.shot).toBeUndefined()
    expect(raw.image).toEqual({ type: 'image' })
    expect(JSON.stringify(next).length).toBeLessThan(20_000)
  })

  it('keeps the head of a long command line', () => {
    const next = normalizeAntigravityToolUpdate({
      toolCallId: 'c',
      rawInput: { CommandLine: `git log ${'a'.repeat(10_000)}` },
    })
    expect(String((next.rawInput as { command: string }).command).startsWith('git log ')).toBe(true)
  })

  it('unwraps call_mcp_tool to the tool it reached, without agy’s summary', () => {
    const next = normalizeAntigravityToolUpdate({
      toolCallId: 'm',
      title: 'MCP Tool spawn_agent',
      kind: 'execute',
      rawInput: {
        ServerName: 'openmanager',
        ToolName: 'spawn_agent',
        Arguments: { prompt: 'go', toolSummary: 'Spawning' },
      },
    })
    expect(next.toolName).toBe('mcp__openmanager__spawn_agent')
    expect(next.rawInput).toEqual({ prompt: 'go' })
  })

  it('names a Run mcp_<server>_<tool> call only at a known server', () => {
    const update = { toolCallId: 'm', title: 'Run mcp_open_manager_list_agents', rawInput: {} }
    expect(antigravityMcpIdentity(update, ['open_manager'])).toEqual({
      server: 'open_manager',
      tool: 'list_agents',
    })
    expect(antigravityMcpIdentity(update, [])).toBeUndefined()
    expect(normalizeAntigravityToolUpdate(update, ['open_manager']).toolName).toBe(
      'mcp__open_manager__list_agents',
    )
  })

  it('locates an edit at its file and first line', () => {
    const next = normalizeAntigravityToolUpdate({
      toolCallId: 'e',
      kind: 'edit',
      rawInput: {
        TargetFile: '/w/a.ts',
        ReplacementChunks: [{ TargetContent: 'a', ReplacementContent: 'b', StartLine: 12 }],
      },
    })
    expect(next.locations).toEqual([{ path: '/w/a.ts', line: 12 }])
  })
})

describe('isAntigravityHostToolRequest', () => {
  const host = { serverName: 'openmanager', toolNames: ['spawn_agent'] }
  const request = (title: string, rawInput: Record<string, unknown> = {}) => ({
    toolCall: { toolCallId: 't', title, rawInput },
  })

  it('accepts agy’s titles for the host’s own tools', () => {
    expect(isAntigravityHostToolRequest(request('Run mcp_openmanager_spawn_agent?'), host)).toBe(
      true,
    )
    expect(
      isAntigravityHostToolRequest(
        request('MCP Tool spawn_agent?', { ServerName: 'openmanager', ToolName: 'spawn_agent' }),
        host,
      ),
    ).toBe(true)
  })

  it('refuses anything else', () => {
    for (const candidate of [
      request('Running spawn_agent'),
      request('Run mcp_openmanager_delete_everything?'),
      request('Run mcp_other_spawn_agent?'),
      request('Run mcp_openmanager_spawn_agent?', { CommandLine: 'rm -rf /' }),
      request('MCP Tool spawn_agent?', { ServerName: 'other', ToolName: 'spawn_agent' }),
    ]) {
      expect(isAntigravityHostToolRequest(candidate, host)).toBe(false)
    }
  })
})

describe('antigravityElicitation', () => {
  const choice = (title: string) => ({
    type: 'string',
    title,
    oneOf: [
      { const: '1', title: 'Yes' },
      { const: '2', title: 'No' },
    ],
  })
  const other = { type: 'string', title: 'Other', description: 'Optional free-form answer' }
  const params = {
    mode: 'form',
    message: '3 questions',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: choice('First?'),
        q1_other: other,
        q10: choice('Tenth?'),
        q2: choice('Second?'),
        q2_other: other,
      },
      required: ['q1', 'q2', 'q10'],
    },
  } as unknown as acp.CreateElicitationRequest

  it('reads one question per qN, in numeric order, taking typed text', () => {
    const adapter = antigravityElicitation(params)!
    expect(adapter.questions.map((question) => question.questionId)).toEqual(['q1', 'q2', 'q10'])
    expect(adapter.questions[0]).toMatchObject({ prompt: 'First?', allowFreeText: true })
    expect(adapter.questions[2]!.allowFreeText).toBeFalsy()
  })

  it('sends typed text back in qN_other and choices in qN', () => {
    const adapter = antigravityElicitation(params)!
    expect(
      adapter.respond({
        outcome: 'answered',
        answers: [
          { questionId: 'q1', text: 'Maybe later' },
          { questionId: 'q2', selectedOptionIds: ['2'] },
          { questionId: 'q10', selectedOptionIds: ['1'] },
        ],
      }),
    ).toEqual({ action: 'accept', content: { q2: '2', q10: '1', q1_other: 'Maybe later' } })
  })

  it('still requires an answer to a required question', () => {
    const adapter = antigravityElicitation(params)!
    expect(() =>
      adapter.respond({
        outcome: 'answered',
        answers: [{ questionId: 'q10', selectedOptionIds: ['1'] }],
      }),
    ).toThrow(/q1/)
  })

  it('leaves other forms to the generic reading', () => {
    expect(
      antigravityElicitation({
        mode: 'form',
        message: 'x',
        requestedSchema: { type: 'object', properties: { name: { type: 'string' } } },
      } as unknown as acp.CreateElicitationRequest),
    ).toBeUndefined()
  })
})

describe('Antigravity catalog outside a session', () => {
  let stateDir: string
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'om-agy-catalog-'))
  })
  afterEach(() => rmSync(stateDir, { recursive: true, force: true }))

  it('offers the placeholder until a session has listed models', () => {
    expect(readAntigravityCatalog(stateDir).availableModels?.map((model) => model.id)).toEqual([
      ANTIGRAVITY_DEFAULT_MODEL,
    ])
  })

  it('answers what the last session listed, and survives a corrupt file', () => {
    rememberAntigravityCatalog(
      {
        currentModelId: 'b',
        availableModels: [
          { id: 'a', displayName: 'A' },
          { id: 'b', displayName: 'B' },
        ],
      },
      { stateDir },
    )
    expect(readAntigravityCatalog(stateDir)).toEqual({
      currentModelId: 'b',
      availableModels: [
        { id: 'a', displayName: 'A' },
        { id: 'b', displayName: 'B' },
      ],
    })
    writeFileSync(join(antigravityProfilePaths(stateDir).root, 'openmanager-models.json'), '{nope')
    expect(readAntigravityCatalog(stateDir).availableModels?.[0]?.id).toBe(
      ANTIGRAVITY_DEFAULT_MODEL,
    )
  })
})

describe('checkAntigravityVersion', () => {
  let stateDir: string
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'om-agy-health-'))
  })
  afterEach(() => rmSync(stateDir, { recursive: true, force: true }))
  const execFile = vi.fn(async () => ({ stdout: '1.5.21\n' }))

  it('says the profile is not signed in when it holds no sign-in', async () => {
    const failure = await checkAntigravityVersion({
      command: 'agy',
      log: vi.fn(),
      stateDir,
      execFile,
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AuthRequiredError)
    expect((failure as AuthRequiredError).loginHint).toContain('--login')
    expect(execFile).toHaveBeenCalledWith('agy', ['--version'], expect.any(Object))
  })

  it('answers the version, leaving sign-in to the sessions, when it does', async () => {
    const token = antigravityTokenPath(antigravityProfilePaths(stateDir).geminiDir)
    mkdirSync(join(token, '..'), { recursive: true })
    writeFileSync(token, '{}')
    await expect(
      checkAntigravityVersion({ command: 'agy', log: vi.fn(), stateDir, execFile }),
    ).resolves.toMatchObject({
      agentInfo: { name: 'Antigravity CLI', version: '1.5.21' },
      authUnchecked: true,
    })
  })
})
