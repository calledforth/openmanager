import { afterEach, describe, expect, it } from 'vitest'
import { FakeClaudeSdk, FakeConnectionFactory } from '@agentpack/runtime/testing'
import {
  ComposerResponseSchemas,
  PROVIDER_CATALOG_CAPABILITY,
  type DurableEvent,
  type ReplayResponse,
  type SubscriptionScope,
} from '@openmanager/protocol/node'
import {
  cleanupProtocolHosts,
  collectThreadRecords,
  connectProtocol,
  handshake,
  nextResponse,
  replay,
  startProtocolHost,
} from './helpers/protocol-client.js'
import { expectCommand } from './helpers/proof-slice.js'

afterEach(cleanupProtocolHosts)

const MODES = {
  currentModeId: 'agent',
  availableModes: [
    { id: 'agent', name: 'Agent' },
    { id: 'plan', name: 'Plan' },
  ],
}

async function startHost() {
  const connections = new FakeConnectionFactory({
    initialize: async () => ({ protocolVersion: 1, authMethods: [] }),
    newSession: async () => ({ sessionId: 'stub-session', modes: MODES }),
    setSessionMode: async () => ({}),
  })
  let workspaceRoot = ''
  const host = await startProtocolHost({
    runtimeOptions: {
      connections,
      claudeSdk: new FakeClaudeSdk(),
      health: { schedule: () => ({ cancel() {} }) },
    },
    resolveWorkspace: () => ({ providerId: 'cursor', cwd: workspaceRoot }),
  })
  workspaceRoot = host.workspaceRoot
  const scope: SubscriptionScope = {
    type: 'environment',
    environmentId: host.server.identity.environmentId,
  }
  return { host, connections, scope }
}

/** Despite its name the helper collects any subscription's records, held ones included. */
const collect = collectThreadRecords

const composerOf = (records: DurableEvent[], sessionId: string) =>
  records.flatMap((record) =>
    record.event.name === 'session.composer.updated' && record.event.payload.sessionId === sessionId
      ? [record.event.payload.composer]
      : [],
  )

const live = (response: ReplayResponse) => response.payload.subscriptionId

