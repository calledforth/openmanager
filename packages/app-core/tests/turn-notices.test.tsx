// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  cacheState,
  createMockEnvironmentClient,
  createThreadState,
  type MockEnvironmentClient,
  type MockSeed,
} from '@openmanager/environment-client'
import { MockEnvironmentApp } from '../src/testing/mock-environment-app'
import { MessageParts } from '../src/components/parts/MessageParts'
import { projectThread } from '../src/lib/environment-thread'
import {
  describeFailure,
  describeNotice,
  failurePart,
  formatResetTime,
  noticeMove,
} from '../src/lib/turn-notice-parts'
import { AssistantMessage } from '../src/components/chat/ChatViewPrimitives'
import { UNPROMPTED_TURN_LABEL } from '../src/components/parts/turn-work-group'
import { TurnRecoveryContext, type TurnRecoveryValue } from '../src/providers/turn-recovery'

const WORKSPACE = {
  workspaceId: 'C:/repo',
  name: 'repo',
  path: 'C:/repo',
  lastUsedAt: null,
  lastActivityAt: null,
  capabilities: { git: false, providers: ['opencode'] },
  exists: true,
}
const SESSION = { sessionId: 'session-1', workspaceId: WORKSPACE.workspaceId, title: 'First' }
const THREAD = { threadId: 'thread-1', sessionId: SESSION.sessionId }
const SEED: MockSeed = {
  workspaces: [WORKSPACE],
  sessions: [{ session: SESSION, threads: [THREAD], turns: [], messages: [] }],
  activeSessionId: SESSION.sessionId,
}

/** The session after a turn that failed in a way Retry can help with. */
const failedSeed: MockSeed = {
  ...SEED,
  sessions: [
    {
      session: SESSION,
      threads: [THREAD],
      turns: [
        {
          turnId: 'failed-1',
          threadId: THREAD.threadId,
          state: 'failed',
          failure: { reason: 'overloaded', message: 'Overloaded.', action: 'retry' },
        },
      ],
      messages: [
        {
          messageId: 'failed-1-user',
          threadId: THREAD.threadId,
          turnId: 'failed-1',
          role: 'user',
          content: [{ type: 'text', text: 'first try' }],
        },
      ],
    },
  ],
}

const notice = (patch: Record<string, unknown>) => ({
  noticeId: 'n1',
  turnId: 't1',
  message: 'A notice',
  ...patch,
})

