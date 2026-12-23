// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EnvironmentApplicationProviders,
  EnvironmentClientProvider,
  applySlashCommand,
} from '@openmanager/app-core/logic'
import {
  applyTurnSending,
  createMockEnvironmentClient,
  type MockEnvironmentClient,
  type MockSeed,
  type ProviderCatalogEntry,
} from '@openmanager/environment-client'

import type { PhoneConnectionState } from '../src/environment/controller'
import type { ComposerModel } from '../src/composer/model'

// The phone's connection, as the controller would report a paired, connected
// environment; the real one needs React Native's runtime.
const connection = { loaded: true, activity: 'active' } as unknown as PhoneConnectionState
vi.mock('../src/environment/PhoneEnvironmentProvider', () => ({
  usePhoneConnection: () => connection,
  // The page's environment is connected: its composer may send.
  usePageConnectionStatus: () => 'connected',
}))
// The photo library is the system's picker; the tests hand LibraryPick their own.
vi.mock('expo-image-picker', () => ({ launchImageLibraryAsync: vi.fn() }))
// Native; the tests hand usePastedImages their own.
vi.mock('../modules/paste-images', () => ({ PasteImages: null }))

const { useLiveComposerModel } = await import('../src/composer/useLiveComposerModel')
const { ThreadBridge } = await import('../src/composer/thread-port')
const {
  composerFold,
  modelSheetView,
  permissionChoices,
  pressPrimary,
  primaryAction,
  roomFor,
  slashPopupOf,
  METER_WIDTH,
  MODEL_MIN_WIDTH,
} = await import('../src/composer/model')
const { createComposerUi } = await import('../src/composer/ui-state')

const WORKSPACE = {
  workspaceId: 'C:/repo',
  name: 'repo',
  path: 'C:/repo',
  lastUsedAt: null,
  lastActivityAt: null,
  capabilities: { git: false },
  exists: true,
}
const SESSION = { sessionId: 'session-1', workspaceId: WORKSPACE.workspaceId, title: 'First' }
const THREAD = { threadId: 'thread-1', sessionId: SESSION.sessionId }

const READY = {
  summary: 'ready',
  available: true,
  refreshing: false,
  install: 'installed',
  auth: 'authenticated',
  runtime: { state: 'running', liveProcesses: 1, activeTurns: 0 },
  lastProbe: null,
  update: 'current',
} as const
const CLAUDE: ProviderCatalogEntry = {
  id: 'claude',
  displayName: 'Claude Code',
  limits: { supported: false, reading: null, refreshing: false, lastRefresh: null },
  capabilities: {
    canSetModel: true,
    canSetMode: true,
    canSetConfigOption: true,
    canDeleteSession: false,
    canLoadSession: true,
    canListSessions: true,
    canCancelPrompt: true,
    canSteer: false,
    supportsPlans: true,
    supportsAvailableCommands: true,
    supportsUsage: true,
    supportsPermissionRequests: true,
    supportsAuthentication: false,
    supportsThoughtStreaming: false,
    supportsSubtasks: false,
    supportsExtensions: false,
    supportsQuestions: true,
  },
  health: READY,
  profile: {
    providerId: 'claude',
    availableModels: [
      {
        modelId: 'opus',
        name: 'Opus',
        description: 'Opus 5.5 · Best for complex work',
        effortLevels: ['low', 'high'],
        supportsImageInput: true,
      },
      { modelId: 'sonnet', name: 'Sonnet', supportsImageInput: true },
    ],
    availableModes: [
      { id: 'default', name: 'Default' },
      { id: 'bypassPermissions', name: 'Bypass permissions' },
    ],
    defaultModelId: 'opus',
    defaultModeId: 'default',
    promptCapabilities: { image: true, audio: false, embeddedContext: false },
    updatedAt: 1_700_000_000_000,
  },
} as ProviderCatalogEntry

function seed(turnState: 'completed' | 'running'): MockSeed {
  return {
    workspaces: [WORKSPACE],
    providers: [CLAUDE],
    sessions: [
      {
        session: SESSION,
        providerId: 'claude',
        status: turnState === 'running' ? 'running' : 'idle',
        threads: [THREAD],
        turns: [{ turnId: 'turn-1', threadId: THREAD.threadId, state: turnState }],
        messages: [],
      },
    ],
  }
}

let model: ComposerModel | null = null
function Probe({ sessionId = SESSION.sessionId }: { sessionId?: string }) {
  const live = useLiveComposerModel(sessionId)
  model = live.model
  return <ThreadBridge port={live.port} />
}
const current = () => model!
/** The one button, pressed as it is drawn: send or stop, whichever it shows. */
const press = () =>
  act(async () =>
    pressPrimary(current().primary, { send: current().send, interrupt: current().interrupt }),
  )

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  model = null
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const flush = async (rounds = 8) => {
  for (let round = 0; round < rounds; round += 1) {
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
  }
}

async function open(options: Parameters<typeof createMockEnvironmentClient>[0]) {
  const client = createMockEnvironmentClient(options)
  await act(() =>
    root.render(
      <EnvironmentClientProvider client={client}>
        <EnvironmentApplicationProviders storage={null} navigateDraft={async () => undefined}>
          <Probe />
        </EnvironmentApplicationProviders>
      </EnvironmentClientProvider>,
    ),
  )
  await act(() => client.commands.openSession(SESSION.sessionId))
  await flush()
  return client
}

const environmentScope = (client: MockEnvironmentClient) => ({
  type: 'environment' as const,
  environmentId: client.getState().environment!.environmentId,
})
const threadScope = (client: MockEnvironmentClient) => ({
  type: 'thread' as const,
  environmentId: client.getState().environment!.environmentId,
  ...THREAD,
})
let eventCount = 0
const base = () => ({
  type: 'event' as const,
  eventId: `test-${++eventCount}`,
  timestamp: new Date().toISOString(),
})

/** The environment pushes the session's composer state, as it does after any pick. */
function pushComposer(client: MockEnvironmentClient, composer: Record<string, unknown>) {
  return act(() =>
    client.emit({
      ...base(),
      name: 'session.composer.updated',
      scope: environmentScope(client),
      payload: { sessionId: SESSION.sessionId, composer },
    } as never),
  )
}

/** The chat's listing, which reaches only a client that has the chat open. */
function pushListing(client: MockEnvironmentClient, listing: Record<string, unknown>) {
  return act(() =>
    client.emit({
      ...base(),
      name: 'thread.listing.updated',
      scope: threadScope(client),
      payload: listing,
    } as never),
  )
}

const EFFORT = {
  type: 'select',
  id: 'effort',
  name: 'Effort',
  category: 'effort',
  currentValue: 'high',
  options: [
    { value: 'low', name: 'Low' },
    { value: 'high', name: 'High' },
  ],
}
const FAST = { type: 'boolean', id: 'fast', name: 'Fast mode', currentValue: false }

