import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendEvent } from '../../backends/Backend.js'
import { InteractionBroker } from '../../core/InteractionBroker.js'
import { PermissionBroker } from '../../core/PermissionBroker.js'
import { AcpProbeRuntimeImpl } from '../../session/AcpProbeRuntimeImpl.js'
import { AcpSessionRuntimeImpl } from '../../session/AcpSessionRuntimeImpl.js'
import { FakeConnectionFactory, type FakeWire } from '../../session/test-connection.js'
import { cursor } from '../cursor.js'
import type { AcpProviderConfig } from '../index.js'
import { antigravity, antigravityProfilePaths, antigravityTokenPath } from './index.js'
import { ANTIGRAVITY_APP_DATA_DIR } from './profile.js'
import { readAntigravityUsageMemory, resetAntigravityUsageGuards } from './usage.js'

/** agy 1.5.21's `initialize`, trimmed. */
const INITIALIZE = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    sessionCapabilities: { resume: {} },
    _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
  },
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.21' },
  authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
}
/** `_meta.antigravity.tier` as `auth.TierInfo` marshals it (1.5.21); the
 * values are made up, as no signed-in run was possible. */
const TIER = {
  _meta: {
    antigravity: {
      tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: 'https://one.google.com' },
    },
  },
}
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
const QUOTA_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x6e]),
  Buffer.from(
    'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.',
  ),
])
const RATE_LIMIT_ERROR = Buffer.from(
  'Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:RATE_LIMIT_EXCEEDED] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s]]',
)
const USER_INPUT = 14
const PLANNER_RESPONSE = 15
const ERROR = 17

let stateDir: string
let home: string
let cwd: string

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'om-agy-usage-state-'))
  home = mkdtempSync(join(tmpdir(), 'om-agy-usage-home-'))
  cwd = mkdtempSync(join(tmpdir(), 'om-agy-usage-cwd-'))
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

/** Steps the CLI would have written to the session's log. */
function appendSteps(sessionId: string, steps: ReadonlyArray<readonly [number, Uint8Array]>) {
  const conversations = join(
    antigravityProfilePaths(stateDir).geminiDir,
    ANTIGRAVITY_APP_DATA_DIR,
    'conversations',
  )
  mkdirSync(conversations, { recursive: true })
  const database = new DatabaseSync(join(conversations, `${sessionId}.db`))
  try {
    database.exec(
      'CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)',
    )
    const next = database.prepare('SELECT coalesce(max(idx), -1) + 1 AS idx FROM steps').get()!
      .idx as number
    const insert = database.prepare('INSERT INTO steps VALUES (?, ?, ?)')
    steps.forEach(([type, payload], offset) => insert.run(next + offset, type, payload))
  } finally {
    database.close()
  }
}

function build(wire: FakeWire, config: AcpProviderConfig = antigravity) {
  const events: BackendEvent[] = []
  const connections = new FakeConnectionFactory({
    initialize: async () => INITIALIZE,
    authenticate: async () => TIER,
    newSession: async () => ({ sessionId: 'session-1', configOptions: [MODEL_OPTION], ...TIER }),
    ...wire,
  })
  const log = vi.fn()
  const runtime = new AcpSessionRuntimeImpl(
    { threadId: 'thread-1', workspaceId: 'ws', cwd, providerId: 'antigravity' },
    {
      config,
      host: { log, onSessionTitle: vi.fn(), stateDir },
      permissions: new PermissionBroker(() => undefined),
      interactions: new InteractionBroker(() => undefined),
      connections,
    },
  )
  runtime.events((event) => events.push(event))
  return { runtime, events, log }
}

const of = (events: BackendEvent[], name: string) => events.filter((event) => event.event === name)
const send = { prompt: { text: 'hi', blocks: [{ type: 'text' as const, text: 'hi' }] } }

describe('Antigravity plan', () => {
  it('names the account by the plan sign-in answers with, and remembers it', async () => {
    const { runtime, events } = build({})
    await runtime.start()
    expect(of(events, 'authenticated')[0]?.data).toEqual({
      methodId: 'oauth-personal',
      accountLabel: 'Google AI Pro',
    })
    expect(readAntigravityUsageMemory(stateDir).plan).toBe('Google AI Pro')
  })

  it('says no account when sign-in names no plan', async () => {
    const { runtime, events } = build({
      authenticate: async () => ({}),
      newSession: async () => ({ sessionId: 'session-1' }),
    })
    await runtime.start()
    expect(of(events, 'authenticated')[0]?.data).toEqual({ methodId: 'oauth-personal' })
    expect(readAntigravityUsageMemory(stateDir).plan).toBeUndefined()
  })
})

