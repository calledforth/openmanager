import { describe, expect, it, vi } from 'vitest'
import {
  draftConfigOptions,
  resolveDraftComposerRuntime,
  resolveSessionComposerRuntime,
} from '../src/providers/composer-provider'
import {
  coordinateProviderConnection,
  providerBlocksComposer,
} from '../src/providers/platform-provider'
import type { ProviderComposerProfile } from '@openmanager/shared/contracts/composer-profile'

const profile: ProviderComposerProfile = {
  availableModels: [
    { modelId: 'cursor/default', name: 'Default' },
    { modelId: 'cursor/fast', name: 'Fast' },
  ],
  availableModes: [
    { id: 'agent', name: 'Agent' },
    { id: 'plan', name: 'Plan' },
  ],
  defaultModelId: 'cursor/default',
  defaultModeId: 'agent',
  updatedAt: 1,
}

describe('draft composer settings', () => {
  const setting = (id: string, values: string[]) => ({
    type: 'select' as const,
    id,
    name: id,
    currentValue: values[0]!,
    options: values.map((value) => ({ value, name: value })),
  })
  const catalog: ProviderComposerProfile = {
    availableModels: [
      {
        modelId: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        configOptions: [setting('context', ['300k', '1m']), setting('thinking', ['true', 'false'])],
      },
      {
        modelId: 'gpt-5.4',
        name: 'GPT-5.4',
        configOptions: [setting('reasoning', ['medium', 'high'])],
      },
      { modelId: 'default', name: 'Auto', configOptions: [] },
    ],
    updatedAt: 1,
  }
  const draft = (modelId: string, borrowed?: ReturnType<typeof setting>[]) =>
    resolveDraftComposerRuntime({
      workspacePath: '/repos/alpha',
      providerId: 'cursor',
      preference: { modelId, configValues: { context: '1m' } },
      profile: catalog,
      ...(borrowed ? { runtime: { configOptions: borrowed } } : {}),
    })

  it("offers the selected model's own settings before any session exists", () => {
    const options = draft('claude-opus-5-5').configOptions
    expect(options?.map((option) => option.id)).toEqual(['context', 'thinking'])
    // The remembered value is what the draft will launch with.
    expect(options?.find((option) => option.id === 'context')?.currentValue).toBe('1m')
  })

  it("never borrows another model's per-model setting", () => {
    // The newest session is on Opus; the draft is on GPT, which has no
    // `thinking` and a different effort control.
    const borrowed = [setting('thinking', ['true', 'false']), setting('output_style', ['default'])]
    expect(draft('gpt-5.4', borrowed).configOptions?.map((option) => option.id)).toEqual([
      'reasoning',
      // No model lists it, so it is not per model and can be borrowed.
      'output_style',
    ])
    // A model the catalog could not describe gets none of them either: its
    // session may not have them.
    expect(
      draftConfigOptions(
        [
          ...catalog.availableModels!.map((model) => ({ ...model })),
          { modelId: 'new', name: 'New' },
        ],
        'new',
        borrowed,
      )?.map((option) => option.id),
    ).toEqual(['output_style'])
    // A model whose catalog says "no settings" gets none of the per-model ones.
    expect(draft('default', borrowed).configOptions?.map((option) => option.id)).toEqual([
      'output_style',
    ])
  })
})

describe('draft composer profiles', () => {
  it('combines the global provider catalog with a workspace-specific selection', () => {
    const alpha = resolveDraftComposerRuntime({
      workspacePath: '/repos/alpha',
      providerId: 'cursor',
      preference: { modelId: 'cursor/fast', modeId: 'plan' },
      profile,
    })
    const beta = resolveDraftComposerRuntime({
      workspacePath: '/repos/beta',
      providerId: 'cursor',
      preference: { modelId: 'cursor/default', modeId: 'agent' },
      profile,
    })

    expect(alpha.models?.availableModels).toEqual(profile.availableModels)
    expect(alpha.models?.currentModelId).toBe('cursor/fast')
    expect(alpha.modes?.currentModeId).toBe('plan')
    expect(beta.models?.currentModelId).toBe('cursor/default')
    expect(beta.modes?.currentModeId).toBe('agent')
  })

  it('falls back to provider defaults when a workspace preference is stale', () => {
    const draft = resolveDraftComposerRuntime({
      workspacePath: '/repos/alpha',
      providerId: 'cursor',
      preference: { modelId: 'cursor/removed', modeId: 'removed' },
      profile,
    })

    expect(draft.models?.currentModelId).toBe('cursor/default')
    expect(draft.modes?.currentModeId).toBe('agent')
  })

  it('uses refreshed workspace state instead of an older draft seed', () => {
    const draft = resolveDraftComposerRuntime({
      workspacePath: '/repos/alpha',
      providerId: 'cursor',
      selection: { modelId: 'cursor/default', modeId: 'agent' },
      preference: { modelId: 'cursor/fast', modeId: 'plan' },
      profile,
    })

    expect(draft.models?.currentModelId).toBe('cursor/fast')
    expect(draft.modes?.currentModeId).toBe('plan')
  })
})