const callsOf = (client: MockEnvironmentClient, command: string) =>
  client.calls.filter((call) => call.command === command).map((call) => call.input)

const TARGET = { ...THREAD, turnId: 'turn-1' }

describe('the composer picks', () => {
  it('shows the session the environment describes and sends every pick as a command', async () => {
    const client = await open({ seed: seed('completed'), respond: () => null })
    await pushComposer(client, {
      modelId: 'opus',
      modeId: 'default',
      usage: { used: 38, size: 100 },
    })
    await pushListing(client, {
      configOptions: [EFFORT, FAST],
      availableCommands: [{ name: 'review', description: 'Review the diff' }],
    })
    await flush()

    expect(current().picks).toMatchObject({
      providerId: 'claude',
      modelLabel: 'Opus 5.5',
      mode: { id: 'default', label: 'Default' },
      effort: { id: 'high', label: 'High' },
      usagePercent: 38,
      lockedReason: null,
    })
    // The pills' own settings stay off the Session settings sheet.
    expect(current().settings.map((option) => option.id)).toEqual(['fast'])
    expect(current().modeChoices.map((mode) => mode.id)).toEqual(['default', 'bypassPermissions'])

    await act(async () => current().pickModel('claude', 'sonnet'))
    await act(async () => current().pickMode('bypassPermissions'))
    await act(async () => current().pickEffort('low'))
    await act(async () => current().setSetting('fast', true))
    await flush()
    expect(callsOf(client, 'setSessionModel')).toEqual([
      { sessionId: SESSION.sessionId, modelId: 'sonnet' },
    ])
    expect(callsOf(client, 'setSessionMode')).toEqual([
      { sessionId: SESSION.sessionId, modeId: 'bypassPermissions' },
    ])
    expect(callsOf(client, 'setSessionConfigOption')).toEqual([
      { sessionId: SESSION.sessionId, configId: 'effort', value: 'low' },
      { sessionId: SESSION.sessionId, configId: 'fast', value: true },
    ])
    // What shows is what the environment answered with, pushed back to this client.
    expect(current().picks.modelLabel).toBe('Sonnet')
    expect(current().picks.mode).toMatchObject({ id: 'bypassPermissions' })
  })

  it('lists only the session provider in the model sheet, with no tabs', () => {
    const groups = [
      {
        providerId: 'claude' as const,
        providerName: 'Claude Code',
        models: [
          { id: 'opus', name: 'Opus', description: 'Opus 5.5 · Best', contextWindowTokens: 1e6 },
          { id: 'sonnet', name: 'Sonnet' },
        ],
      },
      { providerId: 'cursor' as const, providerName: 'Cursor', models: [{ id: 'c', name: 'C' }] },
    ]
    const session = modelSheetView({
      groups,
      currentProviderId: 'claude',
      canChangeProvider: false,
      favorites: ['claude:sonnet'],
      query: '',
      tab: null,
    })
    expect(session.tabs).toEqual([])
    expect(session.rows.map((row) => [row.label, row.hint, row.context])).toEqual([
      ['Opus 5.5', 'Best', '1M'],
      ['Sonnet', undefined, undefined],
    ])
    expect(session.rows.map((row) => row.favorite)).toEqual([false, true])
  })

  it('opens a draft on the current provider tab, and searches every provider at once', () => {
    const groups = [
      {
        providerId: 'codex' as const,
        providerName: 'Codex',
        models: [{ id: 'gpt-6.1-sol', name: 'gpt-6.1-sol', supportsFastMode: true }],
      },
      {
        providerId: 'claude' as const,
        providerName: 'Claude Code',
        models: [{ id: 'opus', name: 'Opus' }],
      },
      {
        providerId: 'opencode' as const,
        providerName: 'OpenCode',
        models: [{ id: 'big-pickle', name: 'Big Pickle' }],
        acceptsTypedIds: true,
      },
    ]
    const base = {
      groups,
      currentProviderId: 'codex' as const,
      canChangeProvider: true,
      favorites: ['claude:opus' as const],
      query: '',
      tab: null,
    }
    const draft = modelSheetView(base)
    // Web's order, Favourites first; the current provider's tab is on screen.
    expect(draft.tabs.map((tab) => tab.id)).toEqual(['favorites', 'claude', 'opencode', 'codex'])
    expect(draft.tab).toBe('codex')
    expect(draft.rows.map((row) => [row.modelId, row.fast])).toEqual([['gpt-6.1-sol', true]])
    expect(modelSheetView({ ...base, tab: 'favorites' }).rows.map((row) => row.key)).toEqual([
      'claude:opus',
    ])
    const search = modelSheetView({ ...base, query: 'o' })
    expect(search.searching).toBe(true)
    expect(search.rows.map((row) => row.key)).toEqual(['claude:opus', 'codex:gpt-6.1-sol'])
    // A provider that takes typed ids offers what is typed, on its own tab.
    const typed = modelSheetView({ ...base, tab: 'opencode', query: 'kimi-k3' })
    expect(typed.rows.map((row) => [row.modelId, row.typed])).toEqual([['kimi-k3', true]])
  })
})