describe('Antigravity turn quota', () => {
  it('ends a turn the CLI answered as end_turn on its quota error as usage_limit', async () => {
    const { runtime, events } = build({
      prompt: async () => {
        appendSteps('session-1', [
          [USER_INPUT, Buffer.from('hi')],
          [ERROR, QUOTA_ERROR],
        ])
        return { stopReason: 'end_turn' }
      },
    })
    const before = Date.now()
    await expect(runtime.prompt(send)).rejects.toThrow('Antigravity quota')
    expect(of(events, 'prompt_completed')).toHaveLength(0)
    const [update] = of(events, 'usage_limits_update')
    expect(update?.data).toMatchObject({
      windowId: 'model:gemini-pro',
      label: 'Quota · Gemini Pro',
      group: 'other',
      status: 'limited',
      usedPercentAtLeast: 100,
    })
    const resetsAt = Date.parse((update?.data as { resetsAt: string }).resetsAt)
    expect(resetsAt - before).toBeGreaterThanOrEqual(282_000)
    expect(resetsAt - before).toBeLessThan(290_000)
    const [error] = of(events, 'rpc_error')
    expect(error?.data).toMatchObject({
      source: 'session/prompt',
      problem: {
        code: 'usage_limit',
        detail:
          'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.',
      },
    })

    // The next clean turn on that model releases the window, once.
    const { runtime: next, events: nextEvents } = build({
      prompt: async () => {
        appendSteps('session-1', [
          [USER_INPUT, Buffer.from('again')],
          [PLANNER_RESPONSE, Buffer.from('ok')],
        ])
        return { stopReason: 'end_turn' }
      },
    })
    await next.prompt(send)
    expect(of(nextEvents, 'prompt_completed')).toHaveLength(1)
    expect(of(nextEvents, 'usage_limits_update').map((event) => event.data)).toEqual([
      { windowId: 'model:gemini-pro', label: 'Quota · Gemini Pro', group: 'other', status: 'ok' },
    ])
    await next.prompt(send)
    expect(of(nextEvents, 'usage_limits_update')).toHaveLength(1)
  })

  it('never takes a refusal stop reason alone as the quota: the model may have declined', async () => {
    const { runtime, events } = build({
      prompt: async () => {
        appendSteps('session-1', [
          [14, Buffer.from('hi')],
          [15, Buffer.from('I cannot help with that.')],
        ])
        return { stopReason: 'refusal' }
      },
    })
    await runtime.prompt(send)
    expect(of(events, 'prompt_completed').map((event) => event.data)).toEqual([
      expect.objectContaining({ stopReason: 'refusal' }),
    ])
    expect(of(events, 'usage_limits_update')).toHaveLength(0)
    expect(of(events, 'rpc_error')).toHaveLength(0)
    expect(readAntigravityUsageMemory(stateDir).quotas).toEqual({})
  })

  it('claims the quota on a refusal only with its quota error step', async () => {
    const { runtime, events } = build({
      prompt: async () => {
        appendSteps('session-1', [[ERROR, QUOTA_ERROR]])
        return { stopReason: 'refusal' }
      },
    })
    await expect(runtime.prompt(send)).rejects.toThrow('Antigravity quota')
    expect(of(events, 'usage_limits_update')[0]?.data).toMatchObject({ status: 'limited' })
  })

  it('reports a short rate limit without touching the limits', async () => {
    const { runtime, events } = build({
      prompt: async () => {
        appendSteps('session-1', [[ERROR, RATE_LIMIT_ERROR]])
        return { stopReason: 'end_turn' }
      },
    })
    await expect(runtime.prompt(send)).rejects.toThrow('rate limited')
    expect(of(events, 'usage_limits_update')).toHaveLength(0)
    expect(of(events, 'rpc_error')[0]?.data).toMatchObject({
      problem: { code: 'rate_limited', action: 'retry' },
    })
  })

  it('reports an error step once, not again on a turn that added no steps', async () => {
    let turns = 0
    const { runtime, events } = build({
      prompt: async () => {
        turns += 1
        if (turns === 1) appendSteps('session-1', [[ERROR, QUOTA_ERROR]])
        return { stopReason: 'end_turn' }
      },
    })
    await expect(runtime.prompt(send)).rejects.toThrow()
    await runtime.prompt(send)
    expect(of(events, 'rpc_error')).toHaveLength(1)
    expect(of(events, 'prompt_completed')).toHaveLength(1)
  })

  it('completes a turn whose log cannot be read, or that has none', async () => {
    const { runtime, events } = build({ prompt: async () => ({ stopReason: 'end_turn' }) })
    await runtime.prompt(send)
    expect(of(events, 'prompt_completed')).toHaveLength(1)
    const conversations = join(
      antigravityProfilePaths(stateDir).geminiDir,
      ANTIGRAVITY_APP_DATA_DIR,
      'conversations',
    )
    mkdirSync(conversations, { recursive: true })
    writeFileSync(join(conversations, 'session-1.db'), 'not a database')
    await runtime.prompt(send)
    expect(of(events, 'prompt_completed')).toHaveLength(2)
  })
})

