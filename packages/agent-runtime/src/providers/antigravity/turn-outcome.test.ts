import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendEvent } from '../../backends/Backend.js'
import { InteractionBroker } from '../../core/InteractionBroker.js'
import { PermissionBroker } from '../../core/PermissionBroker.js'
import { AcpSessionRuntimeImpl } from '../../session/AcpSessionRuntimeImpl.js'
import type { SessionRuntimeSpec } from '../../session/SessionRuntime.js'
import {
  FakeConnectionFactory,
  type FakeAcpConnection,
  type FakeWire,
} from '../../session/test-connection.js'
import type { AcpProviderConfig, AcpTurn, AcpTurnStart } from '../index.js'
import { antigravity, antigravityProfilePaths, antigravityTokenPath } from './index.js'
import { ANTIGRAVITY_APP_DATA_DIR } from './profile.js'
import {
  createAntigravityTurnTracker,
  readAntigravityUsageMemory,
  resetAntigravityUsageGuards,
} from './usage.js'

/** Regressions from review: what a turn's outcome read may and may not
 * report across processes, cancels, deadlines and other errors. */

const USER_INPUT = 14
const PLANNER_RESPONSE = 15
const ERROR = 17
const MODEL_OPTION = {
  id: 'model',
  name: 'Model',
  type: 'select',
  currentValue: 'gemini-pro',
  options: [
    { value: 'gemini-pro', name: 'Gemini Pro' },
    { value: 'gemini-fast', name: 'Gemini Fast' },
  ],
}
const QUOTA_ERROR = Buffer.from(
  'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 4m42s.',
)

let stateDir: string
let home: string
let cwd: string
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'om-agy-turn-state-'))
  home = mkdtempSync(join(tmpdir(), 'om-agy-turn-home-'))
  cwd = mkdtempSync(join(tmpdir(), 'om-agy-turn-cwd-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('ACP_ANTIGRAVITY_BIN', 'agy-under-test')
  // Signed in: what sessions remember belongs to this sign-in.
  const { geminiDir } = antigravityProfilePaths(stateDir)
  mkdirSync(join(geminiDir, ANTIGRAVITY_APP_DATA_DIR), { recursive: true })
  writeFileSync(antigravityTokenPath(geminiDir), 'opaque')
})
afterEach(() => {
  resetAntigravityUsageGuards()
  vi.unstubAllEnvs()
  for (const dir of [stateDir, home, cwd]) rmSync(dir, { recursive: true, force: true })
})

const conversations = () =>
  join(antigravityProfilePaths(stateDir).geminiDir, ANTIGRAVITY_APP_DATA_DIR, 'conversations')

function appendSteps(steps: ReadonlyArray<readonly [number, Uint8Array | string]>) {
  mkdirSync(conversations(), { recursive: true })
  const database = new DatabaseSync(join(conversations(), 'session-1.db'))
  try {
    database.exec(
      'CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)',
    )
    const next = database.prepare('SELECT coalesce(max(idx), -1) + 1 AS idx FROM steps').get()!
      .idx as number
    const insert = database.prepare('INSERT INTO steps VALUES (?, ?, ?)')
    steps.forEach(([type, payload], offset) =>
      insert.run(next + offset, type, typeof payload === 'string' ? Buffer.from(payload) : payload),
    )
  } finally {
    database.close()
  }
}

function build(
  wire: FakeWire,
  options: { config?: AcpProviderConfig; spec?: Partial<SessionRuntimeSpec> } = {},
) {
  const events: BackendEvent[] = []
  const connections = new FakeConnectionFactory({
    initialize: async () => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      authMethods: [],
    }),
    newSession: async () => ({ sessionId: 'session-1', configOptions: [MODEL_OPTION] }),
    resumeSession: async () => ({ configOptions: [MODEL_OPTION] }),
    ...wire,
  })
  const runtime = new AcpSessionRuntimeImpl(
    {
      threadId: 'thread-1',
      workspaceId: 'ws',
      cwd,
      providerId: 'antigravity',
      ...options.spec,
    },
    {
      config: options.config ?? antigravity,
      host: { log: vi.fn(), onSessionTitle: vi.fn(), stateDir },
      permissions: new PermissionBroker(() => undefined),
      interactions: new InteractionBroker(() => undefined),
      connections,
    },
  )
  runtime.events((event) => events.push(event))
  return { runtime, events, connections }
}

const of = (events: BackendEvent[], name: string) => events.filter((event) => event.event === name)
const send = { prompt: { text: 'hi', blocks: [{ type: 'text' as const, text: 'hi' }] } }
const outcomeOf = (promise: Promise<void>) =>
  promise.then(
    () => 'completed',
    (error: Error) => `failed: ${error.message}`,
  )