describe('the dock folds with the turn', () => {
  it('is B at rest, C while a turn runs, and the prompt while a request waits', () => {
    expect(composerFold({ isStreaming: false, prompt: null })).toBe('rest')
    expect(composerFold({ isStreaming: true, prompt: null })).toBe('running')
    // The field in use brings back the picks a running turn folds away.
    expect(composerFold({ isStreaming: true, prompt: null }, true)).toBe('rest')
    // So does a draft put in without focusing it (dictation, a paste): the
    // chip never squeezes the text against the buttons.
    expect(composerFold({ isStreaming: true, prompt: null, text: 'and push it' })).toBe('rest')
    expect(composerFold({ isStreaming: true, prompt: null, images: [{}] })).toBe('rest')
    expect(
      composerFold({
        isStreaming: true,
        prompt: { kind: 'permission' } as unknown as Parameters<typeof composerFold>[0]['prompt'],
      }),
    ).toBe('prompt')
  })

  it('turns send into stop while a turn runs, queues what is typed then, and stops it through the thread', async () => {
    const client = await open({ seed: seed('completed'), respond: () => null })
    expect(current().isStreaming).toBe(false)
    expect(current().primary).toMatchObject({ kind: 'send', enabled: false })

    await act(async () => current().setText('Run the tests'))
    expect(current().primary).toMatchObject({ kind: 'send', enabled: true })
    await press()
    await flush()
    expect(callsOf(client, 'sendTurn')).toEqual([
      expect.objectContaining({ ...THREAD, text: 'Run the tests' }),
    ])
    // Emptied for the send; the turn now runs, and the one button stops it.
    expect(current().text).toBe('')
    expect(current().isStreaming).toBe(true)
    expect(current().primary).toMatchObject({ kind: 'stop', enabled: true })

    expect(current().stop).toBeNull()

    // Typed meanwhile, the button queues it (this phone's default), with
    // Stop beside it; the mock's provider cannot steer, so nothing else is offered.
    await act(async () => current().setText('and then the lint'))
    expect(current().primary).toMatchObject({ kind: 'queue', enabled: true, alternate: null })
    expect(current().stop).toMatchObject({ kind: 'stop', enabled: true })
    await press()
    await flush()
    expect(callsOf(client, 'queueMessage')).toEqual([
      expect.objectContaining({ ...THREAD, text: 'and then the lint' }),
    ])
    expect(current().text).toBe('')
    expect(current().primary.kind).toBe('stop')

    // Stop ends this turn, and the queued message runs as the next one.
    await act(async () => current().interrupt())
    await flush()
    expect(callsOf(client, 'interruptTurn')).toHaveLength(1)
    const thread = client.getState().threads[THREAD.threadId]!
    expect(thread.queue.items).toEqual([])
    expect(thread.turns.at(-2)?.state).toBe('interrupted')
    expect(current().isStreaming).toBe(true)
  })

  it('says why the button cannot be used rather than doing nothing', () => {
    const base = {
      isStreaming: false,
      canInterrupt: false,
      hasContent: true,
      sending: false,
      uploading: false,
      unavailable: null,
      sendBlockedReason: null,
      imageProblem: null,
      planReview: false,
      hasImages: false,
    }
    expect(primaryAction({ ...base, unavailable: 'Not connected' })).toMatchObject({
      enabled: false,
      reason: 'Not connected',
    })
    expect(primaryAction({ ...base, uploading: true }).reason).toMatch(/upload/)
    expect(primaryAction({ ...base, isStreaming: true })).toMatchObject({
      kind: 'stop',
      enabled: false,
    })
    expect(primaryAction({ ...base, planReview: true, hasImages: true }).enabled).toBe(false)
  })
})

describe('slash commands', () => {
  it('pops the session commands for a bare /name and fills the field with the pick', async () => {
    const client = await open({ seed: seed('completed'), respond: () => null })
    await pushListing(client, {
      availableCommands: [
        { name: 'review', description: 'Review the diff' },
        { name: 'compact', description: 'Summarise' },
      ],
    })
    await flush()
    const commands = current().slashCommands
    expect(slashPopupOf('/re', commands, false).matches.map((command) => command.name)).toEqual([
      'review',
    ])
    expect(slashPopupOf('/', commands, false).matches).toHaveLength(2)
    expect(slashPopupOf('/review now', commands, false).matches).toEqual([])
    expect(slashPopupOf('/re', commands, true).matches).toEqual([])
    await act(async () => current().setText(applySlashCommand(commands[0]!)))
    expect(current().text).toBe('/review ')
  })
})

describe('a send waiting for a catch-up when its transport goes', () => {
  it('leaves the composer empty, as the next client sends it', async () => {
    const client = await open({ seed: seed('completed'), respond: () => null })
    const held = applyTurnSending(client.getState(), THREAD, {
      commandId: 'held-1',
      text: 'Deploy it',
      held: true,
    })
    vi.spyOn(client.commands, 'sendTurn').mockImplementation(async () => {
      // As a disposed client leaves it: refused, and still held in the store.
      vi.spyOn(client, 'getState').mockReturnValue(held)
      throw new Error('Client is disposed.')
    })
    await act(async () => current().setText('Deploy it'))
    await press()
    await flush()
    expect(current().text).toBe('')
    expect(current().notice).toBeNull()
  })
})

describe('images', () => {
  it('uploads a photo when attached, shows it, removes it, and sends what is kept', async () => {
    const bytes = new Blob([new Uint8Array([1, 2, 3, 4])], { type: '' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ blob: async () => bytes }) as unknown as Response),
    )
    const client = await open({ seed: seed('completed'), respond: () => null })
    expect(current().attach).toEqual({ enabled: true, reason: null })

    const photo = { uri: 'file:///photo-1.jpg', name: 'Photo 1.jpg', mimeType: 'image/jpeg' }
    await act(async () => current().attachPhoto(photo))
    await flush()
    // Stored on the environment and named in the session's draft.
    const [kept] = current().images
    expect(kept).toMatchObject({ name: 'Photo 1.jpg', uri: photo.uri })
    expect(kept!.uploading).toBeUndefined()
    const draft = client.getState().drafts?.[SESSION.sessionId]
    expect(draft?.content.artifactIds).toEqual([kept!.id])

    await act(async () => current().removeImage(kept!.id))
    await flush()
    expect(current().images).toEqual([])

    await act(async () => current().attachPhoto({ ...photo, uri: 'file:///photo-2.jpg' }))
    await flush()
    const second = current().images[0]!
    await act(async () => current().setText('What is this?'))
    await press()
    await flush()
    expect(callsOf(client, 'sendTurn')).toEqual([
      expect.objectContaining({ text: 'What is this?', artifactIds: [second.id] }),
    ])
    expect(current().images).toEqual([])
  })

  it('holds Send while a pasted image is still being written, and says why one was not', async () => {
    await open({ seed: seed('completed'), respond: () => null })
    await act(async () => current().setText('What is this?'))
    let fail!: (error: Error) => void
    const ready = () => new Promise<void>((_, reject) => (fail = reject))
    await act(async () =>
      current().pastePhoto({ uri: 'file:///p.png', name: 'p.png', mimeType: 'image/png', ready }),
    )
    expect(current().uploading).toBe(true)
    expect(current().primary.enabled).toBe(false)
    await act(async () => fail(new Error('It is larger than 10 MB.')))
    expect(current().primary.enabled).toBe(true)
    expect(current().notice).toBe('p.png could not be read. It is larger than 10 MB.')
  })

  it('refuses what is not an image the providers take, and says so', async () => {
    await open({ seed: seed('completed'), respond: () => null })
    await act(async () =>
      current().attachPhoto({ uri: 'file:///a.gif', name: 'a.gif', mimeType: 'image/gif' }),
    )
    expect(current().notice).toMatch(/PNG, JPEG, or WebP/)
    expect(current().images).toEqual([])
  })
})