describe('session composer resolution', () => {
  it('applies saved model configuration values to live option metadata', () => {
    const resolved = resolveSessionComposerRuntime(
      {
        sessionId: 'session-1',
        providerId: 'cursor',
        configOptions: [
          {
            type: 'select',
            id: 'thought_level',
            name: 'Reasoning effort',
            currentValue: 'medium',
            options: [
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
          {
            type: 'boolean',
            id: 'fast',
            name: 'Fast',
            currentValue: false,
          },
        ],
      },
      { configValues: { thought_level: 'high', fast: true } },
      profile,
    )

    expect(resolved.configOptions).toMatchObject([
      { id: 'thought_level', currentValue: 'high' },
      { id: 'fast', currentValue: true },
    ])
  })

  it('shows the workspace model preference over the agent-reported global model', () => {
    const resolved = resolveSessionComposerRuntime(
      {
        sessionId: 'session-1',
        providerId: 'cursor',
        models: {
          currentModelId: 'cursor/default',
          availableModels: profile.availableModels,
        },
      },
      { modelId: 'cursor/fast' },
      profile,
    )

    expect(resolved.models?.currentModelId).toBe('cursor/fast')
    expect(resolved.models?.availableModels).toEqual(profile.availableModels)
  })

  it('ranks the session model first where the selection belongs to the session', () => {
    const owned = { modelOwner: 'session' } as const
    const session = { sessionId: 'session-1', providerId: 'cursor' } as const
    const chosen = resolveSessionComposerRuntime(
      { ...session, models: { currentModelId: 'cursor/default' } },
      { modelId: 'cursor/fast' },
      profile,
      owned,
    )
    expect(chosen.models?.currentModelId).toBe('cursor/default')

    // Until the session has a model of its own, the last-used one stands in.
    const unset = resolveSessionComposerRuntime(session, { modelId: 'cursor/fast' }, profile, owned)
    expect(unset.models?.currentModelId).toBe('cursor/fast')
  })

  it('lets the live runtime win for modes', () => {
    const resolved = resolveSessionComposerRuntime(
      {
        sessionId: 'session-1',
        providerId: 'cursor',
        modes: { currentModeId: 'plan', availableModes: profile.availableModes },
      },
      { modeId: 'agent' },
      profile,
    )

    expect(resolved.modes?.currentModeId).toBe('plan')
  })

  it('fills catalogs and defaults from the profile before the live session responds', () => {
    const resolved = resolveSessionComposerRuntime(
      { sessionId: 'session-1', providerId: 'cursor' },
      undefined,
      profile,
    )

    expect(resolved.models?.availableModels).toEqual(profile.availableModels)
    expect(resolved.models?.currentModelId).toBe('cursor/default')
    expect(resolved.modes?.currentModeId).toBe('agent')
  })

  it('falls back to the runtime selection when the preference is stale', () => {
    const resolved = resolveSessionComposerRuntime(
      {
        sessionId: 'session-1',
        providerId: 'cursor',
        models: {
          currentModelId: 'cursor/default',
          availableModels: profile.availableModels,
        },
      },
      { modelId: 'cursor/removed' },
      profile,
    )

    expect(resolved.models?.currentModelId).toBe('cursor/default')
  })

  it('returns the runtime untouched when it already matches the resolution', () => {
    const runtime = {
      sessionId: 'session-1',
      providerId: 'cursor' as const,
      models: {
        currentModelId: 'cursor/fast',
        availableModels: profile.availableModels,
      },
      modes: {
        currentModeId: 'plan',
        availableModes: profile.availableModes,
      },
    }

    expect(resolveSessionComposerRuntime(runtime, { modelId: 'cursor/fast' }, profile)).toBe(
      runtime,
    )
    expect(resolveSessionComposerRuntime(runtime, undefined, undefined)).toBe(runtime)
  })
})

describe('provider connection coordination', () => {
  it('shares one in-flight provider startup and allows a later retry', async () => {
    const connections = new Map()
    let release: ((ready: boolean) => void) | undefined
    const start = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve
        }),
    )

    const first = coordinateProviderConnection(connections, 'cursor', start)
    const second = coordinateProviderConnection(connections, 'cursor', start)
    expect(second).toBe(first)
    expect(start).toHaveBeenCalledTimes(1)

    release?.(true)
    await expect(first).resolves.toBe(true)
    await Promise.resolve()

    const third = coordinateProviderConnection(connections, 'cursor', async () => true)
    expect(third).not.toBe(first)
    await expect(third).resolves.toBe(true)
  })

  it('keeps attempts under different keys apart', async () => {
    // A probe runs in one workspace, so the environment keys by both.
    const connections = new Map<string, Promise<boolean>>()
    const here = coordinateProviderConnection(connections, 'cursor:here', async () => true)
    const there = coordinateProviderConnection(connections, 'cursor:there', async () => false)
    expect(there).not.toBe(here)
    await expect(here).resolves.toBe(true)
    await expect(there).resolves.toBe(false)
  })
})

