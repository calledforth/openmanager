import { describe, expect, it, vi } from 'vitest'
import type { BackendEvent } from '../backends/Backend.js'
import { InteractionBroker } from '../core/InteractionBroker.js'
import { PermissionBroker } from '../core/PermissionBroker.js'
import { cursor } from '../providers/cursor.js'
import { opencode } from '../providers/opencode.js'
import type { AcpProviderConfig } from '../providers/index.js'
import { AcpSessionRuntimeImpl } from './AcpSessionRuntimeImpl.js'
import type { SessionRuntimeSpec } from './SessionRuntime.js'
import { FakeConnectionFactory, type FakeWire } from './test-connection.js'

// Review of #364: the hooks added for Antigravity must leave every other
// provider's behaviour as it was.
function build(config: AcpProviderConfig, wire: FakeWire, spec: Partial<SessionRuntimeSpec> = {}) {
  const events: BackendEvent[] = []
  const connections = new FakeConnectionFactory(wire)
  const runtime = new AcpSessionRuntimeImpl(
    { threadId: 't', cwd: 'C:/w', providerId: config.id, ...spec },
    {
      config,
      host: { log: vi.fn(), onSessionTitle: vi.fn() },
      permissions: new PermissionBroker(() => undefined),
      interactions: new InteractionBroker(() => undefined),
      connections,
    },
  )
  runtime.events((event) => events.push(event))
  return { runtime, events, connections }
}

describe('ACP providers without the Antigravity hooks', () => {
  it('ignore a tool name the agent sends on its own', async () => {
    const { runtime, events, connections } = build(opencode, {
      newSession: async () => ({ sessionId: 's' }),
    })
    await runtime.start()
    await connections.last.sessionUpdate({
      sessionId: 's',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'c',
        title: 'bash',
        toolName: 'something_else',
        rawInput: { _toolName: 'bash' },
      },
    })
    const call = events.find((event) => event.event === 'tool_call')?.data as Record<
      string,
      unknown
    >
    expect(call).not.toHaveProperty('toolName')
  })

  it('report a restored mode once, as before, for an agent with no mode option', async () => {
    const setSessionMode = vi.fn(async () => ({}))
    const { runtime, events } = build(
      cursor,
      {
        newSession: async () => ({
          sessionId: 's',
          modes: {
            currentModeId: 'agent',
            availableModes: [
              { id: 'agent', name: 'Agent' },
              { id: 'plan', name: 'Plan' },
            ],
          },
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'a',
              options: [{ value: 'a', name: 'A' }],
            },
          ],
        }),
        setSessionMode,
      },
      { desiredConfig: { modeId: 'plan' } },
    )
    await runtime.start()
    expect(setSessionMode).toHaveBeenCalledWith({ sessionId: 's', modeId: 'plan' })
    expect(events.filter((event) => event.event === 'current_mode_update')).toHaveLength(1)
  })
})