describe('the composer as the prompt', () => {
  it('offers the provider’s own choices, in order, and answers through interaction.respond', async () => {
    const client = await open({ seed: seed('running'), respond: () => null })
    await act(() =>
      client.requestInteraction(TARGET, {
        kind: 'permission',
        interactionId: 'perm-1',
        toolCall: { toolCallId: 'call-1', title: 'Run pnpm test', kind: 'execute' },
        options: [
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          { optionId: 'yes', name: 'Yes, run it', kind: 'allow_once' },
          { optionId: 'always', name: 'Always for pnpm', kind: 'allow_always' },
        ],
        // Past already: only the environment's event may take it away.
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    )
    await flush()
    const prompt = current().prompt
    expect(prompt).toMatchObject({ kind: 'permission', title: 'Run pnpm test', detail: 'execute' })
    if (prompt?.kind !== 'permission') throw new Error('no permission')
    expect(prompt.choices).toEqual([
      { optionId: 'no', label: 'Reject', tone: 'plain' },
      { optionId: 'yes', label: 'Yes, run it', tone: 'primary' },
      { optionId: 'always', label: 'Always for pnpm', tone: 'secondary' },
    ])
    expect(composerFold(current())).toBe('prompt')

    await act(async () => prompt.answer('always'))
    await flush()
    expect(callsOf(client, 'respondToInteraction')).toEqual([
      expect.objectContaining({
        response: {
          kind: 'permission',
          interactionId: 'perm-1',
          outcome: { outcome: 'selected', optionId: 'always' },
        },
      }),
    ])
    // The environment resolved it: gone.
    expect(current().prompt).toBeNull()
  })

  it('goes when another device answers or the request expires, and not before', async () => {
    const client = await open({ seed: seed('running'), respond: () => null })
    const permission = (interactionId: string) => ({
      kind: 'permission' as const,
      interactionId,
      toolCall: { toolCallId: `call-${interactionId}`, title: 'Edit a file' },
      options: [{ optionId: 'ok', name: 'Allow', kind: 'allow_once' as const }],
    })
    await act(() => client.requestInteraction(TARGET, permission('a')))
    await flush()
    expect(current().prompt).toMatchObject({ kind: 'permission', requestId: 'a' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    await flush()
    expect(current().prompt).toMatchObject({ requestId: 'a' })

    // Web answers it.
    await act(() =>
      client.emit({
        ...base(),
        name: 'interaction.resolved',
        scope: threadScope(client),
        payload: {
          turnId: 'turn-1',
          response: {
            kind: 'permission',
            interactionId: 'a',
            outcome: { outcome: 'selected', optionId: 'ok' },
          },
          resolvedByClientId: 'web',
          turnState: 'running',
        },
      } as never),
    )
    await flush()
    expect(current().prompt).toBeNull()

    await act(() => client.requestInteraction(TARGET, permission('b')))
    await flush()
    expect(current().prompt).toMatchObject({ requestId: 'b' })
    await act(() =>
      client.emit({
        ...base(),
        name: 'interaction.expired',
        scope: threadScope(client),
        payload: {
          turnId: 'turn-1',
          response: {
            kind: 'permission',
            interactionId: 'b',
            outcome: { outcome: 'cancelled', reason: 'timeout' },
          },
          turnState: 'running',
        },
      } as never),
    )
    await flush()
    expect(current().prompt).toBeNull()
  })

  it('walks a question set through the shared flow and sends the answers', async () => {
    const client = await open({ seed: seed('running'), respond: () => null })
    await act(() =>
      client.requestInteraction(TARGET, {
        kind: 'question',
        interactionId: 'q-1',
        questions: [
          {
            questionId: 'where',
            prompt: 'Where should it link?',
            options: [
              { optionId: 'checkout', label: 'Checkout' },
              { optionId: 'docs', label: 'Docs' },
            ],
          },
          {
            questionId: 'tiers',
            prompt: 'Which tiers?',
            allowMultiple: true,
            options: [
              { optionId: 'starter', label: 'Starter' },
              { optionId: 'team', label: 'Team' },
            ],
          },
        ],
      }),
    )
    await flush()
    const ask = () => {
      const prompt = current().prompt
      if (prompt?.kind !== 'question') throw new Error('no question')
      return prompt.flow
    }
    expect(ask()).toMatchObject({ index: 0, canAdvance: false, willSubmit: false })
    // A single choice moves straight on; several stay until the button.
    await act(async () => ask().choose(ask().question, 'docs'))
    expect(ask().question.questionId).toBe('tiers')
    await act(async () => ask().choose(ask().question, 'starter'))
    await act(async () => ask().choose(ask().question, 'team'))
    await act(async () => ask().setText('and enterprise'))
    expect(ask().willSubmit).toBe(true)
    await act(async () => ask().advance())
    await flush()
    expect(callsOf(client, 'respondToInteraction')).toEqual([
      expect.objectContaining({
        response: {
          kind: 'question',
          interactionId: 'q-1',
          outcome: {
            outcome: 'answered',
            answers: [
              { questionId: 'where', selectedOptionIds: ['docs'] },
              {
                questionId: 'tiers',
                selectedOptionIds: ['starter', 'team'],
                text: 'and enterprise',
              },
            ],
          },
        },
      }),
    ])
    expect(current().prompt).toBeNull()
  })

  it('builds a plan through the shared plan logic, and turns the field into a change request', async () => {
    const client = await open({ seed: seed('running'), respond: () => null })
    const plan = (interactionId: string) => ({
      kind: 'plan' as const,
      interactionId,
      name: 'Grid and form',
      overview: 'Two pieces',
      markdown: '## Steps',
      todos: [{ id: 't1', content: 'Grid', status: 'pending' as const }],
      continuation: 'same_turn' as const,
    })
    await act(() => client.requestInteraction(TARGET, plan('plan-1')))
    await flush()
    expect(current().prompt).toMatchObject({
      kind: 'plan',
      requestId: 'plan-1',
      buildModeLabel: 'Default',
    })
    expect(current().placeholder).toMatch(/change in the plan/)
    // Images do not go with a change request.
    expect(current().attach.enabled).toBe(false)
    await act(async () =>
      current().pastePhoto({ uri: 'file:///a.png', name: 'a.png', mimeType: 'image/png' }),
    )
    expect(current().images).toEqual([])
    expect(current().notice).toMatch(/text only/)

    await act(async () => current().setText('Use a masonry grid'))
    // The turn waits on the review, so it still counts as running: the button
    // must ask for the change, not stop the turn.
    expect(current().isStreaming).toBe(true)
    expect(current().primary).toMatchObject({ kind: 'send', enabled: true })
    await press()
    await flush()
    expect(callsOf(client, 'respondToInteraction').at(-1)).toMatchObject({
      response: {
        kind: 'plan',
        interactionId: 'plan-1',
        outcome: { outcome: 'rejected', reason: 'Use a masonry grid' },
      },
    })
    expect(callsOf(client, 'sendTurn')).toEqual([])

    await act(() => client.requestInteraction(TARGET, plan('plan-2')))
    await flush()
    const prompt = current().prompt
    if (prompt?.kind !== 'plan') throw new Error('no plan')
    await act(async () => prompt.build())
    await flush()
    expect(callsOf(client, 'respondToInteraction').at(-1)).toMatchObject({
      response: { kind: 'plan', interactionId: 'plan-2', outcome: { outcome: 'accepted' } },
    })
    expect(current().prompt).toBeNull()
  })

  it('names a permission’s choices by the provider, never a fixed pair', () => {
    expect(permissionChoices([])).toEqual([])
    expect(
      permissionChoices([
        { optionId: 'a', name: '', kind: 'allow_once' },
        { optionId: 'b', name: '', kind: 'reject_always' },
      ]),
    ).toEqual([
      { optionId: 'a', label: 'Allow', tone: 'primary' },
      { optionId: 'b', label: 'Always deny', tone: 'plain' },
    ])
  })
})

describe('the composer UI state', () => {
  it('opens one sheet at a time', () => {
    const ui = createComposerUi()
    ui.open({ kind: 'model' })
    expect(ui.get()).toEqual({ overlay: { kind: 'model' } })
    ui.open({ kind: 'settings' })
    expect(ui.get()).toEqual({ overlay: { kind: 'settings' } })
    ui.close()
    expect(ui.get()).toEqual({ overlay: null })
  })
})

describe('Session settings in the ⋯ menu', () => {
  it('opens the composer sheet once the page has a composer, and says why when it cannot', async () => {
    const { sessionMenuItems } = await import('../src/session/session-menu')
    const input = {
      mark: 'idle' as const,
      settled: false,
      backgroundTaskCount: 0,
      unavailable: null,
      supports: () => true,
    }
    const settingsOf = (items: ReturnType<typeof sessionMenuItems>) =>
      items.find((item) => item.id === 'session-settings')!.disabledReason
    expect(settingsOf(sessionMenuItems({ ...input, settings: null }))).toBeNull()
    expect(settingsOf(sessionMenuItems(input))).toBe('Not on the phone yet')
    expect(settingsOf(sessionMenuItems({ ...input, settings: null, unavailable: 'Offline' }))).toBe(
      'Offline',
    )
  })
})

describe('before the session is open', () => {
  it('keeps what is typed in the page session draft, and a stop is a rejection', async () => {
    const { createThreadPort } = await import('../src/composer/thread-port')
    await expect(createThreadPort().abort('session-1')).rejects.toThrow(/still opening/)

    const client = createMockEnvironmentClient({ seed: seed('completed'), respond: () => null })
    await act(() =>
      root.render(
        <EnvironmentClientProvider client={client}>
          <EnvironmentApplicationProviders storage={null} navigateDraft={async () => undefined}>
            <Probe />
          </EnvironmentApplicationProviders>
        </EnvironmentClientProvider>,
      ),
    )
    await flush()
    await act(async () => current().setText('typed while it opens'))
    expect(current().primary.reason).toBe('Opening the session…')
    await act(() => client.commands.openSession(SESSION.sessionId))
    await flush()
    expect(current().text).toBe('typed while it opens')
    expect(current().primary.enabled).toBe(true)
  })
})

describe('a refused send', () => {
  it('puts the text back, keeps what was typed since, and stays with its session', async () => {
    const client = createMockEnvironmentClient({
      seed: {
        ...seed('completed'),
        sessions: [
          ...seed('completed').sessions!,
          {
            session: {
              sessionId: 'session-2',
              workspaceId: WORKSPACE.workspaceId,
              title: 'Second',
            },
            providerId: 'claude',
            threads: [{ threadId: 'thread-2', sessionId: 'session-2' }],
            turns: [],
            messages: [],
          },
        ],
      },
      respond: () => null,
    })
    let refuse!: (error: Error) => void
    vi.spyOn(client.commands, 'sendTurn').mockImplementation(
      () => new Promise((_resolve, reject) => (refuse = reject)),
    )
    const page = (sessionId: string) =>
      act(() =>
        root.render(
          <EnvironmentClientProvider client={client}>
            <EnvironmentApplicationProviders storage={null} navigateDraft={async () => undefined}>
              <Probe key={sessionId} sessionId={sessionId} />
            </EnvironmentApplicationProviders>
          </EnvironmentClientProvider>,
        ),
      )
    await page(SESSION.sessionId)
    await act(() => client.commands.openSession(SESSION.sessionId))
    await flush()
    await act(async () => current().setText('Deploy it'))
    await press()
    await flush()
    // Emptied for the send, which is still out.
    expect(current().text).toBe('')
    await act(async () => current().setText('and tag it'))
    await act(async () => refuse(new Error('The environment is busy.')))
    await flush()
    expect(current().text).toBe('Deploy it\nand tag it')
    expect(current().notice).toBe('The environment is busy.')

    // Another send refused after the reader has moved on: it goes back to its own session.
    await act(async () => current().setText('Second try'))
    await press()
    await flush()
    await page('session-2')
    await act(() => client.commands.openSession('session-2'))
    await flush()
    expect(current().text).toBe('')
    await act(async () => refuse(new Error('Still busy.')))
    await flush()
    await page(SESSION.sessionId)
    await act(() => client.commands.openSession(SESSION.sessionId))
    await flush()
    expect(current().text).toBe('Second try')
  })
})

describe('a photo on its way', () => {
  it('holds the send while it is read, and is dropped if the session changes first', async () => {
    let finish!: () => void
    const bytes = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            finish = () => resolve({ blob: async () => bytes } as unknown as Response)
          }),
      ),
    )
    const client = await open({ seed: seed('completed'), respond: () => null })
    await act(async () => current().setText('Look at this'))
    const upload = vi.spyOn(client, 'uploadArtifact')
    await act(async () => {
      current().attachPhoto({ uri: 'file:///a.jpg', name: 'a.jpg', mimeType: 'image/jpeg' })
    })
    // Being read: the send waits for it.
    expect(current().primary).toMatchObject({ kind: 'send', enabled: false })
    expect(current().primary.reason).toMatch(/upload/)

    // The reader leaves the session before the bytes are read.
    await act(async () => client.setActiveSession(null))
    await act(async () => finish())
    await flush()
    expect(upload).not.toHaveBeenCalled()
    expect(current().images).toEqual([])
    expect(current().notice).toMatch(/session changed/)
    expect(client.getState().drafts?.[SESSION.sessionId]?.content.artifactIds).toBeUndefined()
  })
})

