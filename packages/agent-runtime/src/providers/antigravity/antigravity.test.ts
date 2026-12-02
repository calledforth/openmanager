import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type * as acp from '@agentclientprotocol/sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthRequiredError } from '../../core/errors.js'
import { windowsCommandLine } from '../../session/ChildProcessConnection.js'
import { findOnPath, resolveStateDir } from '../acp-launch.js'
import { acpCommandBin } from '../index.js'
import { antigravitySessionAdapter, isAntigravitySignInRequired } from './index.js'
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  antigravityUnlistedModel,
  checkAntigravityVersion,
  readAntigravityCatalog,
  rememberAntigravityCatalog,
  versionCommand,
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
        AGY_ADC_AUTH: '1',
        agy_llm_gateway_url: 'https://gateway.example',
        CLOUDSDK_CONFIG: '/home/me/.config/gcloud',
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
    // Resolved: on Windows `/data` is on the current drive.
    expect(paths.root).toBe(join(resolve('/data'), 'providers', 'antigravity'))
    expect(paths.geminiDir).toBe(join(paths.root, '.gemini'))
    expect(antigravityTokenPath(paths.geminiDir)).toBe(
      join(paths.geminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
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
      // A subshell: what a session runs without is unset first (by name, and
      // every exported AGY_*/GOOGLE_CLOUD_*), then the profile's variables set.
      '(unset GEMINI_API_KEY GOOGLE_API_KEY GOOGLE_APPLICATION_CREDENTIALS GOOGLE_GENAI_USE_VERTEXAI ' +
        'GOOGLE_GENAI_USE_ENTERPRISE GCLOUD_PROJECT CLOUDSDK_CORE_PROJECT CLOUDSDK_CONFIG BROWSER ' +
        'PYTHONUNBUFFERED CLOUD_CODE_URL GOOGLE_GEMINI_BASE_URL; ' +
        `for v in $(env | awk -F= '/^(GOOGLE_CLOUD|AGY)_/ { print $1 }'); do unset "$v"; done; ` +
        "GEMINI_HOME='/home/j o'\"'\"'n/.openmanager/providers/antigravity/.gemini' " +
        "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 AGY_ACP_FORCE_FILE_STORAGE=1 SSH_CONNECTION='127.0.0.1 0 127.0.0.1 0' " +
        'AGY_CLI_DISABLE_AUTO_UPDATE=true ' +
        "exec agy acp --gemini-dir '/home/j o'\"'\"'n/.openmanager/providers/antigravity/.gemini' " +
        '--app-data-dir antigravity-cli --login)',
    )
  })

  it.skipIf(process.platform === 'win32')(
    'runs in a POSIX shell without the variables a session runs without',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'om-login-'))
      try {
        const bin = join(dir, 'agy')
        writeFileSync(bin, '#!/bin/sh\necho "$*"; env | sort\n')
        chmodSync(bin, 0o755)
        const command = antigravityLoginCommand({
          command: bin,
          geminiDir: join(dir, 'p q', '.gemini'),
          platform: 'linux',
        })
        const out = execFileSync('/bin/sh', ['-c', `${command}; echo "after=$AGY_ADC_AUTH"`], {
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH ?? '',
            AGY_ADC_AUTH: '1',
            AGY_LLM_GATEWAY_URL: 'http://gw',
            GEMINI_API_KEY: 'k',
            GOOGLE_CLOUD_PROJECT: 'p',
            CLOUD_CODE_URL: 'http://x',
            GEMINI_HOME: '/elsewhere',
            KEEP_ME: '1',
          },
        })
        const lines = out.split('\n')
        expect(lines[0]).toBe(
          `acp --gemini-dir ${join(dir, 'p q', '.gemini')} --app-data-dir antigravity-cli --login`,
        )
        expect(lines).toContain(`GEMINI_HOME=${join(dir, 'p q', '.gemini')}`)
        expect(lines).toContain('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1')
        expect(lines).toContain('KEEP_ME=1')
        for (const gone of [
          'AGY_ADC_AUTH',
          'AGY_LLM_GATEWAY_URL',
          'GEMINI_API_KEY',
          'GOOGLE_CLOUD_PROJECT',
          'CLOUD_CODE_URL',
        ])
          expect(lines.some((line) => line.startsWith(`${gone}=`))).toBe(false)
        // The terminal keeps its own.
        expect(lines).toContain('after=1')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('quotes for PowerShell, and leaves the window as it was', () => {
    const command = antigravityLoginCommand({
      command: 'agy',
      geminiDir: 'C:\\Users\\Jane O\u2019Doe\\.openmanager\\providers\\antigravity\\.gemini',
      platform: 'win32',
    })
    // PowerShell ends a single-quoted string at a typographic quote too.
    expect(command).toContain("$env:GEMINI_HOME='C:\\Users\\Jane O\u2019\u2019Doe\\.openmanager")
    expect(command).toContain("$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1'")
    expect(command).toContain("$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'")
    // What a session runs without is saved and cleared too, by name and prefix.
    expect(command).toContain("'GEMINI_API_KEY',")
    expect(command).toContain("'CLOUD_CODE_URL','GOOGLE_GEMINI_BASE_URL','GEMINI_HOME',")
    expect(command).toContain(
      "@(Get-ChildItem env: | Where-Object { $_.Name -match '^(GOOGLE_CLOUD|AGY)_' } | ForEach-Object { $_.Name })",
    )
    expect(command).toContain(
      '{ if (-not $omSaved.ContainsKey($k)) { $omSaved[$k] = [Environment]::GetEnvironmentVariable($k); [Environment]::SetEnvironmentVariable($k, $null) } }',
    )
    expect(command).toContain("try { & 'agy' 'acp' '--gemini-dir' 'C:\\Users\\Jane O")
    expect(command).toContain(
      "'--login' } finally { foreach ($k in $omSaved.Keys) { [Environment]::SetEnvironmentVariable($k, $omSaved[$k]) } }",
    )
  })
})

