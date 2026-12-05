import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  COMPOSER_CONFIG_OPTION_SET_CAPABILITY,
  COMPOSER_MODEL_SET_CAPABILITY,
  COMPOSER_MODE_SET_CAPABILITY,
  COMPOSER_PREFERENCES_SET_CAPABILITY,
  PROVIDER_CATALOG_CAPABILITY,
  type ProviderBootstrap,
} from '@openmanager/protocol/node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createComposerService, desiredSessionConfig } from '../src/composer-service.js'
import type { ComposerStore } from '../src/composer-store.js'
import { openTestComposerStore } from './helpers/composer-store.js'

const directories: string[] = []
const stores: ComposerStore[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) store.close()
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })))
})

const provider: ProviderBootstrap = {
  id: 'cursor',
  displayName: 'Cursor',
  capabilities: {
    canSetModel: true,
    canSetMode: true,
    canSetConfigOption: true,
    canDeleteSession: true,
    canLoadSession: true,
    canListSessions: true,
    canCancelPrompt: true,
    canSteer: false,
    supportsPlans: true,
    supportsAvailableCommands: true,
    supportsUsage: true,
    supportsPermissionRequests: true,
    supportsAuthentication: true,
    supportsThoughtStreaming: true,
    supportsSubtasks: true,
    supportsExtensions: true,
    supportsQuestions: true,
  },
  health: {
    summary: 'ready',
    available: true,
    refreshing: false,
    install: 'installed',
    auth: 'authenticated',
    runtime: { state: 'running', liveProcesses: 1, activeTurns: 0 },
    lastProbe: null,
    update: 'current',
  },
  limits: { supported: false, reading: null, refreshing: false, lastRefresh: null },
}

async function harness() {
  const directory = await mkdtemp(join(tmpdir(), 'openmanager-composer-service-test-'))
  directories.push(directory)
  // Profile and preference events, as the store commits them.
  const committed: Array<{ name: string; payload: unknown }> = []
  const store = openTestComposerStore(directory, (event) =>
    committed.push({ name: event.name, payload: event.payload }),
  )
  stores.push(store)
  const runtime = {
    setModel: vi.fn().mockResolvedValue(undefined),
    setMode: vi.fn().mockResolvedValue(undefined),
    setConfigOption: vi.fn().mockResolvedValue(undefined),
    applyDesiredConfig: vi.fn().mockResolvedValue(undefined),
    providerModels: vi.fn(() => ({})),
    providerModes: vi.fn(() => ({})),
    modelImageInputSupport: vi.fn(async () => new Map<string, boolean | null>()),
  } as unknown as Parameters<typeof createComposerService>[0] & {
    modelImageInputSupport: ReturnType<typeof vi.fn>
  }
  const providers = {
    snapshot: () => [provider],
    rejection: () => undefined,
  }
  const target = {
    providerId: 'cursor' as const,
    threadId: 'thread-1',
    workspaceId: 'workspace-1',
    cwd: '/workspace/one',
    sessionId: 'provider-session-1',
  }
  const service = createComposerService(runtime, providers, store, (sessionId) =>
    sessionId === 'session-1' ? Promise.resolve(target) : undefined,
  )
  return { runtime, service, store, target, committed }
}