describe('question answers that do not land', () => {
  it('says so on the question, and Submit or Skip tries again', async () => {
    const client = await open({ seed: seed('running'), respond: () => null })
    await act(() =>
      client.requestInteraction(TARGET, {
        kind: 'question',
        interactionId: 'q-fail',
        questions: [
          {
            questionId: 'one',
            prompt: 'Which?',
            options: [{ optionId: 'a', label: 'A' }],
          },
        ],
      }),
    )
    await flush()
    const flow = () => {
      const prompt = current().prompt
      if (prompt?.kind !== 'question') throw new Error('no question')
      return prompt
    }
    const respond = client.commands.respondToInteraction.bind(client.commands)
    const spy = vi
      .spyOn(client.commands, 'respondToInteraction')
      .mockRejectedValueOnce(new Error('Skip refused'))
      .mockRejectedValueOnce(new Error('Submit refused'))
      .mockImplementation(respond)

    await act(async () => flow().flow.skip())
    await flush()
    expect(flow().error).toBe('Skip refused')
    // The only question, so its choice is the send.
    await act(async () => flow().flow.choose(flow().flow.question, 'a'))
    await flush()
    expect(flow().error).toBe('Submit refused')
    expect(flow().flow.submitting).toBe(false)
    expect(flow().flow.canAdvance).toBe(true)
    await act(async () => flow().flow.advance())
    await flush()
    expect(spy).toHaveBeenCalledTimes(3)
    expect(current().prompt).toBeNull()
  })
})