describe('notice and failure wording', () => {
  it('says where a retry is up to and why', () => {
    expect(
      describeNotice(
        notice({
          kind: 'retrying',
          retry: { attempt: 2, maxAttempts: 10, cause: 'overloaded' },
        }) as never,
      ),
    ).toEqual({ label: 'Retrying', detail: 'attempt 2 of 10 · provider overloaded', tone: 'muted' })
    expect(describeNotice(notice({ kind: 'retrying' }) as never).label).toBe(
      'Recovering from a temporary error',
    )
  })

  it('marks a compaction with what it saved', () => {
    expect(
      describeNotice(
        notice({
          kind: 'compacted',
          compaction: { trigger: 'auto', tokensBefore: 180_000, tokensAfter: 4_200 },
        }) as never,
      ),
    ).toEqual({
      label: 'Conversation compacted',
      detail: 'automatically · 180k → 4.2k tokens',
      tone: 'muted',
    })
  })

  it('names the models of a fallback and keeps the explanation to disclose', () => {
    expect(
      describeNotice(
        notice({
          kind: 'model_fallback',
          model: { from: 'opus', to: 'sonnet' },
          detail: 'Policy text',
        }) as never,
      ),
    ).toEqual({
      label: 'Switched to sonnet',
      detail: 'opus declined',
      body: 'Policy text',
      tone: 'muted',
    })
  })

  it('names the project a session moved to, and its folder', () => {
    const move = { workspaceId: 'w2', name: 'my-app', path: '/home/me/my-app' }
    expect(describeNotice(notice({ kind: 'info', move }) as never)).toEqual({
      label: 'Moved to my-app',
      detail: '/home/me/my-app',
      tone: 'muted',
    })
    expect(noticeMove(notice({ kind: 'info', move }) as never)).toEqual(move)
    expect(noticeMove(notice({ kind: 'info' }) as never)).toBeUndefined()
  })

  it('formats a reset time today as a time, and later as a day', () => {
    const now = new Date('2026-10-09T10:00:00')
    expect(formatResetTime('2026-10-09T15:00:00', now)).toMatch(/3:00/)
    expect(formatResetTime('2026-10-11T15:00:00', now)).toMatch(/^\S+ .*3:00/)
    expect(formatResetTime('not a time', now)).toBeUndefined()
  })

  it.each([
    [{ reason: 'overloaded', action: 'retry' }, 'This usually passes in a moment.', 'Retry'],
    [
      { reason: 'context_window_exceeded', action: 'compact' },
      'Compact the conversation to continue, or start a new chat.',
      'Compact',
    ],
    [
      { reason: 'authentication_required', action: 'sign_in' },
      'Sign in to Claude on the machine running this environment, then retry.',
      'Retry',
    ],
    [{ reason: 'usage_limit' }, "Check your plan's usage, or switch provider.", undefined],
    [{ reason: 'refused' }, 'Try rephrasing the request.', undefined],
  ] as const)('guides %j and offers %s', (failure, guidance, label) => {
    const copy = describeFailure({ message: 'Failed', ...failure }, 'Claude')
    expect(copy.guidance).toBe(guidance)
    expect(copy.action?.label).toBe(label)
  })

  it("lets a sign-in failure's own instruction stand alone", () => {
    const failure = {
      message: 'Authentication required',
      reason: 'authentication_required' as const,
      action: 'sign_in' as const,
      detail: 'Sign in from Settings → Providers → Antigravity → Sign in with Google.',
    }
    const copy = describeFailure(failure, 'Antigravity')
    expect(copy.detail).toBe(failure.detail)
    // The generic "on the machine running this environment" would contradict it.
    expect(copy.guidance).toBeUndefined()
    expect(copy.action?.label).toBe('Retry')
    const unsendable = describeFailure(failure, 'Antigravity', new Date(), false)
    expect(unsendable.guidance).toBe('Once signed in, send your message again.')
    expect(unsendable.detail).toBe(failure.detail)
  })

  it('says when a usage limit resets', () => {
    const now = new Date('2026-10-09T10:00:00')
    expect(
      describeFailure(
        { reason: 'usage_limit', message: 'Limit', resetsAt: '2026-10-09T15:00:00' },
        undefined,
        now,
      ).guidance,
    ).toMatch(/^Resets .*3:00/)
  })
})