describe('composer gating on provider health', () => {
  it('does not treat a provider we have not checked yet as broken', () => {
    // At launch only the last-used provider is started, so `undefined` and
    // `'unknown'` are the normal reading for the other one. Blocking the
    // composer on them is the bug; `ensureProvider` still runs before a send.
    expect(providerBlocksComposer(undefined)).toBe(false)
    expect(providerBlocksComposer('unknown')).toBe(false)
    expect(providerBlocksComposer('ready')).toBe(false)
    expect(providerBlocksComposer('degraded')).toBe(false)
  })

  it('blocks on a probe in flight and on every known failure', () => {
    expect(providerBlocksComposer('probing')).toBe(true)
    expect(providerBlocksComposer('auth_required')).toBe(true)
    expect(providerBlocksComposer('binary_missing')).toBe(true)
    expect(providerBlocksComposer('failed')).toBe(true)
  })
})

describe('a model listed under another id', () => {
  // Claude Code's cold catalog (CLI 2.1.332) lists Fable 5.2 only by its
  // concrete id, and its warm one only as the alias `fable`.
  const cold: ProviderComposerProfile = {
    availableModels: [
      { modelId: 'default', name: 'Default (recommended)', resolvedModel: 'claude-opus-5-5' },
      { modelId: 'opus', name: 'Opus 5.5', resolvedModel: 'claude-opus-5-5' },
      { modelId: 'claude-fable-5-2', name: 'Fable 5.2', resolvedModel: 'claude-fable-5-2' },
    ],
    defaultModelId: 'opus',
    updatedAt: 1,
  }
  const warm: ProviderComposerProfile = {
    ...cold,
    availableModels: [
      cold.availableModels![0]!,
      cold.availableModels![1]!,
      { modelId: 'fable', name: 'Fable 5.2', resolvedModel: 'claude-fable-5-2' },
    ],
  }
  const session = (models: { currentModelId: string; currentResolvedModel?: string }) =>
    resolveSessionComposerRuntime(
      { sessionId: 'session-1', providerId: 'claude', models },
      { modelId: 'opus' },
      cold,
      { modelOwner: 'session' },
    )

  it("shows a session's alias as the row it ran as, not the provider default", () => {
    expect(
      session({ currentModelId: 'fable', currentResolvedModel: 'claude-fable-5-2' }).models
        ?.currentModelId,
    ).toBe('claude-fable-5-2')
  })

  it("shows a session's own model as itself when no row is it, never the default", () => {
    expect(session({ currentModelId: 'fable' }).models?.currentModelId).toBe('fable')
  })

  it('shows a stored concrete id as the alias row that runs as it', () => {
    const resolved = resolveSessionComposerRuntime(
      {
        sessionId: 'session-1',
        providerId: 'claude',
        models: { currentModelId: 'claude-fable-5-2' },
      },
      undefined,
      warm,
      { modelOwner: 'session' },
    )
    expect(resolved.models?.currentModelId).toBe('fable')
  })

  it('shows a draft preference as the row that runs as it', () => {
    const draft = resolveDraftComposerRuntime({
      workspacePath: '/repos/alpha',
      providerId: 'claude',
      preference: { modelId: 'claude-fable-5-2' },
      profile: warm,
    })
    expect(draft.models?.currentModelId).toBe('fable')
  })
})