describe('the picks row', () => {
  it('cuts only the model name, and drops the meter before any label', () => {
    expect(roomFor({ row: 0, fixed: 0, meter: true })).toEqual({ model: undefined, meter: true })
    expect(roomFor({ row: 340, fixed: 160, meter: true })).toEqual({
      model: 340 - 160 - METER_WIDTH,
      meter: true,
    })
    // Too narrow for the name with the meter: the meter goes.
    expect(roomFor({ row: 300, fixed: 160, meter: true })).toEqual({ model: 140, meter: false })
    expect(roomFor({ row: 200, fixed: 180, meter: false }).model).toBe(MODEL_MIN_WIDTH)
  })

  it('names each provider tab for a screen reader', () => {
    const view = modelSheetView({
      groups: [
        { providerId: 'cursor', providerName: 'Cursor', models: [{ id: 'c', name: 'C' }] },
        { providerId: 'codex', providerName: 'Codex', models: [{ id: 'g', name: 'G' }] },
      ],
      currentProviderId: 'cursor',
      canChangeProvider: true,
      favorites: [],
      query: '',
      tab: null,
    })
    expect(view.tabs.map((tab) => tab.label)).toEqual(['Favourites', 'Cursor', 'Codex'])
  })
})

describe('the camera shutter', () => {
  it('lands nowhere once the camera has closed, and closes nothing opened since', async () => {
    const { useCapture } = await import('../src/composer/capture')
    let resolveShot!: (photo: { uri: string; name: string; mimeType: string }) => void
    const onPhoto = vi.fn()
    const onClose = vi.fn()
    let capture: ReturnType<typeof useCapture> | null = null
    function Camera() {
      capture = useCapture({
        take: () => new Promise((resolve) => (resolveShot = resolve)),
        onPhoto,
        onClose,
      })
      return null
    }
    await act(() => root.render(<Camera />))
    await act(async () => {
      void capture!.shoot()
    })
    // Back before the shot comes in.
    await act(async () => capture!.close())
    expect(onClose).toHaveBeenCalledTimes(1)
    await act(async () =>
      resolveShot({ uri: 'file:///late.jpg', name: 'late', mimeType: 'image/jpeg' }),
    )
    expect(onPhoto).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('the fold', () => {
  const driver = async () => {
    const { createFoldDriver } = await import('../src/composer/fold-transition')
    let now = 1_000
    const calls: string[] = []
    const fold = createFoldDriver({
      now: () => now,
      animate: (from, to) => calls.push(`animate ${from}->${to}`),
      set: (to) => calls.push(`set ${to}`),
      hold: (delta) => calls.push(`hold ${delta}`),
      release: () => calls.push('release'),
    })
    return { fold, calls, tick: (ms: number) => (now += ms) }
  }

  it('eases the box only through a fold, from its height before to its height after', async () => {
    const { fold, calls, tick } = await driver()
    fold.onKey('rest:')
    fold.onContentHeight(84)
    // Text wrapping at rest: no animation, the box simply takes the new height.
    fold.onContentHeight(105)
    expect(calls).toEqual(['set 84', 'set 105'])
    // A turn starts: the row folds into the chip.
    tick(5000)
    fold.onKey('running:')
    tick(16)
    fold.onContentHeight(52)
    expect(calls.slice(2)).toEqual(['hold -53', 'animate 105->52'])
    fold.onFinished()
    expect(calls.at(-1)).toBe('release')
  })

  it('lands content changes inside the fold window at once, ending the ease', async () => {
    const { fold, calls, tick } = await driver()
    fold.onKey('running:')
    fold.onContentHeight(52)
    tick(1000)
    fold.onKey('prompt:q-1')
    fold.onContentHeight(180)
    expect(calls).toEqual(['set 52', 'hold 128', 'animate 52->180'])
    // The question's next slide, or an error, while it eases: no second
    // animation, and the box lands at the content's height (never left at
    // whatever value the ease had reached).
    tick(60)
    fold.onContentHeight(220)
    expect(calls).toEqual(['set 52', 'hold 128', 'animate 52->180', 'set 220', 'release'])
    fold.onFinished()
    expect(calls).toHaveLength(5)
    // A fold whose content took too long to measure is not animated late.
    fold.onKey('rest:')
    tick(500)
    fold.onContentHeight(84)
    expect(calls.slice(5)).toEqual(['set 84'])
  })
})

describe('a photo on its way when the page goes', () => {
  it('is never stored or named once its composer has unmounted', async () => {
    let finish!: () => void
    const bytes = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            finish = () => resolve({ blob: async () => bytes } as unknown as Response)
          }),
      ),
    )
    const client = createMockEnvironmentClient({
      seed: {
        ...seed('completed'),
        sessions: [
          ...seed('completed').sessions!,
          {
            session: {
              sessionId: 'session-2',
              workspaceId: WORKSPACE.workspaceId,
              title: 'Second',
            },
            providerId: 'claude',
            threads: [{ threadId: 'thread-2', sessionId: 'session-2' }],
            turns: [],
            messages: [],
          },
        ],
      },
      respond: () => null,
    })
    const upload = vi.spyOn(client, 'uploadArtifact')
    const page = (sessionId: string) =>
      act(() =>
        root.render(
          <EnvironmentClientProvider client={client}>
            <EnvironmentApplicationProviders storage={null} navigateDraft={async () => undefined}>
              <Probe key={sessionId} sessionId={sessionId} />
            </EnvironmentApplicationProviders>
          </EnvironmentClientProvider>,
        ),
      )
    await page(SESSION.sessionId)
    await act(() => client.commands.openSession(SESSION.sessionId))
    await flush()
    await act(async () => {
      void current().attachPhoto({ uri: 'file:///a.jpg', name: 'a.jpg', mimeType: 'image/jpeg' })
    })
    // The reader goes to another session: A's composer unmounts, B's mounts.
    await page('session-2')
    await act(() => client.commands.openSession('session-2'))
    await flush()
    await act(async () => finish())
    await flush()
    expect(upload).not.toHaveBeenCalled()
    expect(client.getState().drafts?.[SESSION.sessionId]?.content.artifactIds).toBeUndefined()
    expect(client.getState().drafts?.['session-2']?.content.artifactIds).toBeUndefined()
    expect(current().images).toEqual([])
  })

  it('stores a photo under the session it was attached in', async () => {
    const bytes = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ blob: async () => bytes }) as unknown as Response),
    )
    const client = await open({ seed: seed('completed'), respond: () => null })
    const upload = vi.spyOn(client, 'uploadArtifact')
    await act(async () =>
      current().attachPhoto({ uri: 'file:///b.jpg', name: 'b.jpg', mimeType: 'image/jpeg' }),
    )
    await flush()
    expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SESSION.sessionId, name: 'b.jpg' }),
    )
  })
})