describe('projecting notices and failures', () => {
  const base = { ...createThreadState(THREAD, 'ready') }
  const userMessage = (turnId: string) => ({
    messageId: `${turnId}-user`,
    threadId: THREAD.threadId,
    turnId,
    role: 'user' as const,
    content: [{ type: 'text' as const, text: 'Do it' }],
  })

  it('places a durable notice where it happened among the turn parts', () => {
    const state = {
      ...base,
      turns: [{ turnId: 't1', threadId: THREAD.threadId, state: 'completed' as const }],
      messages: [
        userMessage('t1'),
        {
          messageId: 'a1',
          threadId: THREAD.threadId,
          turnId: 't1',
          role: 'assistant' as const,
          content: [{ type: 'text' as const, text: 'Before' }],
        },
        {
          messageId: 'a2',
          threadId: THREAD.threadId,
          turnId: 't1',
          role: 'assistant' as const,
          content: [{ type: 'text' as const, text: 'After' }],
        },
      ],
      notices: [{ noticeId: 'n1', turnId: 't1', kind: 'compacted' as const, message: 'Compacted' }],
      order: [
        { kind: 'message' as const, id: 't1-user', turnId: 't1' },
        { kind: 'message' as const, id: 'a1', turnId: 't1' },
        { kind: 'notice' as const, id: 'n1', turnId: 't1' },
        { kind: 'message' as const, id: 'a2', turnId: 't1' },
      ],
    }
    const row = projectThread(state).byId.get('a1')!
    expect(row.content.parts?.map((part) => `${part.type}:${part.id}`)).toEqual([
      'text:a1',
      'notice:notice:n1',
      'text:a2',
    ])
  })

  it('shows a live notice at the end of a running turn until the server clears it', () => {
    const live = {
      noticeId: 'r1',
      turnId: 't1',
      kind: 'retrying' as const,
      message: 'Retrying',
      retry: { attempt: 1 },
    }
    const running = {
      ...base,
      turns: [{ turnId: 't1', threadId: THREAD.threadId, state: 'running' as const }],
      messages: [userMessage('t1')],
      liveNotices: [live],
    }
    const first = projectThread(running)
    expect(first.byId.get('turn:t1:assistant')!.content.parts).toEqual([
      expect.objectContaining({ type: 'notice', id: 'live-notice:t1', live: true }),
    ])
    const cleared = projectThread({ ...running, liveNotices: [] }, first)
    expect(cleared.byId.get('turn:t1:assistant')?.content.parts).toEqual([])
  })

  it('offers Retry only for a turn with a prompt to send again', () => {
    const failure = { reason: 'overloaded' as const, message: 'Busy', action: 'retry' as const }
    const failed = (messages: ReturnType<typeof userMessage>[]) =>
      projectThread({
        ...base,
        turns: [{ turnId: 't1', threadId: THREAD.threadId, state: 'failed' as const, failure }],
        messages,
      })
        .byId.get('turn:t1:assistant')!
        .content.parts?.at(-1)
    expect(failed([userMessage('t1')])).toMatchObject({ actionable: true, resendable: true })
    // A turn the provider began by itself.
    expect(failed([])).toMatchObject({ actionable: true, resendable: false })
  })

  it('opens a resumed turn with the move, not as one after background work', () => {
    const move = { workspaceId: 'w2', name: 'my-app', path: '/home/me/my-app' }
    const turn = {
      turnId: 't2',
      threadId: THREAD.threadId,
      state: 'completed' as const,
      origin: 'background' as const,
      startedAt: '2026-11-19T10:00:00.000Z',
      finishedAt: '2026-11-19T10:00:30.000Z',
    }
    const answer = {
      messageId: 'a1',
      threadId: THREAD.threadId,
      turnId: 't2',
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text: 'In my-app now.' }],
    }
    const state = {
      ...base,
      turns: [turn],
      messages: [answer],
      notices: [{ noticeId: 'm1', turnId: 't2', kind: 'info' as const, message: 'Moved', move }],
      order: [
        { kind: 'notice' as const, id: 'm1', turnId: 't2' },
        { kind: 'message' as const, id: 'a1', turnId: 't2' },
      ],
    }
    const rows = projectThread(state).messages
    // No user row: nobody sent the turn.
    expect(rows.map((row) => row.role)).toEqual(['assistant'])
    const row = projectThread(state).byId.get('a1')!
    expect(row.content.parts?.map((part) => `${part.type}:${part.id}`)).toEqual([
      'notice:notice:m1',
      'text:a1',
    ])
    expect(row.content.runtime?.unprompted).toBeUndefined()
    // A background turn without a move still says it resumed after background work.
    const background = projectThread({ ...state, notices: [], order: [] }).byId.get('a1')!
    expect(background.content.runtime?.unprompted).toBe(true)
  })

  it('offers a failure its action only on the newest turn', () => {
    const failure = { reason: 'overloaded' as const, message: 'Busy', action: 'retry' as const }
    const state = {
      ...base,
      turns: [
        { turnId: 't1', threadId: THREAD.threadId, state: 'failed' as const, failure },
        { turnId: 't2', threadId: THREAD.threadId, state: 'failed' as const, failure },
      ],
      messages: [userMessage('t1'), userMessage('t2')],
    }
    const projection = projectThread(state)
    expect(projection.byId.get('turn:t1:assistant')!.content.parts?.at(-1)).toMatchObject({
      type: 'failure',
      actionable: false,
      // Its prompt is there: it says to retry, not to send the message again.
      resendable: true,
    })
    expect(projection.byId.get('turn:t2:assistant')!.content.parts?.at(-1)).toMatchObject({
      type: 'failure',
      actionable: true,
      failure,
    })
  })
})