describe('turnOutcome in the ACP runtime', () => {
  const withOutcome = (
    turnOutcome: NonNullable<ReturnType<NonNullable<AcpProviderConfig['session']>>['turnOutcome']>,
  ) => ({
    ...antigravity,
    session: (context: { cwd: string }) => ({ ...antigravity.session!(context), turnOutcome }),
  })

  it('never fails a turn on a hook that throws', async () => {
    const { runtime, events, log } = build(
      { prompt: async () => ({ stopReason: 'end_turn' }) },
      withOutcome(async () => {
        throw new Error('disk on fire')
      }),
    )
    await runtime.prompt(send)
    expect(of(events, 'prompt_completed')).toHaveLength(1)
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Provider hook turnOutcome failed; carrying on without it',
      }),
    )
  })

  it('waits for a slow hook only so long', async () => {
    const { runtime, events } = build(
      { prompt: async () => ({ stopReason: 'end_turn' }) },
      withOutcome(() => new Promise(() => undefined)),
    )
    const started = Date.now()
    await runtime.prompt(send)
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(of(events, 'prompt_completed')).toHaveLength(1)
  })
})

describe('Antigravity limits outside a session', () => {
  const probe = (config: AcpProviderConfig = antigravity) =>
    new AcpProbeRuntimeImpl(
      { providerId: 'antigravity', cwd },
      { config, host: { log: vi.fn(), stateDir }, connections: new FakeConnectionFactory({}) },
    )

  it('shows no limits at all with /usage turned off, starting nothing', async () => {
    vi.stubEnv('OPENMANAGER_ANTIGRAVITY_USAGE_READ', 'off')
    const connections = new FakeConnectionFactory({})
    const execFile = vi.fn()
    const reader = new AcpProbeRuntimeImpl(
      { providerId: 'antigravity', cwd },
      { config: antigravity, host: { log: vi.fn(), stateDir }, connections, execFile },
    )
    expect(await reader.readUsageLimits!()).toEqual({ outcome: 'unsupported' })
    expect(connections.connections).toHaveLength(0)
    expect(execFile).not.toHaveBeenCalled()
    await reader.dispose()
  })

  it('fails while not signed in, so the last numbers stay up', async () => {
    unlinkSync(antigravityTokenPath(antigravityProfilePaths(stateDir).geminiDir))
    const execFile = vi.fn()
    const reader = new AcpProbeRuntimeImpl(
      { providerId: 'antigravity', cwd },
      {
        config: antigravity,
        host: { log: vi.fn(), stateDir },
        connections: new FakeConnectionFactory({}),
        execFile,
      },
    )
    await expect(reader.readUsageLimits!()).rejects.toThrow('not signed in')
    expect(execFile).not.toHaveBeenCalled()
    await reader.dispose()
  })

  it("adds the CLI's own /usage numbers, never starting the ACP server", async () => {
    const { geminiDir } = antigravityProfilePaths(stateDir)
    mkdirSync(join(geminiDir, ANTIGRAVITY_APP_DATA_DIR), { recursive: true })
    writeFileSync(antigravityTokenPath(geminiDir), 'opaque')
    const connections = new FakeConnectionFactory({})
    const execFile = vi.fn(async (_command: string, args: readonly string[]) => ({
      stdout:
        args[0] === '--version'
          ? '1.5.21\n'
          : JSON.stringify({
              conversation_id: '',
              status: 'SUCCESS',
              num_turns: 0,
              command: {
                name: 'usage',
                data: {
                  groups: [
                    {
                      name: 'Pro',
                      buckets: [{ id: 'pro', name: '5-hour', remaining_fraction: 0.9 }],
                    },
                  ],
                },
              },
            }),
    }))
    const reader = new AcpProbeRuntimeImpl(
      { providerId: 'antigravity', cwd },
      { config: antigravity, host: { log: vi.fn(), stateDir }, connections, execFile },
    )
    expect(await reader.readUsageLimits!()).toMatchObject({
      outcome: 'ok',
      reading: { windows: [{ id: 'bucket:pro', usedPercent: 10 }] },
    })
    expect(connections.connections).toHaveLength(0)
    const usageCall = execFile.mock.calls.find(([, args]) => args[1] === '/usage')
    expect(usageCall?.[0]).toBe('agy-under-test')
    await reader.dispose()
  })

  it('is absent for a provider with no route to its limits', async () => {
    expect(probe().readUsageLimits).toBeTypeOf('function')
    expect(probe(cursor).readUsageLimits).toBeUndefined()
  })
})