describe('the fold, measured as the box it sizes', () => {
  it('eases between the box heights, the surface padding included', async () => {
    const { boxHeightOf, createFoldDriver, DOCK_PADDING } =
      await import('../src/composer/fold-transition')
    let now = 1_000
    const calls: string[] = []
    const fold = createFoldDriver({
      now: () => now,
      animate: (from, to) => calls.push(`animate ${from}->${to}`),
      set: (to) => calls.push(`set ${to}`),
      hold: (delta) => calls.push(`hold ${delta}`),
      release: () => calls.push('release'),
    })
    // The dock's content: 70 at rest (field + picks), 38 running (field + chip).
    fold.onKey('rest:')
    fold.onContentHeight(boxHeightOf(70))
    now += 2_000
    fold.onKey('running:')
    fold.onContentHeight(boxHeightOf(38))
    const padding = DOCK_PADDING.top + DOCK_PADDING.bottom
    expect(padding).toBe(14)
    expect(calls).toEqual([
      `set ${70 + padding}`,
      `hold -32`,
      `animate ${70 + padding}->${38 + padding}`,
    ])
    // A notice inside the window lands at the box's new height, padding and all.
    now += 50
    fold.onContentHeight(boxHeightOf(56))
    expect(calls.slice(3)).toEqual([`set ${56 + padding}`, 'release'])
  })
})

describe('a photo whose draft is discarded elsewhere while it is read', () => {
  it('lands nowhere, and does not bring the draft back', async () => {
    let finish!: () => void
    const bytes = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            finish = () => resolve({ blob: async () => bytes } as unknown as Response)
          }),
      ),
    )
    const client = await open({
      seed: seed('completed'),
      respond: () => null,
      draftSaveDebounceMs: 0,
    })
    const upload = vi.spyOn(client, 'uploadArtifact')
    await act(async () => current().setText('A note for later'))
    await flush(20)
    const saved = client.getState().drafts?.[SESSION.sessionId]
    expect(saved?.content.text).toBe('A note for later')
    await act(async () => {
      void current().attachPhoto({ uri: 'file:///c.jpg', name: 'c.jpg', mimeType: 'image/jpeg' })
    })
    // Web discards the draft while the photo is read.
    await act(() =>
      client.emit({
        ...base(),
        name: 'draft.deleted',
        scope: environmentScope(client),
        payload: {
          draftId: SESSION.sessionId,
          revision: saved!.revision + 1,
          sessionId: SESSION.sessionId,
        },
      } as never),
    )
    await flush()
    expect(client.getState().drafts?.[SESSION.sessionId]).toBeUndefined()
    await act(async () => finish())
    await flush(20)
    expect(upload).not.toHaveBeenCalled()
    expect(client.getState().drafts?.[SESSION.sessionId]).toBeUndefined()
    expect(current().images).toEqual([])
    expect(current().notice).toMatch(/sent or deleted meanwhile/)
  })
})

describe('a question answered on another device mid-flow', () => {
  it('leaves the composer without a throw, the prompt gone and the dock back at rest', async () => {
    const errors: unknown[] = []
    const onError = (event: ErrorEvent) => errors.push(event.error)
    window.addEventListener('error', onError)
    const client = await open({ seed: seed('running'), respond: () => null })
    await act(() =>
      client.requestInteraction(TARGET, {
        kind: 'question',
        interactionId: 'q-two',
        questions: [
          {
            questionId: 'first',
            prompt: 'Which page?',
            options: [
              { optionId: 'checkout', label: 'Checkout' },
              { optionId: 'docs', label: 'Docs' },
            ],
          },
          {
            questionId: 'second',
            prompt: 'Which tiers?',
            allowMultiple: true,
            options: [
              { optionId: 'starter', label: 'Starter' },
              { optionId: 'team', label: 'Team' },
            ],
          },
        ],
      }),
    )
    await flush()
    const prompt = current().prompt
    if (prompt?.kind !== 'question') throw new Error('no question')
    await act(async () => prompt.flow.choose(prompt.flow.question, 'checkout'))
    expect(composerFold(current())).toBe('prompt')

    // Answered on the laptop: the environment says so, and the turn goes on to its end.
    await act(() =>
      client.emit({
        ...base(),
        name: 'interaction.resolved',
        scope: threadScope(client),
        payload: {
          turnId: 'turn-1',
          response: {
            kind: 'question',
            interactionId: 'q-two',
            outcome: {
              outcome: 'answered',
              answers: [
                { questionId: 'first', selectedOptionIds: ['docs'] },
                { questionId: 'second', selectedOptionIds: ['team'] },
              ],
            },
          },
          resolvedByClientId: 'web',
          turnState: 'running',
        },
      } as never),
    )
    await flush()
    expect(current().prompt).toBeNull()
    await act(() => client.completeTurn(TARGET))
    await flush()
    expect(current().isStreaming).toBe(false)
    expect(composerFold(current())).toBe('rest')
    // Nothing the phone sent: it answered nothing itself.
    expect(callsOf(client, 'respondToInteraction')).toEqual([])
    window.removeEventListener('error', onError)
    expect(errors).toEqual([])
  })
})

describe('the dock box never keeps a height it was left at', () => {
  it('lands every non-fold change, and ignores measurements that are not heights', async () => {
    const { createFoldDriver } = await import('../src/composer/fold-transition')
    const calls: string[] = []
    const fold = createFoldDriver({
      now: () => 0,
      animate: (from, to) => calls.push(`animate ${from}->${to}`),
      set: (to) => calls.push(`set ${to}`),
      hold: (delta) => calls.push(`hold ${delta}`),
      release: () => calls.push('release'),
    })
    fold.onKey('prompt:q')
    fold.onContentHeight(0)
    fold.onContentHeight(Number.NaN)
    expect(calls).toEqual([])
    fold.onContentHeight(300)
    // The footer measured itself and the prompt grew: the box grows with it.
    fold.onContentHeight(344)
    expect(calls).toEqual(['set 300', 'set 344'])
  })
})

