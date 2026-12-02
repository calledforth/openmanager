// Final review of #364: Stop pressed while a session is still opening (a cold
// start or resume can take a minute) reached an idle agent, and the prompt
// then went out and ran to its end unseen. A cancel now stops the prompt that
// has not been handed to the process yet, for every provider.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent } from '@agentpack/contract'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { antigravity } from '../providers/antigravity/index.js'
import { claude, codex, cursor, opencode } from '../providers/index.js'
import { FakeClaudeSdk } from '../session/claude/test-sdk.js'
import { FakeConnectionFactory } from '../session/test-connection.js'
import { AgentRuntime } from './AgentRuntime.js'

const configs = { cursor, opencode, claude, codex, antigravity }
const PROMPT = { text: 'hi', blocks: [{ type: 'text' as const, text: 'hi' }] }
let stateDir: string
let cwd: string
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'om-frc-'))
  cwd = mkdtempSync(join(tmpdir(), 'om-frc-cwd-'))
  vi.stubEnv('ACP_ANTIGRAVITY_BIN', 'agy-under-test')
  vi.stubEnv('CLAUDE_CODE_BIN', process.execPath)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(stateDir, { recursive: true, force: true })
  rmSync(cwd, { recursive: true, force: true })
})

const completed = (events: AgentEvent[]) =>
  events.filter((e) => e.event === 'prompt_completed').map((e) => e.data)

describe('Stop while the session is still opening', () => {
  // Every ACP provider: the fix is in AgentRuntime, ahead of any provider's
  // own cancel handling (Antigravity's `config.cancel` included).
  for (const providerId of ['antigravity', 'cursor', 'opencode'] as const) {
    it(`${providerId}: the prompt is never sent and its turn ends as cancelled`, async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      const prompt = vi.fn(async () => ({ stopReason: 'end_turn' }))
      const cancel = vi.fn(async () => undefined)
      const connections = new FakeConnectionFactory({
        initialize: async () => {
          await held
          return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
        },
        newSession: async () => ({ sessionId: 's1' }),
        prompt,
        cancel,
      })
      const events: AgentEvent[] = []
      const runtime = new AgentRuntime(
        { emitEvent: (event) => events.push(event), log: vi.fn(), stateDir },
        configs,
        { connections },
      )
      const route = { providerId, workspaceId: cwd, cwd, threadId: 't1' }
      const turn = runtime.prompt({ ...route, prompt: PROMPT })
      await vi.waitFor(() => expect(connections.connections).toHaveLength(1))
      // The user presses Stop while the agent is still starting.
      const stopped = runtime.cancel({ ...route, sessionId: 's1' })
      release()
      await stopped
      await turn
      expect(prompt).not.toHaveBeenCalled()
      // Nothing was running on the agent: no cancel was sent to it.
      expect(cancel).not.toHaveBeenCalled()
      expect(completed(events)).toEqual([{ stopReason: 'cancelled' }])
      expect(events.filter((e) => e.event === 'prompt_started')).toHaveLength(1)

      // The thread is usable: the next prompt runs.
      await runtime.prompt({ ...route, prompt: PROMPT })
      expect(prompt).toHaveBeenCalledOnce()
      expect(completed(events)).toEqual([{ stopReason: 'cancelled' }, { stopReason: 'end_turn' }])
      await runtime.shutdown()
    })
  }

  it('claude: the prompt is never sent and its turn ends as cancelled', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const claudeSdk = new FakeClaudeSdk()
    claudeSdk.prepare = (query) => {
      const initialized = query.initializationResult.bind(query)
      query.initializationResult = async () => {
        await held
        return initialized()
      }
    }
    const events: AgentEvent[] = []
    const runtime = new AgentRuntime(
      { emitEvent: (event) => events.push(event), log: vi.fn(), stateDir },
      configs,
      { claudeSdk },
    )
    const route = { providerId: 'claude' as const, workspaceId: cwd, cwd, threadId: 't1' }
    const turn = runtime.prompt({ ...route, prompt: PROMPT })
    await vi.waitFor(() => expect(claudeSdk.queries).toHaveLength(1))
    const stopped = runtime.cancel({ ...route, sessionId: 's1' })
    release()
    await stopped
    await turn
    expect(claudeSdk.last.prompts).toEqual([])
    expect(completed(events)).toEqual([{ stopReason: 'cancelled' }])
    await runtime.shutdown()
  })

  it('a prompt queued behind the cancelled one still runs', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const prompt = vi.fn(async () => ({ stopReason: 'end_turn' }))
    const connections = new FakeConnectionFactory({
      initialize: async () => {
        await held
        return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
      },
      newSession: async () => ({ sessionId: 's1' }),
      prompt,
      cancel: async () => undefined,
    })
    const events: AgentEvent[] = []
    const runtime = new AgentRuntime(
      { emitEvent: (event) => events.push(event), log: vi.fn(), stateDir },
      configs,
      { connections },
    )
    const route = { providerId: 'antigravity' as const, workspaceId: cwd, cwd, threadId: 't1' }
    const first = runtime.prompt({ ...route, prompt: PROMPT })
    await vi.waitFor(() => expect(connections.connections).toHaveLength(1))
    const second = runtime.prompt({ ...route, prompt: { ...PROMPT, text: 'follow-up' } })
    const stopped = runtime.cancel({ ...route, sessionId: 's1' })
    release()
    await stopped
    await first
    await second
    expect(prompt).toHaveBeenCalledOnce()
    expect(completed(events)).toEqual([{ stopReason: 'cancelled' }, { stopReason: 'end_turn' }])
    await runtime.shutdown()
  })
})
