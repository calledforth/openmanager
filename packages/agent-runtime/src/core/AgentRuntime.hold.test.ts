import { describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '@agentpack/contract'
import { claude, codex, cursor, opencode } from '../providers/index.js'
import { antigravity } from '../providers/antigravity/index.js'
import type { AcpConnectionSpec } from '../session/AcpConnection.js'
import { FakeConnectionFactory, type FakeWire } from '../session/test-connection.js'
import { AgentRuntime } from './AgentRuntime.js'
import { ProviderHeldError } from './errors.js'

/** `holdProvider` and `stopProviderRuntimes`, the pair a sign-in uses to keep
 * a provider from running on a credential that is being replaced. Turned
 * from the review probes of #366 into regressions. */

const configs = { cursor, opencode, claude, codex, antigravity }
const A = { providerId: 'cursor' as const, workspaceId: 'C:/a', cwd: 'C:/a' }
const B = { providerId: 'cursor' as const, workspaceId: 'C:/b', cwd: 'C:/b' }
const PROMPT = { text: 'hi', blocks: [{ type: 'text' as const, text: 'hi' }] }

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function setup(wire: (spec: AcpConnectionSpec) => FakeWire) {
  const events: AgentEvent[] = []
  const connections = new FakeConnectionFactory(wire)
  const runtime = new AgentRuntime(
    { emitEvent: (event) => events.push(event), log: vi.fn() },
    configs,
    { connections, reaper: { idleMs: 60_000, schedule: () => ({ cancel: vi.fn() }) } },
  )
  return { runtime, connections, events }
}

describe('holding a provider', () => {
  it('waits for a start already opening when the hold is taken, and stops it', async () => {
    const gate = deferred()
    let n = 0
    const { runtime, connections } = setup(() => ({
      newSession: async () => {
        await gate.promise
        return { sessionId: `s-${++n}` }
      },
      prompt: async () => ({ stopReason: 'end_turn' }),
    }))
    const opening = runtime.ensureSession({ ...A, threadId: 't1' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const release = runtime.holdProvider('cursor', 'held')
    const stopping = runtime.stopProviderRuntimes('cursor')
    gate.resolve()
    await expect(stopping).resolves.toBe(1)
    await opening.catch(() => undefined)
    expect(connections.connections.map((c) => c.terminated?.reason)).toEqual(['credential_changed'])
    await expect(runtime.prompt({ ...A, threadId: 't1', prompt: PROMPT })).rejects.toBeInstanceOf(
      ProviderHeldError,
    )
    expect(connections.connections).toHaveLength(1)
    release()
  })

  it('refuses to move a live thread to another folder while held: that is a spawn', async () => {
    let n = 0
    const { runtime, connections } = setup(() => ({
      newSession: async () => ({ sessionId: `s-${++n}` }),
    }))
    await runtime.ensureSession({ ...A, threadId: 't1' })
    const release = runtime.holdProvider('cursor', 'held')
    await expect(runtime.ensureSession({ ...B, threadId: 't1' })).rejects.toBeInstanceOf(
      ProviderHeldError,
    )
    expect(connections.connections).toHaveLength(1)
    // The same folder reuses the live process: no spawn, no refusal.
    await expect(runtime.ensureSession({ ...A, threadId: 't1' })).resolves.toBeDefined()
    expect(connections.connections).toHaveLength(1)
    release()
  })

  it('refuses a prompt queued behind a running turn once held and stopped', async () => {
    const turn = deferred<{ stopReason: string }>()
    let n = 0
    let prompts = 0
    const { runtime, connections } = setup(() => ({
      newSession: async () => ({ sessionId: `s-${++n}` }),
      loadSession: async () => ({}),
      prompt: async () => {
        prompts += 1
        if (prompts === 1) return turn.promise
        return { stopReason: 'end_turn' }
      },
      cancel: async () => undefined,
    }))
    const first = runtime.prompt({ ...A, threadId: 't1', prompt: PROMPT })
    await new Promise((resolve) => setTimeout(resolve, 10))
    const second = runtime.prompt({ ...A, threadId: 't1', prompt: PROMPT })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const release = runtime.holdProvider('cursor', 'held')
    await runtime.stopProviderRuntimes('cursor')
    turn.resolve({ stopReason: 'cancelled' })
    await first.catch(() => undefined)
    await expect(second).rejects.toBeInstanceOf(ProviderHeldError)
    expect(connections.connections).toHaveLength(1)
    expect(prompts).toBe(1)
    release()
  })

  it("refuses Antigravity's usage read while held, before any CLI is started", async () => {
    const { runtime, connections } = setup(() => ({}))
    const release = runtime.holdProvider('antigravity', 'Sign-in is changing.')
    await expect(
      runtime.readUsageLimits({
        providerId: 'antigravity',
        threadId: 'usage-limits:antigravity',
        cwd: 'C:/a',
      }),
    ).rejects.toMatchObject({ name: 'ProviderHeldError', message: 'Sign-in is changing.' })
    expect(connections.connections).toHaveLength(0)
    release()
  })

  it('ends a usage read already running, and waits until it has', async () => {
    const order: string[] = []
    const config = {
      ...cursor,
      usageLimits: {
        // A `/usage` print that runs until its signal ends it.
        read: (deps: { signal?: AbortSignal }) =>
          new Promise<never>((_, reject) => {
            deps.signal?.addEventListener('abort', () => {
              order.push('read ended')
              reject(new Error('aborted'))
            })
          }),
      },
    }
    const runtime = new AgentRuntime(
      { emitEvent: vi.fn(), log: vi.fn() },
      { ...configs, cursor: config },
      {
        connections: new FakeConnectionFactory(() => ({})),
        reaper: { idleMs: 60_000, schedule: () => ({ cancel: vi.fn() }) },
      },
    )
    const reading = runtime.readUsageLimits({ ...A, threadId: 'usage-limits:cursor' })
    reading.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const release = runtime.holdProvider('cursor', 'held')
    await runtime.stopProviderRuntimes('cursor')
    order.push('stopped')
    expect(order).toEqual(['read ended', 'stopped'])
    await expect(reading).rejects.toThrow()
    release()
  })

  it('a Stop on a prompt still opening ends it unsent, with no refusal, while held', async () => {
    // The base's cancel-while-opening (#364) composed with a sign-in: the
    // prompt is accepted, its session is still opening, the sign-in holds the
    // provider and stops it, and the user presses Stop. The prompt ends as
    // cancelled, is never sent, and does not try to respawn into the hold.
    const gate = deferred()
    let n = 0
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn' }))
    const { runtime, connections, events } = setup(() => ({
      newSession: async () => {
        await gate.promise
        return { sessionId: `s-${++n}` }
      },
      prompt,
      cancel: async () => undefined,
    }))
    const turn = runtime.prompt({ ...A, threadId: 't1', prompt: PROMPT })
    await vi.waitFor(() => expect(connections.connections).toHaveLength(1))
    const release = runtime.holdProvider('cursor', 'held')
    const stopping = runtime.stopProviderRuntimes('cursor')
    await runtime.cancel({ ...A, threadId: 't1', sessionId: 's-1' })
    gate.resolve()
    await expect(stopping).resolves.toBe(1)
    await expect(turn).resolves.toBeDefined()
    expect(prompt).not.toHaveBeenCalled()
    expect(connections.connections).toHaveLength(1)
    expect(connections.connections[0]?.terminated?.reason).toBe('credential_changed')
    expect(
      events.filter((e) => e.event === 'prompt_completed').map((e) => e.data),
    ).toEqual([{ stopReason: 'cancelled' }])
    // Once released, the thread runs its next prompt on a fresh process.
    release()
    await runtime.prompt({ ...A, threadId: 't1', prompt: PROMPT })
    expect(prompt).toHaveBeenCalledOnce()
    expect(connections.connections).toHaveLength(2)
  })

  it('does not hold other providers', async () => {
    let n = 0
    const { runtime } = setup(() => ({ newSession: async () => ({ sessionId: `s-${++n}` }) }))
    const release = runtime.holdProvider('cursor', 'held')
    await expect(
      runtime.ensureSession({ ...A, providerId: 'opencode', threadId: 'o1' }),
    ).resolves.toBeDefined()
    release()
  })

  it("does not wait on another provider's start", async () => {
    const gate = deferred()
    let n = 0
    const { runtime } = setup((spec) => ({
      newSession: async () => {
        if (spec.providerId === 'opencode') await gate.promise
        return { sessionId: `s-${++n}` }
      },
    }))
    await runtime.ensureSession({ ...A, threadId: 't1' })
    void runtime
      .ensureSession({ ...A, providerId: 'opencode', threadId: 'o1' })
      .catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const winner = await Promise.race([
      runtime.stopProviderRuntimes('cursor').then(() => 'stopped'),
      new Promise((resolve) => setTimeout(() => resolve('still waiting on opencode'), 200)),
    ])
    expect(winner).toBe('stopped')
    gate.resolve()
  })

  it('releases idempotently, never a newer hold', () => {
    const { runtime } = setup(() => ({}))
    const a = runtime.holdProvider('cursor', 'a')
    a()
    const b = runtime.holdProvider('cursor', 'b')
    a()
    expect(runtime.isProviderHeld('cursor')).toBe(true)
    b()
    expect(runtime.isProviderHeld('cursor')).toBe(false)
  })
})