describe('the prompt body room', () => {
  it('takes at most about half the page, and never less than its heading and two choices', async () => {
    const { promptBodyMax, promptRoom, PROMPT_SHARE } = await import('../src/composer/prompt-room')
    const window = 844
    const room = promptRoom({ layer: 800, window, keyboard: 0 })
    expect(room).toBe(800)
    // The cap: the thread stays in view above a long question.
    expect(promptBodyMax({ room, chrome: 160, footer: 44, floor: 120 })).toBe(
      Math.round(800 * PROMPT_SHARE),
    )
    // A heading and two options taller than the cap still show whole.
    expect(promptBodyMax({ room, chrome: 160, footer: 44, floor: 520 })).toBe(520)
    // One taller than the page itself scrolls inside what the page leaves.
    expect(promptBodyMax({ room, chrome: 160, footer: 44, floor: 900 })).toBe(800 - 160 - 44)
  })

  it('does not collapse under a keyboard height that went stale', async () => {
    const { promptBodyMax, promptRoom } = await import('../src/composer/prompt-room')
    const window = 844
    // The keyboard went down but its last height was never cleared: the
    // measured layer (the page's avoider made the room) is what counts.
    expect(promptRoom({ layer: 800, window, keyboard: 760 })).toBe(800)
    // Before the layer has measured itself, a stale keyboard cannot take more than two thirds.
    const stale = promptRoom({ layer: 0, window, keyboard: 760 })
    expect(stale).toBe(Math.round(window / 3))
    expect(promptBodyMax({ room: stale, chrome: 160, footer: 44, floor: 150 })).toBe(96)
    // Up for real, the keyboard does shorten the page.
    expect(promptRoom({ layer: 0, window, keyboard: 300 })).toBe(544)
  })
})

describe('a photo from the photo library', () => {
  type Photo = { uri: string; name: string; mimeType: string }
  const mount = async () => {
    const { LibraryPick } = await import('../src/composer/LibraryPick')
    let answer!: (photo: Photo | null) => void
    const pick = vi.fn(() => new Promise<Photo | null>((resolve) => (answer = resolve)))
    const onPhoto = vi.fn()
    const onClose = vi.fn()
    const show = (open: boolean) =>
      act(() =>
        root.render(open ? <LibraryPick pick={pick} onPhoto={onPhoto} onClose={onClose} /> : <></>),
      )
    await show(true)
    return {
      pick,
      onPhoto,
      onClose,
      show,
      answer: (photo: Photo | null) => act(async () => answer(photo)),
    }
  }

  it('opens the picker once and attaches what it hands back, as the camera does', async () => {
    const { pick, onPhoto, onClose, answer } = await mount()
    expect(pick).toHaveBeenCalledTimes(1)
    await answer({ uri: 'file:///lib.jpg', name: 'lib.jpg', mimeType: 'image/jpeg' })
    expect(onPhoto).toHaveBeenCalledWith({
      uri: 'file:///lib.jpg',
      name: 'lib.jpg',
      mimeType: 'image/jpeg',
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes with nothing attached when nothing is picked', async () => {
    const { onPhoto, onClose, answer } = await mount()
    await answer(null)
    expect(onPhoto).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('lands nowhere once it has closed (the composer collapsed meanwhile)', async () => {
    const { onPhoto, onClose, show, answer } = await mount()
    await show(false)
    await answer({ uri: 'file:///late.jpg', name: 'late.jpg', mimeType: 'image/jpeg' })
    expect(onPhoto).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('names and types a picked asset, with fallbacks', async () => {
    const { photoFromAsset } = await import('../src/composer/LibraryPick')
    expect(photoFromAsset(undefined)).toBeNull()
    expect(
      photoFromAsset({ uri: 'file:///p.png', fileName: 'p.png', mimeType: 'image/png' } as never),
    ).toEqual({ uri: 'file:///p.png', name: 'p.png', mimeType: 'image/png' })
    // Re-encoded at quality 0.8, a WebP comes back as JPEG bytes: it is typed and named so.
    expect(
      photoFromAsset({
        uri: 'file:///cache/w.webp',
        fileName: 'w.webp',
        mimeType: 'image/webp',
      } as never),
    ).toEqual({ uri: 'file:///cache/w.webp', name: 'w.jpg', mimeType: 'image/jpeg' })
    const bare = photoFromAsset({ uri: 'content://media/1' } as never)!
    expect(bare.mimeType).toBe('image/jpeg')
    expect(bare.name).toMatch(/^Photo .*\.jpg$/)
  })
})

describe('images pasted into the message field', () => {
  it('attaches each one pasted into its own field, and none from another', async () => {
    const { usePastedImages } = await import('../src/composer/paste')
    type Native = NonNullable<Parameters<typeof usePastedImages>[1]>
    type Listener = (event: { field: number; images: object[] }) => void
    let paste: Listener | undefined
    const watch = vi.fn(async () => {})
    const native = {
      watch,
      copied: async (uri: string) => (uri === 'file:///b.png' ? 'It is larger than 10 MB.' : null),
      addListener: (_: string, listener: Listener) => {
        paste = listener
        return { remove: () => (paste = undefined) }
      },
    } as unknown as Native
    const onPhoto = vi.fn()
    let focus!: ReturnType<typeof usePastedImages>
    const Field = () => {
      focus = usePastedImages(onPhoto, native)
      return null
    }
    await act(() => root.render(<Field />))
    focus({ nativeEvent: { target: 7 } } as Parameters<typeof focus>[0])
    expect(watch).toHaveBeenCalledWith(7)

    const image = { uri: 'file:///a.png', name: 'Pasted image.png', mimeType: 'image/png' }
    const second = { ...image, uri: 'file:///b.png' }
    paste!({ field: 8, images: [image] })
    expect(onPhoto).not.toHaveBeenCalled()
    paste!({ field: 7, images: [image, second] })
    // Handed on at once, so Send waits for them; each is read once it is written.
    expect(onPhoto.mock.calls).toMatchObject([[image], [second]])
    await expect(onPhoto.mock.calls[0]![0].ready()).resolves.toBeUndefined()
    await expect(onPhoto.mock.calls[1]![0].ready()).rejects.toThrow('It is larger than 10 MB.')

    await act(() => root.render(<></>))
    expect(paste).toBeUndefined()
  })
})

describe('a photo read on the phone', () => {
  it('falls back to the native XMLHttpRequest blob when fetch cannot build one', async () => {
    const { photoFile } = await import('../src/composer/useComposerDraft')
    const native = new Blob([new Uint8Array([1, 2])], { type: 'image/png' })
    const opened: string[] = []
    class FakeRequest {
      responseType = ''
      response: Blob | null = null
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      open(_method: string, url: string) {
        opened.push(url)
      }
      send() {
        this.response = native
        this.onload?.()
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeRequest)
    // Expo's fetch: the response is there, but its Blob cannot be made.
    const read = (async () => ({
      blob: async () => {
        throw new Error("Creating blobs from 'ArrayBuffer' and 'ArrayBufferView' are not supported")
      },
    })) as unknown as typeof fetch
    const file = await photoFile(
      { uri: 'file:///picked.png', name: 'picked.png', mimeType: 'image/png' },
      read,
    )
    expect(opened).toEqual(['file:///picked.png'])
    expect(file).toBe(native)
    expect(file.name).toBe('picked.png')
    vi.unstubAllGlobals()
  })
})