const quotaTurn = () => {
  appendSteps([
    [USER_INPUT, 'hi'],
    [ERROR, QUOTA_ERROR],
  ])
  return { stopReason: 'end_turn' }
}

describe('an earlier error is never this turn’s', () => {
  it('a new process does not re-report an old error on a turn that added no step', async () => {
    const first = build({ prompt: async () => quotaTurn() })
    await expect(first.runtime.prompt(send)).rejects.toThrow()
    const second = build({ prompt: async () => ({ stopReason: 'end_turn' }) })
    expect(await outcomeOf(second.runtime.prompt(send))).toBe('completed')
    expect(of(second.events, 'usage_limits_update')).toHaveLength(0)
    expect(of(second.events, 'rpc_error')).toHaveLength(0)
  })

  it('a resumed session reads only its new turn, and releases the quota on a clean one', async () => {
    const first = build({ prompt: async () => quotaTurn() })
    await expect(first.runtime.prompt(send)).rejects.toThrow()
    const resumed = build(
      {
        prompt: async () => {
          appendSteps([
            [USER_INPUT, 'again'],
            [PLANNER_RESPONSE, 'ok'],
          ])
          return { stopReason: 'end_turn' }
        },
      },
      { spec: { sessionId: 'session-1' } },
    )
    expect(await outcomeOf(resumed.runtime.prompt(send))).toBe('completed')
    expect(of(resumed.events, 'usage_limits_update').map((event) => event.data)).toEqual([
      expect.objectContaining({ windowId: 'model:gemini-pro', status: 'ok' }),
    ])
    expect(readAntigravityUsageMemory(stateDir).quotas).toEqual({})
  })

  it('a turn that added no step keeps the quota remembered and says nothing', async () => {
    let turns = 0
    const { runtime, events } = build({
      prompt: async () => (++turns === 1 ? quotaTurn() : { stopReason: 'end_turn' }),
    })
    await expect(runtime.prompt(send)).rejects.toThrow()
    await runtime.prompt(send)
    expect(
      of(events, 'usage_limits_update').map((event) => (event.data as { status: string }).status),
    ).toEqual(['limited'])
    expect(Object.keys(readAntigravityUsageMemory(stateDir).quotas)).toEqual(['model:gemini-pro'])
  })

  it('a cancelled turn that ended on an error does not pass it to the next', async () => {
    let turns = 0
    const { runtime, events } = build({
      prompt: async () => {
        if (++turns > 1) return { stopReason: 'end_turn' }
        quotaTurn()
        return { stopReason: 'cancelled' }
      },
    })
    await runtime.prompt(send)
    expect(await outcomeOf(runtime.prompt(send))).toBe('completed')
    expect(of(events, 'rpc_error')).toHaveLength(0)
  })
})