describe('rendering notices and failures', () => {
  const recovery = (patch: Partial<TurnRecoveryValue> = {}): TurnRecoveryValue => ({
    retry: vi.fn(async () => undefined),
    compact: vi.fn(async () => undefined),
    providerName: 'Claude',
    busy: false,
    ...patch,
  })
  const markup = (parts: Parameters<typeof MessageParts>[0]['parts'], value = recovery()) =>
    renderToStaticMarkup(
      <TurnRecoveryContext.Provider value={value}>
        <MessageParts parts={parts} />
      </TurnRecoveryContext.Provider>,
    )

  it('renders a notice as one line and a policy explanation behind a disclosure', () => {
    const html = markup([
      {
        type: 'notice',
        id: 'notice:n1',
        notice: { noticeId: 'n1', turnId: 't1', kind: 'warning', message: 'Settings ignored' },
      },
      {
        type: 'notice',
        id: 'notice:n2',
        notice: {
          noticeId: 'n2',
          turnId: 't1',
          kind: 'refusal',
          message: 'Declined',
          detail: 'Explained here',
        },
      },
    ])
    expect(html).toContain('Settings ignored')
    expect(html).toContain('<details')
    // Mounted when opened, as a tool row's body is.
    expect(html).not.toContain('Explained here')
  })

  it("shows the provider's explanation quietly under our own words", () => {
    const failure = {
      reason: 'provider_error' as const,
      message: 'The provider failed to complete the turn.',
      detail: 'There is an issue with the selected model. Run /model to pick a different model.',
    }
    expect(describeFailure(failure).detail).toBe(failure.detail)
    const html = markup([failurePart('t1', failure, true)])
    expect(html.indexOf('The provider failed to complete the turn.')).toBeLessThan(
      html.indexOf('Run /model to pick a different model.'),
    )
    // Kept when Retry is withheld for want of a prompt, too.
    expect(
      describeFailure(
        { ...failure, reason: 'overloaded', action: 'retry' },
        undefined,
        undefined,
        false,
      ).detail,
    ).toBe(failure.detail)
  })

  it('renders a failure with its guidance and button, and no button when not actionable', () => {
    const failure = {
      reason: 'authentication_required' as const,
      message: 'Sign in needed',
      action: 'sign_in' as const,
    }
    const html = markup([failurePart('t1', failure, true)])
    expect(html).toContain('Sign in needed')
    expect(html).toContain('Sign in to Claude on the machine running this environment')
    expect(html).toContain('>Retry</button>')
    expect(markup([failurePart('t1', failure, false)])).not.toContain('<button')
    // Nothing loaded to resend: guidance, never a dead button.
    const unsendable = markup([failurePart('t1', failure, true, false)])
    expect(unsendable).not.toContain('<button')
    expect(unsendable).toContain('then send your message again')
    // Compacting needs no prompt.
    expect(
      markup([
        failurePart(
          't1',
          { reason: 'context_window_exceeded', message: 'Long', action: 'compact' },
          true,
          false,
        ),
      ]),
    ).toContain('>Compact</button>')
    // A host with no way to retry shows the guidance alone, never a dead button.
    expect(
      markup([failurePart('t1', failure, true)], recovery({ retry: undefined })),
    ).not.toContain('<button')
  })
})

describe('the moved marker', () => {
  const move = { workspaceId: 'w2', name: 'my-app', path: '/home/me/my-app' }
  const marker = {
    type: 'notice',
    id: 'notice:m1',
    notice: { noticeId: 'm1', turnId: 't1', kind: 'info', message: 'Moved', move },
  }
  const read = {
    type: 'tool',
    id: 'r1',
    tool: 'Read File',
    kind: 'read',
    callID: 'r1',
    state: { status: 'completed', input: { path: 'a.ts' }, output: 'a' },
  }
  const answer = { type: 'text', id: 'a1', text: 'In my-app now.' }

  it('renders as a divider naming the project and its folder', () => {
    const html = renderToStaticMarkup(<MessageParts parts={[marker] as never} />)
    expect(html).toContain('data-notice-kind="moved"')
    expect(html).toContain('my-app')
    expect(html).toContain('/home/me/my-app')
    expect(html).toContain('resumed here')
  })

  it('heads the settled turn above its folded work and its answer', () => {
    const html = renderToStaticMarkup(
      <AssistantMessage
        content="In my-app now."
        isFinal
        parts={[marker, read, answer] as never}
        runtime={{ startedAt: 0, completedAt: 30_000 }}
      />,
    )
    expect(html.indexOf('data-notice-kind="moved"')).toBeGreaterThan(-1)
    expect(html.indexOf('data-notice-kind="moved"')).toBeLessThan(html.indexOf('Worked for 30s'))
    expect(html.indexOf('Worked for 30s')).toBeLessThan(html.indexOf('In my-app now.'))
    expect(html).not.toContain(UNPROMPTED_TURN_LABEL)
  })
})