describe('composer state across clients', () => {
  it('shows a second client the mode the first one set, and a mode the agent switched itself', async () => {
    const { host, connections, scope } = await startHost()
    const first = await connectProtocol(host)
    await handshake(first)
    const second = await connectProtocol(host)
    await handshake(second)
    const watching = live(await replay(second, scope, null))

    const created = await expectCommand(
      first,
      'session.create',
      {
        environmentId: host.server.identity.environmentId,
        providerId: 'cursor',
        workspaceId: host.workspaceId,
      },
      'create',
    )
    const sessionId = created.payload.session.sessionId
    // The provider's own report seeds the selection before anyone touches it:
    // Cursor's agent, as the default access level.
    const seeded = await collect(second, watching, (records) =>
      composerOf(records, sessionId).some((composer) => composer.modeId === 'full-access'),
    )
    expect(composerOf(seeded, sessionId).at(-1)).toMatchObject({ modeId: 'full-access' })

    const requestId = first.command('composer.mode.set', { sessionId, modeId: 'plan' })
    expect(await nextResponse(first, requestId)).toMatchObject({
      type: 'response',
      payload: { preference: { modeId: 'plan' } },
    })
    // The session's own change, and the "last used" preference it leaves for drafts.
    await collect(
      second,
      watching,
      (records) =>
        composerOf(records, sessionId).some((composer) => composer.modeId === 'plan') &&
        records.some(
          (record) =>
            record.event.name === 'composer.preferences.updated' &&
            record.event.payload.preference.modeId === 'plan',
        ),
    )

    // Nobody sent a command for this one: the agent left plan mode on its own,
    // back into the level it was on.
    await connections.last.sessionUpdate({
      sessionId: 'stub-session',
      update: { sessionUpdate: 'current_mode_update', currentModeId: 'agent' },
    })
    const switched = await collect(second, watching, (records) =>
      composerOf(records, sessionId).some((composer) => composer.modeId === 'full-access'),
    )
    expect(composerOf(switched, sessionId).at(-1)).toMatchObject({ modeId: 'full-access' })
  })

  it('tells clients what a provider accepts in a prompt, from the handshake alone', async () => {
    // Nothing below the socket is faked: the fake CLI answers `initialize`,
    // the runtime normalises it, the composer service records it, and the
    // catalog command reads it back the way the web composer will.
    const connections = new FakeConnectionFactory({
      initialize: async () => ({
        protocolVersion: 1,
        authMethods: [],
        agentCapabilities: { promptCapabilities: { image: true } },
      }),
      newSession: async () => ({ sessionId: 'stub-session', modes: MODES }),
    })
    let workspaceRoot = ''
    const host = await startProtocolHost({
      runtimeOptions: {
        connections,
        claudeSdk: new FakeClaudeSdk(),
        health: { schedule: () => ({ cancel() {} }) },
      },
      resolveWorkspace: () => ({ providerId: 'cursor', cwd: workspaceRoot }),
    })
    workspaceRoot = host.workspaceRoot
    const client = await connectProtocol(host)
    await handshake(client)
    await expectCommand(
      client,
      'session.create',
      {
        environmentId: host.server.identity.environmentId,
        providerId: 'cursor',
        workspaceId: host.workspaceId,
      },
      'create',
    )
    const promptCapabilitiesOf = async () => {
      const requestId = client.command(PROVIDER_CATALOG_CAPABILITY, null)
      const listed = ComposerResponseSchemas[PROVIDER_CATALOG_CAPABILITY].parse(
        await nextResponse(client, requestId),
      )
      return listed.payload.providers.find((provider) => provider.id === 'cursor')?.profile
        ?.promptCapabilities
    }
    const deadline = Date.now() + 15_000
    let capabilities = await promptCapabilitiesOf()
    while (!capabilities && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      capabilities = await promptCapabilitiesOf()
    }
    // The omitted fields are answered, not left for a client to wait on.
    expect(capabilities).toEqual({ image: true, audio: false, embeddedContext: false })
  })

  it('restores the current selection on reconnect, from replay and from a snapshot', async () => {
    const { host, scope } = await startHost()
    const first = await connectProtocol(host)
    await handshake(first)
    const joined = await replay(first, scope, null)
    if (joined.payload.mode !== 'snapshot') throw new Error('expected an initial snapshot')
    const cursor = joined.payload.snapshot.cursor
    const created = await expectCommand(
      first,
      'session.create',
      {
        environmentId: host.server.identity.environmentId,
        providerId: 'cursor',
        workspaceId: host.workspaceId,
      },
      'create',
    )
    const sessionId = created.payload.session.sessionId
    await collect(first, live(joined), (records) =>
      composerOf(records, sessionId).some((composer) => composer.modeId === 'full-access'),
    )
    const requestId = first.command('composer.mode.set', { sessionId, modeId: 'plan' })
    await nextResponse(first, requestId)
    await collect(first, live(joined), (records) =>
      composerOf(records, sessionId).some((composer) => composer.modeId === 'plan'),
    )

    // A client that was away catches up from its cursor: the events it missed,
    // or the snapshot when that is smaller (§6.1).
    const returning = await connectProtocol(host)
    await handshake(returning)
    const replayed = await replay(returning, scope, cursor)
    const caughtUp =
      replayed.payload.mode === 'replay'
        ? composerOf(replayed.payload.events, sessionId).at(-1)
        : 'sessions' in replayed.payload.snapshot.state
          ? replayed.payload.snapshot.state.sessions.find(
              (session) => session.sessionId === sessionId,
            )?.composer
          : undefined
    expect(caughtUp).toMatchObject({ modeId: 'plan' })

    // A client with no cursor gets it on the session summary instead.
    const fresh = await connectProtocol(host)
    await handshake(fresh)
    const snapshot = await replay(fresh, scope, null)
    if (snapshot.payload.mode !== 'snapshot') throw new Error('expected a snapshot')
    const state = snapshot.payload.snapshot.state
    if (!('sessions' in state)) throw new Error('expected an environment snapshot')
    expect(
      state.sessions.find((session) => session.sessionId === sessionId)?.composer,
    ).toMatchObject({ modeId: 'plan' })
  })
})