describe('composer service commands', () => {
  it('patches preferences scoped by workspace and provider', async () => {
    const { service, store } = await harness()
    expect(store.getPreference('workspace-1', 'cursor')).toEqual({})

    expect(
      service.dispatch({
        type: 'command',
        requestId: 'set-1',
        name: COMPOSER_PREFERENCES_SET_CAPABILITY,
        payload: {
          workspaceId: 'workspace-1',
          providerId: 'cursor',
          preference: { modelId: 'opus', configValues: { effort: 'high' } },
        },
      }),
    ).toMatchObject({
      payload: { preference: { modelId: 'opus', configValues: { effort: 'high' } } },
    })
  })

  it('applies model, mode and config changes to the live runtime and persists them', async () => {
    const { runtime, service, store, target } = await harness()
    store.setPreference('workspace-1', 'cursor', { configValues: { effort: 'high' } })

    await service.dispatch({
      type: 'command',
      requestId: 'model-1',
      name: COMPOSER_MODEL_SET_CAPABILITY,
      payload: { sessionId: 'session-1', modelId: 'opus' },
    })
    await service.dispatch({
      type: 'command',
      requestId: 'mode-1',
      name: COMPOSER_MODE_SET_CAPABILITY,
      payload: { sessionId: 'session-1', modeId: 'plan' },
    })
    await service.dispatch({
      type: 'command',
      requestId: 'config-1',
      name: COMPOSER_CONFIG_OPTION_SET_CAPABILITY,
      payload: { sessionId: 'session-1', configId: 'fast', value: true },
    })

    expect(runtime.setModel).toHaveBeenCalledWith({ ...target, modelId: 'opus' })
    expect(runtime.applyDesiredConfig).toHaveBeenCalledWith(target, {
      values: { effort: 'high' },
    })
    expect(runtime.setMode).toHaveBeenCalledWith({ ...target, modeId: 'plan' })
    expect(runtime.setConfigOption).toHaveBeenCalledWith({
      ...target,
      configId: 'fast',
      value: true,
    })
    expect(store.getPreference('workspace-1', 'cursor')).toEqual({
      modelId: 'opus',
      modeId: 'plan',
      configValues: { effort: 'high', fast: true },
    })
  })

  it('does not persist a live control that the provider rejects', async () => {
    const { runtime, service, store } = await harness()
    vi.mocked(runtime.setModel).mockRejectedValueOnce(new Error('provider rejected model'))

    await expect(
      service.dispatch({
        type: 'command',
        requestId: 'model-1',
        name: COMPOSER_MODEL_SET_CAPABILITY,
        payload: { sessionId: 'session-1', modelId: 'invalid' },
      }),
    ).rejects.toThrow('provider rejected model')
    expect(store.getPreference('workspace-1', 'cursor')).toEqual({})
  })

  it('persists provider catalogs learned from runtime events', async () => {
    const { service } = await harness()
    service.onRuntimeEvent({
      id: 'event-1',
      seq: 1,
      timestamp: '2026-09-09T00:00:00.000Z',
      providerId: 'cursor',
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      sessionId: 'provider-session-1',
      category: 'lifecycle',
      event: 'session_created',
      data: {
        models: {
          availableModels: [{ id: 'opus', displayName: 'Opus' }],
          currentModelId: 'opus',
        },
        modes: {
          availableModes: [{ id: 'supervised', displayName: 'Ask first' }],
          currentModeId: 'supervised',
        },
      },
    })
    // A probe that has nothing to say about models or modes changes neither.
    service.observeProbe('cursor', {
      result: {
        authMethods: [],
        authenticated: true,
        sessionListAdvertised: false,
        loadSessionAdvertised: false,
      },
      sessions: undefined,
      commands: undefined,
      models: undefined,
      modes: { availableModes: [{ id: 'ask', displayName: 'Ask' }] },
    })

    expect(
      service.dispatch({
        type: 'command',
        requestId: 'catalog-1',
        name: PROVIDER_CATALOG_CAPABILITY,
        payload: null,
      }),
    ).toMatchObject({
      payload: {
        providers: [
          {
            id: 'cursor',
            profile: {
              providerId: 'cursor',
              availableModels: [{ modelId: 'opus', name: 'Opus' }],
              availableModes: [{ id: 'supervised', name: 'Ask first' }],
              defaultModelId: 'opus',
              defaultModeId: 'supervised',
            },
          },
        ],
      },
    })
  })

  describe('a catalog learned by a probe', () => {
    const sessionListed = (
      service: Awaited<ReturnType<typeof harness>>['service'],
      availableModels: Array<{ id: string; displayName: string; description?: string }>,
    ) =>
      service.onRuntimeEvent({
        id: 'event-1',
        seq: 1,
        timestamp: '2026-09-09T00:00:00.000Z',
        providerId: 'cursor',
        threadId: 'thread-1',
        workspaceId: 'workspace-1',
        sessionId: 'provider-session-1',
        category: 'lifecycle',
        event: 'session_created',
        data: { models: { availableModels, currentModelId: availableModels[0]!.id } },
      })

    it('is what lets a provider nobody has opened be offered at all', async () => {
      const { service, store } = await harness()
      expect(store.getProfile('cursor')).toBeUndefined()

      service.observeCatalog('cursor', {
        agentInfo: { name: 'cursor-agent', version: '2026.07.23' },
        promptCapabilities: { image: true },
      })
      service.observeCatalog('cursor', {
        models: {
          availableModels: [
            { id: 'composer-2.5', displayName: 'Composer 2.5' },
            { id: 'gpt-5.4', displayName: 'GPT-5.4', supportsImageInput: true },
          ],
        },
      })

      expect(store.getProfile('cursor')).toMatchObject({
        agentInfo: { name: 'cursor-agent', version: '2026.07.23' },
        promptCapabilities: { image: true, audio: false, embeddedContext: false },
        availableModels: [
          { modelId: 'composer-2.5', name: 'Composer 2.5' },
          { modelId: 'gpt-5.4', name: 'GPT-5.4', supportsImageInput: true },
        ],
      })
      // It names what is on offer, not what a new session starts on.
      expect(store.getProfile('cursor')?.defaultModelId).toBeUndefined()
    })

    it('takes the mode a new session starts in from a probe', async () => {
      const { service, store } = await harness()
      const availableModes = [
        { id: 'supervised', displayName: 'Supervised' },
        { id: 'auto-accept-edits', displayName: 'Auto-accept edits' },
      ]
      service.observeCatalog('cursor', { modes: { availableModes, currentModeId: 'auto-accept-edits' } })
      // A draft opens on it, not on the first mode listed.
      expect(store.getProfile('cursor')).toMatchObject({
        availableModes: [{ id: 'supervised' }, { id: 'auto-accept-edits' }],
        defaultModeId: 'auto-accept-edits',
      })
      service.observeCatalog('cursor', { modes: { availableModes, currentModeId: 'supervised' } })
      expect(store.getProfile('cursor')?.defaultModeId).toBe('supervised')
    })

    // Review: Claude's first session launched in Plan made Plan the default
    // for good, and later Plan drafts then launched without their mode.
    it('takes no default mode from a session that started in a mode of its own', async () => {
      const { runtime, store } = await harness()
      const service = createComposerService(
        runtime,
        { snapshot: () => [provider], rejection: () => undefined },
        store,
        () => undefined,
        { sessionForThread: (threadId) => threadId.replace('thread', 'session') },
      )
      const created = (threadId: string, currentModeId: string) =>
        service.onRuntimeEvent({
          id: `event-${threadId}`,
          seq: 1,
          timestamp: '2026-09-09T00:00:00.000Z',
          providerId: 'cursor',
          threadId,
          workspaceId: 'workspace-1',
          sessionId: `provider-${threadId}`,
          category: 'lifecycle',
          event: 'session_created',
          data: {
            modes: {
              availableModes: [
                { id: 'default', displayName: 'Default' },
                { id: 'plan', displayName: 'Plan' },
              ],
              currentModeId,
            },
          },
        })
      // A draft launched in Plan: its mode is seeded before the process reports.
      service.seedSession('session-1', { modeId: 'plan' })
      created('thread-1', 'plan')
      expect(store.getProfile('cursor')?.defaultModeId).toBeUndefined()
      expect(service.sessionComposer('session-1').modeId).toBe('plan')
      // One launched with no mode of its own says what a new session starts in.
      created('thread-2', 'default')
      expect(store.getProfile('cursor')?.defaultModeId).toBe('default')
      service.seedSession('session-3', { modeId: 'plan' })
      created('thread-3', 'plan')
      expect(store.getProfile('cursor')?.defaultModeId).toBe('default')
    })

    it("keeps a provider's policy and each model's upgrade, replacing both with a newer answer", async () => {
      const { service, store } = await harness()
      const policy = {
        blockedModes: [{ id: 'full-access', reason: 'Not allowed by a managed policy.' }],
        blockedConfigValues: [{ configId: 'web_search', id: 'live', reason: 'Not allowed.' }],
      }
      const upgrade = {
        modelId: 'gpt-6.2-sol',
        message: 'Try the new one.',
        retiresAt: '2027-01-01T00:00:00.000Z',
      }
      service.observeCatalog('cursor', {
        models: { availableModels: [{ id: 'gpt-6-sol', displayName: 'GPT-6 Sol', upgrade }] },
        policy,
      })
      // Read back through the row, so the column round-trips.
      expect(store.getProfile('cursor')).toMatchObject({
        policy,
        availableModels: [{ modelId: 'gpt-6-sol', name: 'GPT-6 Sol', upgrade }],
      })

      // A probe that could not read the policy keeps it; one that read none clears it.
      service.observeCatalog('cursor', {
        models: { availableModels: [{ id: 'gpt-6-sol', displayName: 'GPT-6 Sol' }] },
      })
      expect(store.getProfile('cursor')?.policy).toEqual(policy)
      // A newer catalog that names no upgrade has withdrawn it.
      expect(store.getProfile('cursor')?.availableModels?.[0]?.upgrade).toBeUndefined()
      service.observeCatalog('cursor', { policy: {} })
      expect(store.getProfile('cursor')?.policy).toEqual({})
    })

    // Review: Fast stayed offered after Codex stopped offering it, because the
    // held row won and the field was only ever sent as `true`.
    it('takes Fast from the newer catalog, including a "no"', async () => {
      const { service, store } = await harness()
      service.observeCatalog('cursor', {
        models: { availableModels: [{ id: 'm', displayName: 'M', supportsFastMode: true }] },
      })
      expect(store.getProfile('cursor')?.availableModels?.[0]?.supportsFastMode).toBe(true)
      service.observeCatalog('cursor', {
        models: { availableModels: [{ id: 'm', displayName: 'M', supportsFastMode: false }] },
      })
      expect(store.getProfile('cursor')?.availableModels?.[0]?.supportsFastMode).toBe(false)
      // A catalog that says nothing about Fast leaves the answer it had.
      service.observeCatalog('cursor', {
        models: { availableModels: [{ id: 'm', displayName: 'M' }] },
      })
      expect(store.getProfile('cursor')?.availableModels?.[0]?.supportsFastMode).toBe(false)
    })

    it('drops a policy or an upgrade the wire cannot state rather than the catalog', async () => {
      const { service, store } = await harness()
      service.observeCatalog('cursor', {
        models: {
          availableModels: [
            { id: 'm', displayName: 'M', upgrade: { modelId: 'n', retiresAt: 'soon' } as never },
          ],
        },
        policy: { blockedModes: [{ id: 'x' }] } as never,
      })
      expect(store.getProfile('cursor')?.availableModels).toEqual([{ modelId: 'm', name: 'M' }])
      expect(store.getProfile('cursor')?.policy).toBeUndefined()
    })

    it('adds what is new and drops what is gone, without rewording or reordering the rest', async () => {
      const { service, store } = await harness()
      sessionListed(service, [
        { id: 'opus', displayName: 'Anthropic/Opus', description: 'Most capable' },
        { id: 'retired', displayName: 'Anthropic/Retired' },
        { id: 'sonnet', displayName: 'Anthropic/Sonnet' },
      ])

      service.observeCatalog('cursor', {
        models: {
          availableModels: [
            { id: 'haiku', displayName: 'anthropic/Haiku' },
            { id: 'sonnet', displayName: 'anthropic/Sonnet', contextWindowTokens: 200_000 },
            { id: 'opus', displayName: 'anthropic/Opus', supportsImageInput: true },
          ],
        },
      })

      expect(store.getProfile('cursor')?.availableModels).toEqual([
        // Held rows keep their wording and their place, and take only the
        // answers they did not have.
        {
          modelId: 'opus',
          name: 'Anthropic/Opus',
          description: 'Most capable',
          supportsImageInput: true,
        },
        { modelId: 'sonnet', name: 'Anthropic/Sonnet', contextWindowTokens: 200_000 },
        { modelId: 'haiku', name: 'anthropic/Haiku' },
      ])
      expect(store.getProfile('cursor')?.defaultModelId).toBe('opus')
    })

    it("keeps a model's window and settings when a session relists it without them", async () => {
      const { service, store } = await harness()
      const effort = {
        type: 'select' as const,
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        currentValue: 'none',
        options: [
          { value: 'none', name: 'None' },
          { value: 'default', name: 'Default' },
        ],
      }
      service.observeCatalog('cursor', {
        models: {
          availableModels: [
            {
              id: 'openai/gpt-5.4',
              displayName: 'openai/GPT-5.4',
              contextWindowTokens: 1_050_000,
              configOptions: [effort],
            },
          ],
        },
      })

      // An ACP session's model control lists ids and names, nothing else.
      sessionListed(service, [{ id: 'openai/gpt-5.4', displayName: 'OpenAI/GPT-5.4' }])

      expect(store.getProfile('cursor')?.availableModels).toEqual([
        {
          modelId: 'openai/gpt-5.4',
          name: 'OpenAI/GPT-5.4',
          contextWindowTokens: 1_050_000,
          configOptions: [effort],
        },
      ])
    })

    it("takes a newer catalog's settings over the ones a held row had", async () => {
      const { service, store } = await harness()
      const context = (values: string[]) => ({
        type: 'select' as const,
        id: 'context',
        name: 'Context',
        currentValue: values[0]!,
        options: values.map((value) => ({ value, name: value })),
      })
      service.observeCatalog('cursor', {
        models: {
          availableModels: [
            {
              id: 'claude-opus-5-5',
              displayName: 'Claude Opus 5.5',
              configOptions: [context(['300k'])],
            },
          ],
        },
      })
      service.observeCatalog('cursor', {
        models: {
          availableModels: [
            {
              id: 'claude-opus-5-5',
              displayName: 'Claude Opus 5.5 (renamed)',
              configOptions: [context(['300k', '1m'])],
            },
          ],
        },
      })

      expect(store.getProfile('cursor')?.availableModels).toEqual([
        // Wording stays as held; the settings are the catalog's newest answer.
        {
          modelId: 'claude-opus-5-5',
          name: 'Claude Opus 5.5',
          configOptions: [context(['300k', '1m'])],
        },
      ])
    })

    it('announces nothing when it says what is already known', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'openmanager-composer-service-test-'))
      directories.push(directory)
      const publish = vi.fn()
      // A catalog change is the store's own event.
      const store = openTestComposerStore(directory, (event) => publish(event.name, event.payload))
      stores.push(store)
      const service = createComposerService(
        { modelImageInputSupport: vi.fn(async () => new Map()) } as never,
        { snapshot: () => [provider], rejection: () => undefined },
        store,
        () => undefined,
      )
      const catalog = {
        models: {
          availableModels: [
            { id: 'sonnet', displayName: 'Sonnet' },
            { id: 'opus', displayName: 'Opus' },
          ],
        },
      }
      service.observeCatalog('cursor', catalog)
      expect(publish).toHaveBeenCalledTimes(1)

      // The same models in another order, as a second source might list them.
      service.observeCatalog('cursor', {
        models: { availableModels: [...catalog.models.availableModels].reverse() },
      })
      service.observeCatalog('cursor', catalog)
      expect(publish).toHaveBeenCalledTimes(1)
      expect(store.getProfile('cursor')?.availableModels?.map((model) => model.modelId)).toEqual([
        'sonnet',
        'opus',
      ])
    })

    it('reads an empty listing as "could not say" and keeps the catalog it has', async () => {
      const { service, store } = await harness()
      sessionListed(service, [{ id: 'opus', displayName: 'Opus' }])
      service.observeCatalog('cursor', { models: { availableModels: [] } })
      service.observeCatalog('cursor', { models: {} })
      service.observeCatalog('cursor', {})
      expect(store.getProfile('cursor')?.availableModels).toEqual([
        { modelId: 'opus', name: 'Opus' },
      ])
    })

    it('gives way to what the next session lists', async () => {
      const { service, store } = await harness()
      service.observeCatalog('cursor', {
        models: { availableModels: [{ id: 'opus', displayName: 'anthropic/Opus' }] },
      })
      sessionListed(service, [{ id: 'opus', displayName: 'Anthropic/Opus' }])
      expect(store.getProfile('cursor')?.availableModels).toEqual([
        { modelId: 'opus', name: 'Anthropic/Opus' },
      ])
    })

    it('is ignored once the service has stopped', async () => {
      const { service, store } = await harness()
      service.stop()
      service.observeCatalog('cursor', {
        models: { availableModels: [{ id: 'opus', displayName: 'Opus' }] },
      })
      expect(store.getProfile('cursor')).toBeUndefined()
    })
  })

  it('persists a provider-corrected mode when the selected mode becomes unavailable', async () => {
    const { service, store } = await harness()
    store.setPreference('workspace-1', 'cursor', { modelId: 'opus', modeId: 'auto' })

    service.onRuntimeEvent({
      id: 'event-1',
      seq: 1,
      timestamp: '2026-09-09T00:00:00.000Z',
      providerId: 'cursor',
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      sessionId: 'provider-session-1',
      category: 'session',
      event: 'current_mode_update',
      data: {
        currentModeId: 'default',
        availableModes: [{ id: 'default', displayName: 'Default' }],
      },
    })

    expect(store.getPreference('workspace-1', 'cursor')).toEqual({
      modelId: 'opus',
      modeId: 'default',
    })
  })

  it('stores an explicitly empty live catalog and ignores invalid oversized metadata', async () => {
    const { service, store } = await harness()
    store.upsertProfile('cursor', {
      availableModels: [{ modelId: 'old', name: 'Old' }],
    })
    const event = {
      id: 'event-1',
      seq: 1,
      timestamp: '2026-09-09T00:00:00.000Z',
      providerId: 'cursor' as const,
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      sessionId: 'provider-session-1',
      category: 'session' as const,
      event: 'current_model_update' as const,
    }

    service.onRuntimeEvent({ ...event, data: { availableModels: [] } })
    expect(store.getProfile('cursor')?.availableModels).toEqual([])

    expect(() =>
      service.onRuntimeEvent({
        ...event,
        data: {
          availableModels: Array.from({ length: 2_049 }, (_, index) => ({
            id: `model-${index}`,
            displayName: `Model ${index}`,
          })),
        },
      }),
    ).not.toThrow()
    expect(store.getProfile('cursor')?.availableModels).toEqual([])
  })
})

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('what a provider and its models accept in a prompt', () => {
  const initialized = (promptCapabilities?: Record<string, boolean>) => ({
    id: 'event-1',
    seq: 1,
    timestamp: '2026-09-23T00:00:00.000Z',
    providerId: 'cursor' as const,
    threadId: 'desktop-bootstrap:cursor',
    category: 'lifecycle' as const,
    event: 'initialized' as const,
    data: {
      agentInfo: { name: 'cursor-agent' },
      capabilities: provider.capabilities,
      authMethods: [],
      ...(promptCapabilities ? { promptCapabilities } : {}),
    },
  })

  it('announces no selection for a session whose row is gone (its projection asserts the row)', async () => {
    const { runtime, store } = await harness()
    const announced: string[] = []
    const service = createComposerService(
      runtime,
      { snapshot: () => [provider], rejection: () => undefined },
      store,
      () => undefined,
      {
        publish: (_name, payload) =>
          announced.push('sessionId' in payload ? payload.sessionId : ''),
        hasSession: (sessionId) => sessionId === 'kept',
      },
    )
    service.recordSessionMode('deleted', 'plan')
    service.recordSessionMode('kept', 'plan')
    expect(announced).toEqual(['kept'])
  })

  it('records the handshake answer on the profile and publishes it', async () => {
    const { service, store, committed: published } = await harness()
    const publishing = createComposerService(
      { modelImageInputSupport: async () => new Map() } as unknown as Parameters<
        typeof createComposerService
      >[0],
      { snapshot: () => [provider], rejection: () => undefined },
      store,
      () => undefined,
    )
    publishing.onRuntimeEvent(initialized({ image: true }))
    expect(store.getProfile('cursor')).toMatchObject({
      agentInfo: { name: 'cursor-agent' },
      promptCapabilities: { image: true, audio: false, embeddedContext: false },
    })
    expect(published).toEqual([
      {
        name: 'provider.catalog.updated',
        payload: {
          profile: expect.objectContaining({
            promptCapabilities: { image: true, audio: false, embeddedContext: false },
          }),
        },
      },
    ])
    // The same answer from the next process is not a change worth an event.
    publishing.onRuntimeEvent(initialized({ image: true }))
    expect(published).toHaveLength(1)
    // A handshake that says nothing is "text only", recorded as such rather
    // than left blank for the composer to wait on. Legacy runtimes may still
    // omit the field entirely; that is the one case nothing is recorded.
    publishing.onRuntimeEvent(initialized({}))
    expect(store.getProfile('cursor')?.promptCapabilities).toEqual({
      image: false,
      audio: false,
      embeddedContext: false,
    })
    service.onRuntimeEvent(initialized())
    expect(store.getProfile('cursor')?.promptCapabilities).toEqual({
      image: false,
      audio: false,
      embeddedContext: false,
    })
  })

  it('takes the probe answer too, without a live session', async () => {
    const { service, store } = await harness()
    service.observeProbe('cursor', {
      result: {
        authMethods: [],
        authenticated: true,
        sessionListAdvertised: false,
        loadSessionAdvertised: false,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
      },
      sessions: undefined,
      commands: undefined,
      models: undefined,
      modes: undefined,
    })
    expect(store.getProfile('cursor')?.promptCapabilities).toEqual({
      image: true,
      audio: false,
      embeddedContext: true,
    })
  })

  it('asks the runtime which listed models read images and lands the answers on the rows', async () => {
    const { runtime, service, store } = await harness()
    runtime.modelImageInputSupport.mockImplementation(
      async (_provider: string, ids: string[]) =>
        new Map(
          ids.map((id) => [
            id,
            id === 'anthropic/sonnet' ? true : id === 'openai/o1' ? false : null,
          ]),
        ),
    )
    service.onRuntimeEvent({
      id: 'event-1',
      seq: 1,
      timestamp: '2026-09-23T00:00:00.000Z',
      providerId: 'cursor',
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      sessionId: 'provider-session-1',
      category: 'lifecycle',
      event: 'session_created',
      data: {
        models: {
          availableModels: [
            { id: 'anthropic/sonnet', displayName: 'Sonnet' },
            { id: 'openai/o1', displayName: 'o1' },
            { id: 'local/llama', displayName: 'Llama' },
          ],
          currentModelId: 'anthropic/sonnet',
        },
      },
    })
    await settle()
    expect(runtime.modelImageInputSupport).toHaveBeenCalledWith('cursor', [
      'anthropic/sonnet',
      'openai/o1',
      'local/llama',
    ])
    expect(store.getProfile('cursor')?.availableModels).toEqual([
      { modelId: 'anthropic/sonnet', name: 'Sonnet', supportsImageInput: true },
      { modelId: 'openai/o1', name: 'o1', supportsImageInput: false },
      // Unanswered stays absent: unknown, not refused.
      { modelId: 'local/llama', name: 'Llama' },
    ])

    // A relisting from the next session carries no flags, and must not lose
    // them; only the genuinely new row is asked about.
    runtime.modelImageInputSupport.mockClear()
    service.onRuntimeEvent({
      id: 'event-2',
      seq: 2,
      timestamp: '2026-09-23T00:00:01.000Z',
      providerId: 'cursor',
      threadId: 'thread-2',
      workspaceId: 'workspace-1',
      sessionId: 'provider-session-2',
      category: 'session',
      event: 'current_model_update',
      data: {
        availableModels: [
          { id: 'openai/o1', displayName: 'o1' },
          { id: 'anthropic/sonnet', displayName: 'Sonnet' },
          { id: 'anthropic/opus', displayName: 'Opus' },
        ],
        currentModelId: 'openai/o1',
      },
    })
    expect(store.getProfile('cursor')?.availableModels).toEqual([
      { modelId: 'openai/o1', name: 'o1', supportsImageInput: false },
      { modelId: 'anthropic/sonnet', name: 'Sonnet', supportsImageInput: true },
      { modelId: 'anthropic/opus', name: 'Opus' },
    ])
    await settle()
    expect(runtime.modelImageInputSupport).toHaveBeenCalledTimes(1)
    expect(runtime.modelImageInputSupport).toHaveBeenCalledWith('cursor', ['anthropic/opus'])
  })

  it('asks again after the hold about rows the lookup could not answer, but not about answered ones', async () => {
    const { runtime, store } = await harness()
    const timers: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = []
    const service = createComposerService(
      runtime,
      { snapshot: () => [provider], rejection: () => undefined },
      store,
      () => undefined,
      {
        modelImageInputRetryMs: 1_000,
        scheduleModelImageInputRetry: (run, delayMs) => {
          const timer = { run, delayMs, cancelled: false }
          timers.push(timer)
          return () => {
            timer.cancelled = true
          }
        },
      },
    )
    // First ask: the CLI is down for `a/*`, so those ids come back unmentioned;
    // `b/known` is answered "nobody can say", which is final.
    runtime.modelImageInputSupport.mockImplementationOnce(
      async () => new Map<string, boolean | null>([['b/known', null]]),
    )
    service.onRuntimeEvent({
      id: 'event-1',
      seq: 1,
      timestamp: '2026-09-23T00:00:00.000Z',
      providerId: 'cursor',
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      sessionId: 'provider-session-1',
      category: 'session',
      event: 'current_model_update',
      data: {
        availableModels: [
          { id: 'a/one', displayName: 'One' },
          { id: 'b/known', displayName: 'Known' },
        ],
      },
    })
    await settle()
    expect(timers).toHaveLength(1)
    expect(timers[0]).toMatchObject({ delayMs: 1_000, cancelled: false })

    // The hold lifts and the CLI is back.
    runtime.modelImageInputSupport.mockImplementationOnce(
      async (_provider: string, ids: string[]) =>
        new Map<string, boolean | null>(ids.map((id) => [id, id === 'a/one' ? true : null])),
    )
    timers[0]!.run()
    await settle()
    expect(runtime.modelImageInputSupport).toHaveBeenLastCalledWith('cursor', ['a/one', 'b/known'])
    expect(store.getProfile('cursor')?.availableModels).toEqual([
      { modelId: 'a/one', name: 'One', supportsImageInput: true },
      { modelId: 'b/known', name: 'Known' },
    ])
    // `b/known` was answered `null` both times: final, nothing left to retry.
    expect(timers).toHaveLength(1)

    // Another unanswered listing leaves a retry pending; stopping cancels it
    // and a timer that fires anyway asks nothing of a closed store.
    runtime.modelImageInputSupport.mockImplementationOnce(async () => new Map())
    service.onRuntimeEvent({
      id: 'event-2',
      seq: 2,
      timestamp: '2026-09-23T00:00:01.000Z',
      providerId: 'cursor',
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      sessionId: 'provider-session-1',
      category: 'session',
      event: 'current_model_update',
      data: { availableModels: [{ id: 'c/late', displayName: 'Late' }] },
    })
    await settle()
    expect(timers).toHaveLength(2)
    expect(timers[1]!.cancelled).toBe(false)
    const calls = runtime.modelImageInputSupport.mock.calls.length
    service.stop()
    expect(timers[1]!.cancelled).toBe(true)
    timers[1]!.run()
    await settle()
    expect(runtime.modelImageInputSupport).toHaveBeenCalledTimes(calls)
    expect(timers).toHaveLength(2)
  })

  it('merges a slow answer into the catalog as it is by then, and re-asks for rows that arrived meanwhile', async () => {
    const { runtime, service, store } = await harness()
    let release!: (answers: Map<string, boolean | null>) => void
    runtime.modelImageInputSupport
      .mockImplementationOnce(
        () => new Promise<Map<string, boolean | null>>((resolve) => (release = resolve)),
      )
      .mockImplementation(
        async (_provider: string, ids: string[]) => new Map(ids.map((id) => [id, true])),
      )
    const listing = (seq: number, ids: string[]) => ({
      id: `event-${seq}`,
      seq,
      timestamp: '2026-09-23T00:00:00.000Z',
      providerId: 'cursor' as const,
      threadId: 'thread-1',
      workspaceId: 'workspace-1',
      sessionId: 'provider-session-1',
      category: 'session' as const,
      event: 'current_model_update' as const,
      data: { availableModels: ids.map((id) => ({ id, displayName: id })) },
    })
    service.onRuntimeEvent(listing(1, ['a/one', 'a/two']))
    await settle()
    // While the CLI runs, the catalog changes under it.
    service.onRuntimeEvent(listing(2, ['a/two', 'a/three']))
    release(
      new Map([
        ['a/one', false],
        ['a/two', true],
      ]),
    )
    await settle()
    await settle()
    // `a/one` is gone and stays gone; `a/two` got its answer; `a/three` was
    // asked about in a second pass rather than left unknown.
    expect(store.getProfile('cursor')?.availableModels).toEqual([
      { modelId: 'a/two', name: 'a/two', supportsImageInput: true },
      { modelId: 'a/three', name: 'a/three', supportsImageInput: true },
    ])
    expect(runtime.modelImageInputSupport).toHaveBeenCalledTimes(2)
    expect(runtime.modelImageInputSupport).toHaveBeenLastCalledWith('cursor', ['a/three'])
  })
})

