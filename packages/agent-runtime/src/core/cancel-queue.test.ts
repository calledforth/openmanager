import type { AgentEvent, PromptInput } from '@agentpack/contract'
import { describe, expect, it, vi } from 'vitest'
import { antigravity } from '../providers/antigravity/index.js'
import { claude } from '../providers/claude.js'
import { codex } from '../providers/codex.js'
import { cursor } from '../providers/cursor.js'
import { opencode } from '../providers/opencode.js'
import { FakeConnectionFactory } from '../session/test-connection.js'
import { AgentRuntime } from './AgentRuntime.js'

const PROMPT: PromptInput = { text: 'hi', blocks: [{ type: 'text', text: 'hi' }] }
const ROUTE = { providerId: 'cursor' as const, workspaceId: '/w', cwd: '/w', threadId: 't1' }

// Review of #364: a message queued behind a cancelled turn was lost once the
// cancel watchdog replaced the process ("No live cursor session").
describe('a message queued behind a cancelled turn', () => {
  it('runs on a new process after the watchdog replaces the old one', async () => {
    // Any provider with `cancel.awaitPromptMs` (Antigravity's is 10 s).
    const configs = {
      cursor: { ...cursor, cancel: { awaitPromptMs: 20 } },
      opencode,
      claude,
      codex,
      antigravity,
    }
    let calls = 0
    let sent!: () => void
    const first = new Promise<void>((resolve) => (sent = resolve))
    let rejectFirst!: (error: Error) => void
    const loadSession = vi.fn(async () => ({}))
    const connections = new FakeConnectionFactory({
      newSession: async () => ({ sessionId: 's1' }),
      loadSession,
      cancel: async () => undefined,
      prompt: () => {
        calls += 1
        if (calls === 1) {
          sent()
          return new Promise((_resolve, reject) => (rejectFirst = reject))
        }
        return Promise.resolve({ stopReason: 'end_turn' })
      },
    })
    const events: AgentEvent[] = []
    const runtime = new AgentRuntime(
      { emitEvent: (event) => events.push(event), log: vi.fn() },
      configs,
      { connections },
    )
    const turn = runtime.prompt({ ...ROUTE, prompt: PROMPT })
    await first
    // The user types a follow-up while the turn runs (it queues)...
    const followUp = runtime.prompt({ ...ROUTE, prompt: { ...PROMPT, text: 'follow-up' } })
    // ...then presses Stop, and the agent keeps the cancelled turn running.
    await runtime.cancel({ ...ROUTE, sessionId: 's1' })
    await vi.waitFor(() =>
      expect(connections.connections[0]!.terminated).toEqual({ reason: 'restart' }),
    )
    rejectFirst(new Error('ACP connection closed'))
    await expect(turn).resolves.toBeDefined()
    await expect(followUp).resolves.toBeDefined()
    expect(calls).toBe(2)
    // On a second process, reopening the same session.
    expect(connections.connections).toHaveLength(2)
    expect(loadSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1' }))
    const completed = events.filter((event) => event.event === 'prompt_completed')
    expect(completed.map((event) => event.data)).toEqual([
      { stopReason: 'cancelled' },
      { stopReason: 'end_turn' },
    ])
    await runtime.shutdown()
  })
})
