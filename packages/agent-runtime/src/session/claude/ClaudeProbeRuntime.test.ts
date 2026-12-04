import { describe, expect, it, vi } from 'vitest'
import type { SDKControlInitializeResponse } from '@anthropic-ai/claude-agent-sdk'
import { claude } from '../../providers/claude.js'
import { ClaudeProbeRuntime } from './ClaudeProbeRuntime.js'
import { FakeClaudeSdk } from './test-sdk.js'

const SPEC = { providerId: 'claude', cwd: 'C:/workspace' } as const

/** The probe never spawns anything real here: `version` is stubbed so the test
 * does not need Claude Code installed, and `env` points the executable
 * resolver at this process's own node binary so the real resolution path still
 * runs. */
function build(initialize?: Partial<SDKControlInitializeResponse>) {
  const sdk = new FakeClaudeSdk()
  if (initialize) sdk.initialize = { ...sdk.initialize, ...initialize }
  const log = vi.fn()
  const probe = new ClaudeProbeRuntime(
    { ...SPEC },
    {
      config: claude,
      host: { log },
      sdk,
      env: { CLAUDE_CODE_BIN: process.execPath },
      version: async () => '2.1.220',
    },
  )
  return { probe, sdk, log }
}

describe('ClaudeProbeRuntime models', () => {
  it('reports the catalog the handshake carried', async () => {
    const { probe, sdk } = build({
      models: [
        {
          value: 'sonnet',
          resolvedModel: 'claude-sonnet-5',
          displayName: 'Sonnet',
          description: 'Balanced capability and speed',
        },
        { value: 'opus', displayName: 'Opus', description: 'Most capable' },
      ],
    } as Partial<SDKControlInitializeResponse>)
    sdk.prepare = (query) => {
      query.contextUsage = { ...query.contextUsage, maxTokens: 1_000_000, rawMaxTokens: 1_000_000 }
    }

    const result = await probe.probe()

    // `value` is the id, because that is what the CLI accepts back. Nothing
    // hand-written survives: a model the installed CLI did not list must not
    // appear, and one it did list must appear even though this repo has never
    // heard of it.
    expect(result.models?.availableModels).toEqual([
      {
        id: 'sonnet',
        displayName: 'Sonnet',
        description: 'Balanced capability and speed',
        resolvedModel: 'claude-sonnet-5',
        // Sonnet 5 has both windows, which nothing on the wire says; the
        // hand-kept table does, so a draft can offer the choice.
        configOptions: [
          expect.objectContaining({
            id: 'context_window',
            currentValue: '1m',
            options: [
              expect.objectContaining({ value: '200k' }),
              expect.objectContaining({ value: '1m' }),
            ],
          }),
        ],
      },
      // A row the table cannot place gets no window choice rather than a guess.
      { id: 'opus', displayName: 'Opus', description: 'Most capable', configOptions: [] },
    ])
    await probe.dispose()
  })

  describe('the window a draft shows', () => {
    const SONNET = {
      models: [{ value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet' }],
    } as Partial<SDKControlInitializeResponse>
    const shown = async (prepare: (query: FakeClaudeSdk['last']) => void) => {
      const { probe, sdk } = build(SONNET)
      sdk.prepare = prepare
      const result = await probe.probe()
      await probe.dispose()
      const option = result.models?.availableModels?.[0]?.configOptions?.find(
        (candidate) => candidate.id === 'context_window',
      )
      return option?.type === 'select' ? option.currentValue : undefined
    }

    it("is the account's own default, measured without a prompt", async () => {
      // An account that starts Opus 5 on 200K must not see 1M selected: its
      // first prompt would run on 200K while the composer claimed 1M.
      expect(await shown((query) => void (query.contextUsage.model = 'claude-opus-5'))).toBe('200k')
      expect(
        await shown((query) => {
          query.contextUsage = { ...query.contextUsage, rawMaxTokens: 1_000_000 }
        }),
      ).toBe('1m')
    })

    it('says nothing from a model with a fixed window', async () => {
      // Haiku is 200K on every account, which says nothing about Sonnet's.
      expect(
        await shown((query) => void (query.contextUsage.model = 'claude-haiku-4-5')),
      ).toBe('1m')
    })

    it('falls back to the usual default when the CLI cannot say', async () => {
      expect(
        await shown((query) => void (query.contextUsageError = new Error('not supported'))),
      ).toBe('1m')
    })
  })

  it('answers listModels from the same handshake, without a second CLI', async () => {
    const { probe, sdk } = build({
      models: [{ value: 'haiku', displayName: 'Haiku', description: 'Fastest' }],
    } as Partial<SDKControlInitializeResponse>)

    await probe.probe()
    const listing = await probe.listModels(SPEC.cwd)

    expect(listing.availableModels).toEqual([
      { id: 'haiku', displayName: 'Haiku', description: 'Fastest', configOptions: [] },
    ])
    expect(sdk.queries).toHaveLength(1)
    await probe.dispose()
  })

  it('reports an empty catalog rather than a guessed one when the CLI sends none', async () => {
    // A CLI old enough to predate the field sends nothing at all, which the
    // SDK's own types say cannot happen. Offering a hand-written list here is
    // how you offer a model the installed CLI would reject.
    const { probe } = build({ models: undefined } as unknown as Partial<SDKControlInitializeResponse>)

    const result = await probe.probe()

    expect(result.models).toEqual({ availableModels: [] })
    await probe.dispose()
  })
})

describe('ClaudeProbeRuntime modes', () => {
  it('reports the permission-mode catalog without a session', async () => {
    // The CLI sends no modes at `initialize` — this catalog is static. It is
    // still reported from the probe, because the composer gates its mode
    // control on a non-empty list and every other source of one needs a live
    // session, so a never-used provider would render no mode control at all.
    const { probe } = build()

    const result = await probe.probe()

    // The four shared access levels, most access first, then plan.
    expect(result.modes?.availableModes?.map((mode) => mode.id)).toEqual([
      'full-access',
      'auto',
      'accept-edits',
      'supervised',
      'plan',
    ])
    // Full access leads: the composer falls back to the head of this list
    // whenever it has no better answer, and it is the mode a new session
    // starts in.
    expect(result.modes?.availableModes?.[0]).toMatchObject({
      id: 'full-access',
      displayName: 'Full access',
    })
    expect(result.modes?.currentModeId).toBe('full-access')
    await probe.dispose()
  })

  it('describes every mode, including the ones whose names mislead', async () => {
    const { probe } = build()

    const result = await probe.probe()
    const byId = new Map(result.modes?.availableModes?.map((mode) => [mode.id, mode]))

    // "dontAsk" reads as "allow everything" and means the opposite: not
    // offered at all.
    expect(byId.has('dontAsk')).toBe(false)
    expect(byId.get('full-access')?.description).toMatch(/without asking/i)
    expect(byId.get('supervised')?.displayName).toBe('Ask first')
    expect([...byId.values()].every((mode) => !!mode.description)).toBe(true)
    await probe.dispose()
  })
})

describe('ClaudeProbeRuntime account', () => {
  // Health names the account, so provider limits can tell a switch.
  it('names the account by the email the handshake carried', async () => {
    const { probe } = build({
      account: { email: 'someone@example.com', subscriptionType: 'Claude Max' },
    } as Partial<SDKControlInitializeResponse>)
    expect((await probe.probe()).accountLabel).toBe('someone@example.com')
  })

  // Bedrock, Vertex and API keys carry no account: still signed in, unnamed.
  it('names no account when the handshake carries none', async () => {
    const { probe } = build({ account: undefined } as unknown as Partial<SDKControlInitializeResponse>)
    const result = await probe.probe()
    expect(result.authenticated).toBe(true)
    expect(result.accountLabel).toBeUndefined()
  })
})