describe('durable runtime config mapping', () => {
  it('maps configValues to runtime values without enforcing the workspace mode', () => {
    // The workspace's "last used" mode seeds drafts; forcing it on every
    // session fought the provider's plan/build transitions.
    expect(
      desiredSessionConfig({
        modelId: 'opus',
        modeId: 'plan',
        configValues: { effort: 'high', fast: true },
      }),
    ).toEqual({
      modelId: 'opus',
      values: { effort: 'high', fast: true },
    })
    expect(desiredSessionConfig({})).toBeUndefined()
  })

  it("restores the session's own mode", () => {
    // A restarted process launches in the provider's default otherwise, and
    // a session left in bypassPermissions quietly starts asking again.
    expect(desiredSessionConfig({ modeId: 'plan' }, { modeId: 'bypassPermissions' })).toEqual({
      modeId: 'bypassPermissions',
    })
  })
})

// Claude Code lists Fable 5.2 as `fable` when its own account data is warm and
// only as `claude-fable-5-2`, last, when it starts cold (CLI 2.1.332). Both
// shapes, as the environment's event log recorded them on 2026-12-02.
const row = (id: string, displayName: string, resolvedModel: string) => ({
  id,
  displayName,
  resolvedModel,
})
const WARM = [
  row('default', 'Default (recommended)', 'claude-opus-5-5'),
  row('opus', 'Opus 5.5', 'claude-opus-5-5'),
  row('fable', 'Fable 5.2', 'claude-fable-5-2'),
  row('sonnet', 'Sonnet 5.5', 'claude-sonnet-5-5'),
  row('claude-fable-5-1', 'Fable 5.1', 'claude-fable-5-1'),
]
const COLD = [
  row('default', 'Default (recommended)', 'claude-opus-5-5'),
  row('opus', 'Opus 5.5', 'claude-opus-5-5'),
  row('sonnet', 'Sonnet 5.5', 'claude-sonnet-5-5'),
  row('claude-fable-5-1', 'Fable 5.1', 'claude-fable-5-1'),
  row('claude-fable-5-2', 'Fable 5.2', 'claude-fable-5-2'),
]
const ids = (store: ComposerStore) =>
  store.getProfile('cursor')?.availableModels?.map((model) => model.modelId)