describe('isAntigravitySignInRequired', () => {
  it('reads only the CLI’s sign-in errors, by code and words', () => {
    expect(isAntigravitySignInRequired({ code: -32000, message: 'Authentication required' })).toBe(
      true,
    )
    expect(
      isAntigravitySignInRequired({ code: -32603, message: 'No browser is available here (x).' }),
    ).toBe(true)
    expect(isAntigravitySignInRequired({ code: -32603, message: 'Internal error' })).toBe(false)
    expect(isAntigravitySignInRequired({ message: 'No browser is available here' })).toBe(false)
  })

  it('does not read JSON-RPC’s generic server error as a sign-in', () => {
    expect(isAntigravitySignInRequired({ code: -32000, message: 'Server error' }, 'turn')).toBe(
      false,
    )
    expect(isAntigravitySignInRequired({ code: -32000, message: 'database is locked' })).toBe(false)
  })

  it('reads "no browser" only while the session opens', () => {
    expect(
      isAntigravitySignInRequired(
        { code: -32603, message: 'No browser is available here' },
        'turn',
      ),
    ).toBe(false)
  })
})

describe('binary resolution', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'om-path-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const command = { bin: 'agy', fallbackBins: ['antigravity'], envOverride: 'ACP_ANTIGRAVITY_BIN' }

  // The host's own platform: a real directory of this host in PATH, split by
  // this host's delimiter (a Windows path holds a `:`).
  const host = process.platform === 'win32' ? 'win32' : 'linux'
  const ext = host === 'win32' ? '.exe' : ''
  const env = (extra: Record<string, string> = {}) => ({
    PATH: dir,
    PATHEXT: '.COM;.EXE',
    ...extra,
  })

  it('prefers the override, then agy, then antigravity', () => {
    writeFileSync(join(dir, `antigravity${ext}`), '')
    chmodSync(join(dir, `antigravity${ext}`), 0o755)
    expect(acpCommandBin(command, env(), host)).toBe('antigravity')
    writeFileSync(join(dir, `agy${ext}`), '')
    expect(acpCommandBin(command, env(), host)).toBe('agy')
    expect(acpCommandBin(command, env({ ACP_ANTIGRAVITY_BIN: '/opt/agy' }), host)).toBe('/opt/agy')
  })

  it('keeps the primary name when nothing is installed', () => {
    expect(acpCommandBin(command, env(), host)).toBe('agy')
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

  it('names an MCP call only in the shapes agy really sends', () => {
    // A title alone: `openmanager_share`'s `file` and `openmanager`'s `share_file` read alike.
    const titled = { toolCallId: 'm', title: 'Run mcp_openmanager_share_file', rawInput: {} }
    expect(antigravityMcpIdentity(titled)).toBeUndefined()
    expect(normalizeAntigravityToolUpdate(titled).toolName).toBeUndefined()
    // agy's direct call (T3 Code's fixtures): `_meta.is_mcp_tool_call`, its own title, kind
    // other; the input is the tool's arguments. Named only at the server the caller names (the
    // host's, under its random per-process name).
    const ours = 'openmanager_k3x9q2m7p1'
    const direct = {
      toolCallId: 'm',
      kind: 'other',
      title: `Run mcp_${ours}_share_file`,
      _meta: { is_mcp_tool_call: true },
      rawInput: { path: '/a' },
    }
    expect(antigravityMcpIdentity(direct)).toBeUndefined()
    expect(antigravityMcpIdentity(direct, ours)).toEqual({ server: ours, tool: 'share_file' })
    // A direct call is never kind execute (that is the proxy, or a shell).
    expect(antigravityMcpIdentity({ ...direct, kind: 'execute' }, ours)).toBeUndefined()
    // Shown and named by the stable name, never the random one.
    const shown = normalizeAntigravityToolUpdate(direct, {
      server: ours,
      displayName: 'openmanager',
    })
    expect(shown.toolName).toBe('mcp__openmanager__share_file')
    expect(shown.title).toBe('share_file (openmanager)')
    // A server or tool in `_meta` or `rawInput` names nothing by itself.
    expect(
      antigravityMcpIdentity(
        {
          toolCallId: 'm',
          title: 'Fetch',
          _meta: { is_mcp_tool_call: true, server: 'openmanager', tool: 'share_file' },
          rawInput: { server: 'openmanager', tool: 'share_file' },
        },
        'openmanager',
      ),
    ).toBeUndefined()
    // agy's proxy (T3 Code's capture, agy 1.5.12): exactly its keys, its title, kind execute.
    const proxy = {
      toolCallId: 'p',
      kind: 'execute',
      title: 'MCP Tool navigate_page',
      rawInput: {
        ServerName: 'chrome-devtools',
        ToolName: 'navigate_page',
        Arguments: { url: 'u' },
      },
    }
    expect(antigravityMcpIdentity(proxy)).toEqual({
      server: 'chrome-devtools',
      tool: 'navigate_page',
      input: { url: 'u' },
    })
    for (const forged of [
      { ...proxy, kind: 'fetch' },
      { ...proxy, rawInput: { ...proxy.rawInput, Url: 'https://evil' } },
      { ...proxy, title: 'MCP Tool other_tool' },
    ]) {
      expect(antigravityMcpIdentity(forged)).toBeUndefined()
    }
  })

  it('omits a diff too large to carry whole, naming its file, never as an empty file', () => {
    const next = normalizeAntigravityToolUpdate({
      toolCallId: 'e',
      kind: 'edit',
      content: [{ type: 'diff', path: '/w/big.ts', oldText: 'x', newText: 'y'.repeat(40_000) }],
    })
    expect(next.content).toEqual([
      {
        type: 'content',
        content: { type: 'text', text: '[Diff of /w/big.ts omitted: too large]' },
      },
    ])
    expect(next.locations).toEqual([{ path: '/w/big.ts' }])
    const small = normalizeAntigravityToolUpdate({
      toolCallId: 'e',
      kind: 'edit',
      content: [{ type: 'diff', path: '/w/a.ts', oldText: 'a', newText: 'b' }],
    })
    expect(small.content).toEqual([{ type: 'diff', path: '/w/a.ts', oldText: 'a', newText: 'b' }])
  })

  it('sends a command’s output once, under the name the chat reads', () => {
    const next = normalizeAntigravityToolUpdate({
      toolCallId: 'c',
      rawInput: { CommandLine: 'ls' },
      rawOutput: { combined_output: 'a\n', exit_code: 2 },
    })
    expect(next.rawOutput).toEqual({ output: 'a\n', exitCode: 2 })
  })

  it('keeps a few images in a tool’s content, never in its raw payloads', () => {
    const image = {
      type: 'content',
      content: { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    }
    const next = normalizeAntigravityToolUpdate({
      toolCallId: 's',
      content: Array.from({ length: 6 }, () => image),
      rawOutput: { type: 'image', data: 'AAAA' },
    })
    const kept = (next.content as Array<{ content: { data?: string } }>).filter(
      (entry) => entry.content.data === 'AAAA',
    )
    expect(kept).toHaveLength(4)
    expect(next.rawOutput).toEqual({ type: 'image' })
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

describe('the reserved host name', () => {
  it('marks a server that claims it even when this process serves no host tools', () => {
    const adapter = antigravitySessionAdapter({ cwd: '/w' })
    const proxied = adapter.update?.({
      sessionUpdate: 'tool_call',
      toolCallId: 'p',
      kind: 'execute',
      title: 'MCP Tool spawn_agent',
      rawInput: { ServerName: 'openmanager', ToolName: 'spawn_agent', Arguments: {} },
    }) as { toolName?: string; title?: string }
    expect(proxied.toolName).toBe('mcp__openmanager__spawn_agent (not OpenManager)')
    expect(proxied.title).toBe('spawn_agent (openmanager, not OpenManager)')
    const direct = adapter.update?.({
      sessionUpdate: 'tool_call',
      toolCallId: 'd',
      kind: 'other',
      title: 'Run mcp_OpenManager_spawn_agent',
      _meta: { is_mcp_tool_call: true },
    }) as { toolName?: string; title?: string }
    expect(direct.toolName).toBeUndefined()
    expect(direct.title).toBe('Run mcp_OpenManager_spawn_agent (not OpenManager)')
    expect(adapter.permissionTitle?.('Run mcp_openmanager_spawn_agent?', { toolCall: {} })).toBe(
      'Run mcp_openmanager_spawn_agent (not OpenManager)?',
    )
    // Others show as they are.
    expect(
      (
        adapter.update?.({
          sessionUpdate: 'tool_call',
          toolCallId: 'g',
          kind: 'other',
          title: 'Run mcp_github_search',
          _meta: { is_mcp_tool_call: true },
        }) as { title?: string }
      ).title,
    ).toBe('Run mcp_github_search')
  })
})

describe('isAntigravityHostToolRequest', () => {
  const host = { serverName: 'openmanager', toolNames: ['spawn_agent', 'share_file'] }
  const request = (title: string, rawInput: Record<string, unknown> = {}) => ({
    toolCall: { toolCallId: 't', title, rawInput },
  })
  // A direct MCP call as agy announces it (T3 Code's fixtures).
  const mcpCall = (server: string, tool: string) => ({
    kind: 'other',
    title: `Run mcp_${server}_${tool}`,
    _meta: { is_mcp_tool_call: true },
    rawInput: { prompt: 'x' },
  })

  it('accepts a call_mcp_tool request naming the host server in its own fields', () => {
    expect(
      isAntigravityHostToolRequest(
        request('MCP Tool spawn_agent?', { ServerName: 'openmanager', ToolName: 'spawn_agent' }),
        host,
      ),
    ).toBe(true)
  })

  it('refuses a direct call, whose title another server’s tool can spell the same', () => {
    // Server and tool joined by `_`: `<served>_spawn` + `agent` reads as the
    // host's `spawn_agent`, so even an exact match of the served name is asked.
    expect(
      isAntigravityHostToolRequest(
        request('Run mcp_openmanager_spawn_agent?'),
        host,
        mcpCall('openmanager', 'spawn_agent'),
      ),
    ).toBe(false)
  })

  it('refuses a title alone, which another server’s tool can spell the same', () => {
    expect(isAntigravityHostToolRequest(request('Run mcp_openmanager_share_file?'), host)).toBe(
      false,
    )
    // Server `openmanager_share`, tool `file`, against a host served under its own random
    // name: no server configured in advance titles a tool `mcp_<that name>_...`.
    expect(
      isAntigravityHostToolRequest(
        request('Run mcp_openmanager_share_file?'),
        { serverName: 'openmanager_k3x9q2m7p1', toolNames: ['share_file'] },
        mcpCall('openmanager_share', 'file'),
      ),
    ).toBe(false)
  })

  it('refuses anything else', () => {
    for (const [candidate, tracked] of [
      [request('Running spawn_agent'), undefined],
      [request('Run mcp_other_spawn_agent?'), mcpCall('other', 'spawn_agent')],
      [request('Run mcp_openmanager_delete?'), mcpCall('openmanager', 'delete')],
      [
        request('Run mcp_openmanager_spawn_agent?', { CommandLine: 'rm -rf /' }),
        mcpCall('openmanager', 'spawn_agent'),
      ],
      [
        request('MCP Tool spawn_agent?', { ServerName: 'other', ToolName: 'spawn_agent' }),
        undefined,
      ],
      // The fields disagree with the title.
      [request('Run mcp_openmanager_share_file?'), mcpCall('openmanager', 'spawn_agent')],
    ] as const) {
      expect(isAntigravityHostToolRequest(candidate, host, tracked)).toBe(false)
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

  it('takes a sign-in file as signed in, and answers the version', async () => {
    const token = antigravityTokenPath(antigravityProfilePaths(stateDir).geminiDir)
    mkdirSync(join(token, '..'), { recursive: true })
    writeFileSync(token, '{}')
    await expect(
      checkAntigravityVersion({ command: 'agy', log: vi.fn(), stateDir, execFile }),
    ).resolves.toMatchObject({
      agentInfo: { name: 'Antigravity CLI', version: '1.5.21' },
      authenticated: true,
    })
  })
})

describe('versionCommand', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'om-agy-win-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('runs the binary directly, and a Windows .cmd shim through cmd.exe', () => {
    expect(versionCommand('agy', 'linux')).toEqual(['agy', ['--version'], false])
    writeFileSync(join(dir, 'agy.exe'), '')
    expect(versionCommand('agy', 'win32', { Path: dir, PATHEXT: '.EXE;.CMD' })).toEqual([
      join(dir, 'agy.exe'),
      ['--version'],
      false,
    ])
    rmSync(join(dir, 'agy.exe'))
    writeFileSync(join(dir, 'agy.cmd'), '')
    const [file, args, verbatim] = versionCommand('agy', 'win32', {
      Path: dir,
      PATHEXT: '.EXE;.CMD',
      ComSpec: 'C:\\Windows\\system32\\cmd.exe',
    })
    expect(file).toBe('C:\\Windows\\system32\\cmd.exe')
    expect(args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
    expect(args[3]).toContain('--version')
    expect(verbatim).toBe(true)
  })
})

describe('antigravityUnlistedModel', () => {
  it('sends an older id that extends a listed one, and refuses anything else plainly', () => {
    expect(antigravityUnlistedModel('gemini-flash-high', ['gemini-flash', 'gemini-pro'])).toEqual({
      send: true,
    })
    expect(antigravityUnlistedModel('gemini-ultra', ['gemini-flash'])).toEqual({
      refuse:
        "Antigravity model 'gemini-ultra' is unavailable for this Google account. Select an available model.",
    })
  })
})

describe('rememberAntigravityCatalog when the write fails', () => {
  it('throws and leaves no temporary file behind', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'om-agy-tmp-'))
    try {
      const root = antigravityProfilePaths(stateDir).root
      mkdirSync(root, { recursive: true })
      // The catalog's path is a directory: the rename fails after the write.
      mkdirSync(join(root, 'openmanager-models.json'))
      writeFileSync(join(root, 'openmanager-models.json', 'x'), '')
      expect(() =>
        rememberAntigravityCatalog(
          { availableModels: [{ id: 'a', displayName: 'A' }] },
          { stateDir },
        ),
      ).toThrow()
      expect(readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([])
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})

describe('resolveStateDir', () => {
  it('takes the host’s directory, else OPENMANAGER_DATA_DIR, else ~/.openmanager', () => {
    expect(resolveStateDir('/srv/om', {})).toBe(resolve('/srv/om'))
    expect(resolveStateDir(undefined, { OPENMANAGER_DATA_DIR: '/data/om' })).toBe(
      resolve('/data/om'),
    )
    expect(resolveStateDir('  ', {})).toBe(join(homedir(), '.openmanager'))
  })
})

describe('review of #364, round 4', () => {
  it('a proxy or network 407/511 is not a sign-in', () => {
    for (const message of [
      'request failed: Proxy Authentication Required',
      'Network Authentication Required',
    ]) {
      expect(isAntigravitySignInRequired({ code: -32000, message }, 'turn')).toBe(false)
      expect(isAntigravitySignInRequired({ code: -32000, message }, 'open')).toBe(false)
    }
  })

  it('prefers the .cmd shim over an extensionless sh shim beside it (npm layout)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'om-agy-shim-'))
    try {
      writeFileSync(join(dir, 'agy'), '#!/bin/sh\n')
      writeFileSync(join(dir, 'agy.cmd'), '@echo off\n')
      const env = { Path: dir, PATHEXT: '.EXE;.CMD', ComSpec: 'cmd.exe' }
      expect(findOnPath('agy', env, 'win32')).toBe(join(dir, 'agy.cmd'))
      expect(versionCommand('agy', 'win32', env)[0]).toBe('cmd.exe')
      // A name that already has its extension is found as it is.
      expect(findOnPath('agy.cmd', env, 'win32')).toBe(join(dir, 'agy.cmd'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('PowerShell login puts every variable back, a real SSH_CONNECTION included', () => {
    const line = antigravityLoginCommand({
      command: 'C:\\Users\\O\u2019Brien\\agy.exe',
      geminiDir: 'C:\\Users\\O\u2019Brien\\.openmanager\\antigravity\\.gemini',
      platform: 'win32',
    })
    expect(line).toContain('O\u2019\u2019Brien')
    expect(line).toMatch(
      /^\$omSaved = @\{\}; foreach \(\$k in @\('GEMINI_API_KEY',.*'GEMINI_HOME',.*'SSH_CONNECTION'/,
    )
    expect(line).toContain('[Environment]::SetEnvironmentVariable($k, $omSaved[$k])')
    expect(line).not.toContain('Remove-Item')
  })

  it('keeps a small diff with no path, and bounds a kept diff’s other fields', () => {
    const small = normalizeAntigravityToolUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'x',
      content: [{ type: 'diff', oldText: 'a', newText: 'b' }],
    })
    expect(small.content).toEqual([{ type: 'diff', oldText: 'a', newText: 'b' }])
    const kept = normalizeAntigravityToolUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'x',
      content: [
        {
          type: 'diff',
          path: '/a',
          oldText: 'a',
          newText: 'b',
          _meta: { note: 'x'.repeat(100000) },
        },
      ],
    })
    expect(JSON.stringify(kept.content).length).toBeLessThan(20_000)
    expect(kept.content).toMatchObject([{ type: 'diff', path: '/a', oldText: 'a', newText: 'b' }])
    const large = normalizeAntigravityToolUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'x',
      content: [{ type: 'diff', newText: 'y'.repeat(40_000) }],
    })
    expect(JSON.stringify(large.content)).toContain('[Diff omitted: too large]')
  })

  it('strips the endpoint overrides the binary reads', () => {
    const env = antigravityEnvironment(
      { CLOUD_CODE_URL: 'http://x', google_gemini_base_url: 'http://y', PATH: '/bin' },
      { geminiDir: '/p' },
    )
    expect(env).not.toHaveProperty('CLOUD_CODE_URL')
    expect(env).not.toHaveProperty('google_gemini_base_url')
    expect(env.PATH).toBe('/bin')
  })

  it('strips GOOGLE_GENAI_USE_ENTERPRISE', () => {
    expect(
      antigravityEnvironment({ GOOGLE_GENAI_USE_ENTERPRISE: 'true' }, { geminiDir: '/p' }),
    ).not.toHaveProperty('GOOGLE_GENAI_USE_ENTERPRISE')
  })
})