describe('recovering from a failed turn in the app', () => {
  let container: HTMLDivElement
  let root: Root
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }))
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(async () => {
    await act(() => root.unmount())
    container.remove()
    globalThis.localStorage?.clear()
    vi.unstubAllGlobals()
  })
  const render = (node: ReactNode) => act(() => root.render(node))
  const settle = async (client: MockEnvironmentClient) => {
    for (let round = 0; round < 6; round += 1) {
      await act(() => client.settle())
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
    }
  }
  const buttonWithText = (text: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (node) => node.textContent === text,
    )
  const start = async (text: string) => {
    const client = createMockEnvironmentClient({ seed: SEED, respond: () => null })
    await render(<MockEnvironmentApp client={client} />)
    const { turn } = await act(() => client.commands.sendTurn({ ...THREAD, text }))
    await settle(client)
    return { client, target: { ...THREAD, turnId: turn.turnId } }
  }

  it('shows a retry while it happens and drops it once the reply streams', async () => {
    const { client, target } = await start('long task')
    await act(() =>
      client.notice(target, {
        kind: 'retrying',
        message: 'Retrying',
        retry: { attempt: 2, maxAttempts: 10, cause: 'overloaded' },
      }),
    )
    expect(container.textContent).toContain('attempt 2 of 10')
    await act(() => {
      client.streamAssistantText(target, 'Back on track', 'assistant-1')
    })
    expect(container.textContent).toContain('Back on track')
    expect(container.textContent).not.toContain('attempt 2 of 10')
  })

  it('retries the failed prompt as a new turn', async () => {
    const { client, target } = await start('build the thing')
    await act(() =>
      client.failTurn(target, 'overloaded', 'The provider is overloaded right now.', {
        action: 'retry',
      }),
    )
    expect(container.textContent).toContain('The provider is overloaded right now.')
    // A second click before the first has re-rendered must not send twice.
    await act(async () => {
      buttonWithText('Retry')!.click()
      buttonWithText('Retry')!.click()
    })
    await settle(client)
    const sends = client.calls.filter((call) => call.command === 'sendTurn')
    expect(sends).toHaveLength(2)
    expect(sends.at(-1)?.input).toMatchObject({ ...THREAD, text: 'build the thing' })
  })

  it('offers no Retry for a turn with no prompt to send, and says what to do', async () => {
    const client = createMockEnvironmentClient({ seed: SEED, respond: () => null })
    await render(<MockEnvironmentApp client={client} />)
    await settle(client)
    // A turn the provider began by itself: nobody sent a prompt.
    await act(() =>
      client.emit({
        type: 'event',
        name: 'turn.started',
        eventId: 'background-start',
        timestamp: '2026-10-09T10:00:00.000Z',
        scope: {
          type: 'thread',
          environmentId: client.getState().environment!.environmentId,
          ...THREAD,
        },
        payload: {
          turn: {
            turnId: 'background-1',
            threadId: THREAD.threadId,
            state: 'running',
            startedAt: '2026-10-09T10:00:00.000Z',
            origin: 'background',
          },
        },
      }),
    )
    await act(() =>
      client.failTurn({ ...THREAD, turnId: 'background-1' }, 'overloaded', 'Overloaded.', {
        action: 'retry',
      }),
    )
    expect(container.textContent).toContain('Overloaded.')
    expect(container.textContent).toContain('Send your message again to retry.')
    expect(buttonWithText('Retry')).toBeUndefined()
  })

  it('frees recovery and the composer when a turn fails before it is ever shown running', async () => {
    // The provider fails the turn in the same tick the environment starts it,
    // so no render ever sees it running.
    const client: MockEnvironmentClient = createMockEnvironmentClient({
      seed: SEED,
      respond: (turn) => {
        client.failTurn(turn, 'overloaded', 'Overloaded.', { action: 'retry' })
        return null
      },
    })
    await render(<MockEnvironmentApp client={client} />)
    await settle(client)
    const textarea = container.querySelector('textarea')!
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(() => {
      setter.call(textarea, 'quick fail')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click(),
    )
    await settle(client)

    expect(container.textContent).toContain('Overloaded.')
    expect(container.querySelector('button[aria-label="Stop"]')).toBeNull()
    expect(buttonWithText('Retry')?.disabled).toBe(false)
    await act(() => buttonWithText('Retry')!.click())
    await settle(client)
    const texts = client.calls
      .filter((call) => call.command === 'sendTurn')
      .map((call) => (call.input as { text: string }).text)
    expect(texts).toEqual(['quick fail', 'quick fail'])
  })

  it('holds recovery while a message from the composer is still being sent', async () => {
    const client = createMockEnvironmentClient({
      seed: failedSeed,
      respond: () => null,
      // Long enough that a loaded test run cannot finish the send before the check.
      latencyMs: 400,
    })
    await render(<MockEnvironmentApp client={client} />)
    await settle(client)
    expect(buttonWithText('Retry')?.disabled).toBe(false)

    const textarea = container.querySelector('textarea')!
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(() => {
      setter.call(textarea, 'something else')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click(),
    )
    // The send has not reached the environment yet: Retry must wait for it.
    expect(buttonWithText('Retry')?.disabled).toBe(true)
    const held = buttonWithText('Retry')
    if (held) await act(() => held.click())
    await settle(client)
    const texts = client.calls
      .filter((call) => call.command === 'sendTurn')
      .map((call) => (call.input as { text: string }).text)
    expect(texts).toEqual(['something else'])
  })

  it('holds recovery until the environment can be reached', async () => {
    const client = createMockEnvironmentClient({ seed: failedSeed, respond: () => null })
    await render(<MockEnvironmentApp client={client} />)
    await settle(client)
    await act(() => client.setConnection({ phase: 'reconnecting' }))
    expect(buttonWithText('Retry')?.disabled).toBe(true)
    await act(() => client.setConnection({ phase: 'connected' }))
    expect(buttonWithText('Retry')?.disabled).toBe(false)
  })

  it('retries a prompt with its image after a reload from the cache', async () => {
    const artifact = {
      type: 'artifact' as const,
      artifactId: 'artifact-1',
      mimeType: 'image/png',
      name: 'screenshot.png',
      sizeBytes: 3,
    }
    const session = failedSeed.sessions![0]!
    const seed: MockSeed = {
      ...failedSeed,
      sessions: [
        {
          ...session,
          messages: session.messages!.map((message) => ({
            ...message,
            content: [...message.content, artifact],
          })),
        },
      ],
    }
    const before = createMockEnvironmentClient({ seed, respond: () => null })
    const restored = cacheState(before.getState())
    before.dispose()
    const client = createMockEnvironmentClient({ seed, restored, respond: () => null })
    await render(<MockEnvironmentApp client={client} />)
    await settle(client)
    // A restored page has no connection yet, and offers nothing until it does.
    expect(buttonWithText('Retry')?.disabled).toBe(true)
    await act(() => client.setConnection({ phase: 'connected' }))
    await act(() => buttonWithText('Retry')!.click())
    await settle(client)
    expect(client.calls.filter((call) => call.command === 'sendTurn').at(-1)?.input).toMatchObject({
      ...THREAD,
      text: 'first try',
      artifactIds: ['artifact-1'],
    })
  })

  it('holds recovery while the chat is catching up: the failure may be out of date', async () => {
    const client = createMockEnvironmentClient({ seed: failedSeed, respond: () => null })
    await render(<MockEnvironmentApp client={client} />)
    await settle(client)
    expect(buttonWithText('Retry')?.disabled).toBe(false)
    await act(() => client.setCatchingUp(THREAD.threadId, true))
    expect(buttonWithText('Retry')?.disabled).toBe(true)
  })

  it('compacts the conversation when it no longer fits', async () => {
    const { client, target } = await start('keep going')
    await act(() =>
      client.failTurn(target, 'context_window_exceeded', 'Too long.', { action: 'compact' }),
    )
    await act(() => buttonWithText('Compact')!.click())
    await settle(client)
    expect(client.calls.filter((call) => call.command === 'sendTurn').at(-1)?.input).toMatchObject({
      text: '/compact',
    })
  })
})