describe('one model listed under another id', () => {
  const sessionHarness = async () => {
    const { runtime, store } = await harness()
    const service = createComposerService(
      runtime,
      { snapshot: () => [provider], rejection: () => undefined },
      store,
      (sessionId) =>
        Promise.resolve({
          providerId: 'cursor' as const,
          threadId: sessionId.replace('session', 'thread'),
          workspaceId: 'workspace-1',
          cwd: '/workspace/one',
          sessionId: `provider-${sessionId}`,
        }),
      { sessionForThread: (threadId) => threadId.replace('thread', 'session') },
    )
    const listed = (
      threadId: string,
      availableModels: ReturnType<typeof row>[],
      currentModelId: string,
      event: 'session_created' | 'session_loaded' = 'session_created',
    ) =>
      service.onRuntimeEvent({
        id: `event-${threadId}-${availableModels.length}`,
        seq: 1,
        timestamp: '2026-12-02T00:00:00.000Z',
        providerId: 'cursor',
        threadId,
        workspaceId: 'workspace-1',
        sessionId: `provider-${threadId}`,
        category: 'lifecycle',
        event,
        data: { models: { availableModels, currentModelId } },
      })
    return { service, store, listed }
  }

  it('keeps an alias row, in its place, through a probe that lists it only by its concrete id', async () => {
    const { service, store } = await harness()
    service.observeCatalog('cursor', { models: { availableModels: WARM } })
    service.observeCatalog('cursor', { models: { availableModels: COLD } })

    expect(ids(store)).toEqual(['default', 'opus', 'fable', 'sonnet', 'claude-fable-5-1'])
    expect(store.getProfile('cursor')?.availableModels?.[2]).toMatchObject({
      modelId: 'fable',
      name: 'Fable 5.2',
      resolvedModel: 'claude-fable-5-2',
    })
    // The next warm listing changes nothing.
    service.observeCatalog('cursor', { models: { availableModels: WARM } })
    expect(ids(store)).toEqual(['default', 'opus', 'fable', 'sonnet', 'claude-fable-5-1'])
  })

  it('does the same when a session started cold reports its catalog', async () => {
    const { store, listed } = await sessionHarness()
    listed('thread-1', WARM, 'fable')
    listed('thread-2', COLD, 'opus')

    expect(ids(store)).toEqual(['default', 'opus', 'fable', 'sonnet', 'claude-fable-5-1'])
  })

  it('puts an alias newly listed for a held concrete id in that row’s place', async () => {
    const { service, store } = await harness()
    service.observeCatalog('cursor', { models: { availableModels: COLD } })
    service.observeCatalog('cursor', { models: { availableModels: WARM } })

    expect(ids(store)).toEqual(['default', 'opus', 'sonnet', 'claude-fable-5-1', 'fable'])
    expect(store.getProfile('cursor')?.availableModels?.at(-1)?.resolvedModel).toBe(
      'claude-fable-5-2',
    )
  })

  it('follows an alias to the model it runs as after a release', async () => {
    const { service, store } = await harness()
    service.observeCatalog('cursor', { models: { availableModels: WARM } })
    service.observeCatalog('cursor', {
      models: {
        availableModels: WARM.map((model) =>
          model.id === 'fable' ? { ...model, resolvedModel: 'claude-fable-5-3' } : model,
        ),
      },
    })

    expect(store.getProfile('cursor')?.availableModels?.[2]).toMatchObject({
      modelId: 'fable',
      resolvedModel: 'claude-fable-5-3',
    })
  })

  it('leaves a listing alone when two missing rows run as the model it lists', async () => {
    const { service, store } = await harness()
    service.observeCatalog('cursor', { models: { availableModels: WARM } })
    service.observeCatalog('cursor', {
      models: {
        availableModels: [
          row('claude-opus-5-5', 'Opus 5.5', 'claude-opus-5-5'),
          ...WARM.slice(2),
        ],
      },
    })

    expect(ids(store)).toEqual(['fable', 'sonnet', 'claude-fable-5-1', 'claude-opus-5-5'])
  })

  it("records what a session's model runs as, and keeps it when a later catalog lacks the row", async () => {
    const { service, listed } = await sessionHarness()
    service.seedSession('session-1', { modelId: 'fable' })
    listed('thread-1', WARM, 'fable')
    expect(service.sessionComposer('session-1')).toMatchObject({
      modelId: 'fable',
      resolvedModel: 'claude-fable-5-2',
    })

    listed('thread-1', COLD, 'fable', 'session_loaded')
    expect(service.sessionComposer('session-1')).toMatchObject({
      modelId: 'fable',
      resolvedModel: 'claude-fable-5-2',
    })
  })

  it('takes what a newly picked model runs as from the catalog, and forgets the old one', async () => {
    const { service, listed } = await sessionHarness()
    service.seedSession('session-1', { modelId: 'fable' })
    listed('thread-1', WARM, 'fable')

    await service.dispatch({
      type: 'command',
      requestId: 'model-1',
      name: COMPOSER_MODEL_SET_CAPABILITY,
      payload: { sessionId: 'session-1', modelId: 'opus' },
    })
    expect(service.sessionComposer('session-1')).toMatchObject({
      modelId: 'opus',
      resolvedModel: 'claude-opus-5-5',
    })

    await service.dispatch({
      type: 'command',
      requestId: 'model-2',
      name: COMPOSER_MODEL_SET_CAPABILITY,
      payload: { sessionId: 'session-1', modelId: 'typed-by-hand' },
    })
    expect(service.sessionComposer('session-1').modelId).toBe('typed-by-hand')
    expect(service.sessionComposer('session-1').resolvedModel).toBeUndefined()
  })
})