describe('the outcome read and the turn', () => {
  it('a Stop while the baseline is read keeps the prompt from being sent', async () => {
    let release: (() => void) | undefined
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn' }))
    const cancel = vi.fn(async () => undefined)
    const tracker = createAntigravityTurnTracker()
    const config: AcpProviderConfig = {
      ...antigravity,
      session: (context) => ({
        ...antigravity.session!(context),
        turnStarting: async (turn: AcpTurnStart) => {
          await new Promise<void>((resolve) => (release = resolve))
          return tracker.turnStarting(turn)
        },
        turnOutcome: tracker.turnOutcome,
      }),
    }
    const { runtime, events } = build({ prompt, cancel }, { config })
    const turn = outcomeOf(runtime.prompt(send))
    await vi.waitFor(() => expect(release).not.toBe(undefined))
    await runtime.cancel()
    release!()
    expect(await turn).toBe('completed')
    expect(prompt).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    expect(of(events, 'prompt_completed').map((event) => event.data)).toEqual([
      { stopReason: 'cancelled' },
    ])
  })

  it('files the quota under the model the turn was sent on', async () => {
    const built = build({
      prompt: async () => {
        // The model changes while the turn runs.
        await (built.connections.last as FakeAcpConnection).sessionUpdate({
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: [{ ...MODEL_OPTION, currentValue: 'gemini-fast' }],
          },
        })
        return quotaTurn()
      },
    })
    await expect(built.runtime.prompt(send)).rejects.toThrow()
    expect(of(built.events, 'usage_limits_update')[0]?.data).toMatchObject({
      windowId: 'model:gemini-pro',
    })
  })

  it('a cancel while the outcome is read stops the read, never reaching the idle agent', async () => {
    let release: (() => void) | undefined
    const cancel = vi.fn(async () => undefined)
    const tracker = createAntigravityTurnTracker()
    const config: AcpProviderConfig = {
      ...antigravity,
      session: (context) => ({
        ...antigravity.session!(context),
        turnStarting: tracker.turnStarting,
        turnOutcome: async (turn: AcpTurn) => {
          await new Promise<void>((resolve) => (release = resolve))
          return tracker.turnOutcome(turn)
        },
      }),
    }
    const { runtime, events } = build({ prompt: async () => quotaTurn(), cancel }, { config })
    const turn = outcomeOf(runtime.prompt(send))
    await vi.waitFor(() => expect(release).not.toBe(undefined))
    await new Promise((resolve) => setTimeout(resolve, 20))
    await runtime.cancel()
    release!()
    expect(await turn).toBe('completed')
    expect(cancel).not.toHaveBeenCalled()
    expect(of(events, 'rpc_error')).toHaveLength(0)
    expect(readAntigravityUsageMemory(stateDir).quotas).toEqual({})
  })

  it('a read past its deadline leaves nothing behind', async () => {
    const tracker = createAntigravityTurnTracker()
    const start = new AbortController()
    const base: AcpTurnStart = {
      sessionId: 'session-1',
      model: { id: 'gemini-pro', name: 'Gemini Pro' },
      stateDir,
      signal: start.signal,
    }
    await tracker.turnStarting(base)
    quotaTurn()
    const late = new AbortController()
    late.abort()
    expect(
      await tracker.turnOutcome({ ...base, stopReason: 'end_turn', signal: late.signal }),
    ).toBeUndefined()
    expect(readAntigravityUsageMemory(stateDir).quotas).toEqual({})
  })

  it('a turn the cancel watchdog already ended says nothing more', async () => {
    let answer: (value: unknown) => void = () => undefined
    const { runtime, events } = build(
      {
        prompt: () =>
          new Promise((resolve) => {
            answer = resolve
          }),
        cancel: async () => undefined,
      },
      { config: { ...antigravity, cancel: { awaitPromptMs: 30 } } },
    )
    const turn = outcomeOf(runtime.prompt(send))
    await vi.waitFor(() => expect(of(events, 'prompt_started')).toHaveLength(1))
    await runtime.cancel()
    await vi.waitFor(() => expect(of(events, 'prompt_completed')).toHaveLength(1))
    answer(quotaTurn())
    await turn
    expect(of(events, 'rpc_error')).toHaveLength(0)
    expect(of(events, 'prompt_completed')).toHaveLength(1)
  })
})

describe('other errors a turn ended on', () => {
  const failWith = async (payload: string) => {
    const { runtime, events } = build({
      prompt: async () => {
        appendSteps([
          [USER_INPUT, 'hi'],
          [ERROR, payload],
        ])
        return { stopReason: 'end_turn' }
      },
    })
    const result = await outcomeOf(runtime.prompt(send))
    return { result, error: of(events, 'rpc_error')[0]?.data, events }
  }

  it('fails a server error with the CLI’s message, to retry', async () => {
    const { result, error, events } = await failWith(
      'Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad Gateway: Failed to connect to backend API, Status: 502 Bad Gateway, Details: []\n(1) attached stack trace',
    )
    expect(result).toContain('Bad Gateway')
    expect(error).toMatchObject({
      problem: {
        code: 'server_error',
        action: 'retry',
        detail: 'Bad Gateway: Failed to connect to backend API',
      },
    })
    expect(of(events, 'usage_limits_update')).toHaveLength(0)
  })

  it('asks to verify the account on VALIDATION_REQUIRED', async () => {
    const body = JSON.stringify({
      error: {
        code: 403,
        status: 'PERMISSION_DENIED',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'VALIDATION_REQUIRED',
            metadata: { validation_url: 'https://accounts.google.com/signin/continue?plt=x' },
          },
        ],
      },
    })
    const { error } = await failWith(
      `Verification Required\u0012PERMISSION_DENIED (code 403): Verify your account to continue.\u001aHTTP 403 Forbidden\n\n${body}\n`,
    )
    expect(error).toMatchObject({
      message: 'Verify your Google account, then retry this turn.',
      problem: {
        code: 'unauthorized',
        detail:
          'Open https://accounts.google.com/signin/continue in a browser signed in to that account, or run agy in a terminal to get the link.',
      },
    })
    // The one-time flow token in the link's query never reaches the transcript.
    expect(JSON.stringify(error)).not.toContain('plt=x')
  })

  it('says a conversation with a broken thinking signature cannot go on', async () => {
    const { error } = await failWith(
      'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"}}, Status: INVALID_ARGUMENT, Details: []',
    )
    expect(error).toMatchObject({ problem: { code: 'unknown' } })
    expect((error as { message: string }).message).toContain('can no longer be sent')
  })

  it('fails an error it cannot read with a generic message', async () => {
    const { result, error } = await failWith('\u0000\u0001garbage')
    expect(result).toBe('failed: Antigravity stopped this turn because of an error.')
    expect(error).toMatchObject({ problem: { code: 'unknown' } })
  })
})
