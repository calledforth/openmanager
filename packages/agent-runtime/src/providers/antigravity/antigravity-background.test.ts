import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendEvent } from '../../backends/Backend.js'
import { InteractionBroker } from '../../core/InteractionBroker.js'
import { PermissionBroker } from '../../core/PermissionBroker.js'
import { AcpSessionRuntimeImpl } from '../../session/AcpSessionRuntimeImpl.js'
import { SessionRuntimeRegistryImpl } from '../../session/SessionRuntimeRegistryImpl.js'
import {
  FakeConnectionFactory,
  type FakeAcpConnection,
  type FakeWire,
} from '../../session/test-connection.js'
import type { AcpProviderConfig } from '../index.js'
import {
  ANTIGRAVITY_APP_DATA_DIR,
  antigravity,
  antigravityProfilePaths,
  antigravitySessionAdapter,
} from './index.js'

/**
 * A session whose agent left subagents of its own working in the background
 * (Antigravity's, which live in its process): the registry must not reap or
 * evict it for being idle, an explicit stop still stops it, and a host
 * listener that throws on one of their reports must not take the server down.
 * From the final review of #367.
 */

const SESSION = 'session-1'
const CHILD = 'a357bf2720914589dd1ec49f7a816115'
let stateDir: string
let home: string
let cwd: string
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'om-agy-bg-state-'))
  home = mkdtempSync(join(tmpdir(), 'om-agy-bg-home-'))
  cwd = mkdtempSync(join(tmpdir(), 'om-agy-bg-cwd-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('ACP_ANTIGRAVITY_BIN', 'agy-under-test')
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of [stateDir, home, cwd]) rmSync(dir, { recursive: true, force: true })
})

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
const named = (events: BackendEvent[], name: string) =>
  events.filter((event) => event.event === name)

function wire(extra: FakeWire = {}) {
  let endPrompt: (stopReason: string) => void = () => undefined
  const base: FakeWire = {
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
    ...extra,
  }
  return { base, end: (reason = 'end_turn') => endPrompt(reason) }
}

/** A registry with one Antigravity session whose turn launched a subagent
 * that is still running, in the background, after the turn ended. */
async function withBackgroundSubagent(log = vi.fn()) {
  const { base, end } = wire()
  const connections = new FakeConnectionFactory(base)
  const events: BackendEvent[] = []
  let runtime!: AcpSessionRuntimeImpl
  const registry = new SessionRuntimeRegistryImpl({
    runtimes: {
      create: (spec) => {
        runtime = new AcpSessionRuntimeImpl(spec, {
          config,
          host: { log, onSessionTitle: vi.fn(), stateDir },
          permissions: new PermissionBroker(() => undefined),
          interactions: new InteractionBroker(() => undefined),
          connections,
        })
        runtime.events((event) => events.push(event))
        return runtime
      },
    },
    onEvent: () => undefined,
    log: vi.fn(),
  })
  await registry.ensureStarted({
    threadId: 'thread-1',
    providerId: 'antigravity',
    workspaceId: 'ws',
    cwd,
  })
  registry.beginTurn('thread-1', { userMessageId: 'u1', startedAt: Date.now() })
  const turn = runtime.prompt({ prompt: { text: 'go', blocks: [{ type: 'text', text: 'go' }] } })
  await vi.waitFor(() => expect(named(events, 'prompt_started')).toHaveLength(1))
  await (connections.last as FakeAcpConnection).sessionUpdate({
    sessionId: SESSION,
    update: INVOKE,
  } as never)
  childStarted('call_1')
  await vi.waitFor(() =>
    expect(named(events, 'subtask_update').map((event) => event.data)).toContainEqual(
      expect.objectContaining({ providerTaskId: CHILD }),
    ),
  )
  end()
  await turn
  registry.endTurn('thread-1')
  return { registry, runtime: () => runtime, events }
}

describe('a session with subagents running in the background', () => {
  it('is busy, so the reaper and eviction leave it, until they are done', async () => {
    const { registry, runtime, events } = await withBackgroundSubagent()
    expect(runtime().busy).toBe(true)
    expect(registry.idleSince(0)).toEqual([])
    expect(await registry.reapIdle(0)).toEqual([])
    expect(named(events, 'process_exited')).toHaveLength(0)
    // Done: idle again, and reapable.
    childReported('Found it.')
    await vi.waitFor(() =>
      expect(named(events, 'subtask_update').at(-1)?.data).toMatchObject({ status: 'completed' }),
    )
    expect(runtime().busy).toBe(false)
    expect(await registry.reapIdle(0)).toEqual(['thread-1'])
  })

  it('still yields to an explicit stop (as a sign-in change stops it)', async () => {
    const { registry, runtime, events } = await withBackgroundSubagent()
    expect(runtime().busy).toBe(true)
    await registry.remove('thread-1', { reason: 'credential_changed' })
    expect(named(events, 'process_exited')).toHaveLength(1)
    expect(runtime().busy).toBe(false)
  })

  it('still yields to the server shutting down', async () => {
    const { registry, runtime, events } = await withBackgroundSubagent()
    expect(runtime().busy).toBe(true)
    await registry.shutdown({ reason: 'disposed' })
    expect(named(events, 'process_exited')).toHaveLength(1)
  })
})

describe('a host listener that throws on a subagent report', () => {
  it('is logged, and the follower carries on', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const { base, end } = wire()
      const connections = new FakeConnectionFactory(base)
      const events: BackendEvent[] = []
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
      let thrown = false
      runtime.events((event) => {
        if (
          !thrown &&
          event.event === 'subtask_update' &&
          (event.data as { providerTaskId?: string }).providerTaskId
        ) {
          thrown = true
          throw new Error('host failed to persist the subagent')
        }
      })
      await runtime.start()
      const turn = runtime.prompt({
        prompt: { text: 'go', blocks: [{ type: 'text', text: 'go' }] },
      })
      await vi.waitFor(() => expect(named(events, 'prompt_started')).toHaveLength(1))
      await (connections.last as FakeAcpConnection).sessionUpdate({
        sessionId: SESSION,
        update: INVOKE,
      } as never)
      childStarted('call_1')
      await vi.waitFor(() => expect(thrown).toBe(true))
      end()
      await turn
      // The loop lives on: the child's report still settles it.
      childReported('Found it.')
      await vi.waitFor(() =>
        expect(named(events, 'subtask_update').at(-1)?.data).toMatchObject({
          status: 'completed',
        }),
      )
      await runtime.stop({ reason: 'disposed' })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unhandled).toEqual([])
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Provider hook subtaskWatch.emit failed; carrying on without it',
        }),
      )
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('the cancel watchdog, with a host listener that throws', () => {
  it('still replaces the process, and nothing goes unhandled', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const { base } = wire({
        prompt: () => new Promise(() => undefined),
        cancel: async () => ({}),
      })
      const connections = new FakeConnectionFactory(base)
      const events: BackendEvent[] = []
      const runtime = new AcpSessionRuntimeImpl(
        { threadId: 'thread-1', workspaceId: 'ws', cwd, providerId: 'antigravity' },
        {
          config: { ...config, cancel: { awaitPromptMs: 20 } },
          host: { log: vi.fn(), onSessionTitle: vi.fn(), stateDir },
          permissions: new PermissionBroker(() => undefined),
          interactions: new InteractionBroker(() => undefined),
          connections,
        },
      )
      runtime.events((event) => events.push(event))
      runtime.events((event) => {
        if (event.event === 'prompt_completed') throw new Error('host listener failed')
      })
      await runtime.start()
      void runtime
        .prompt({ prompt: { text: 'go', blocks: [{ type: 'text', text: 'go' }] } })
        .catch(() => undefined)
      await vi.waitFor(() => expect(named(events, 'prompt_started')).toHaveLength(1))
      await runtime.cancel()
      await vi.waitFor(() => expect(named(events, 'process_exited')).toHaveLength(1))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
