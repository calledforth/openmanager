import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import { SessionUnknownError } from '../../core/errors.js'
import type { BackendEvent } from '../../backends/Backend.js'
import { InteractionBroker } from '../../core/InteractionBroker.js'
import { PermissionBroker } from '../../core/PermissionBroker.js'
import { claude } from '../../providers/claude.js'
import type { RuntimeTimeouts } from '../constants.js'
import type { SessionRuntimeExit } from '../lifecycle.js'
import type { SessionRuntimeSpec } from '../SessionRuntime.js'
import { ClaudeMessageTranslator } from './ClaudeMessageTranslator.js'
import { ClaudeSessionRuntime } from './ClaudeSessionRuntime.js'
import { FakeClaudeSdk } from './test-sdk.js'

const SPEC = {
  threadId: 'thread-1',
  workspaceId: 'workspace-1',
  cwd: 'C:/workspace',
  providerId: 'claude',
} satisfies SessionRuntimeSpec

/** Mirrors how `AgentRuntime` wires the two app-wide brokers, so settlement
 * events land in the same stream the runtime's own events do — the same shape
 * `AcpSessionRuntime.test.ts` builds for the ACP transport. */
/** A mode that still asks: sessions start in bypass, which never does. */
const ASKING: Partial<SessionRuntimeSpec> = { desiredConfig: { modeId: 'acceptEdits' } }

function build(spec: Partial<SessionRuntimeSpec> = {}, timeouts?: Partial<RuntimeTimeouts>) {
  const events: BackendEvent[] = []
  const permissions = new PermissionBroker((settlement) =>
    events.push({
      threadId: settlement.threadId,
      workspaceId: settlement.workspaceId,
      sessionId: settlement.sessionId,
      ...(settlement.subtaskId ? { subtaskId: settlement.subtaskId } : {}),
      category: 'permission',
      event: 'permission_resolved',
      data: { requestId: settlement.requestId, outcome: settlement.outcome },
    } as BackendEvent),
  )
  const interactions = new InteractionBroker((settlement) =>
    events.push({
      threadId: settlement.threadId,
      workspaceId: settlement.workspaceId,
      sessionId: settlement.sessionId,
      ...(settlement.subtaskId ? { subtaskId: settlement.subtaskId } : {}),
      category: 'extension',
      event: 'extension_resolved',
      data: { requestId: settlement.requestId, method: settlement.method },
    } as BackendEvent),
  )
  const sdk = new FakeClaudeSdk()
  /** Transcript files by session id, as `findTranscript` finds them on disk. */
  const transcripts = new Map<string, string>()
  const log = vi.fn()
  const runtime = new ClaudeSessionRuntime(
    { ...SPEC, ...spec },
    {
      config: claude,
      host: { log, onSessionTitle: vi.fn() },
      permissions,
      interactions,
      sdk,
      // The resolver stats a real file, and the runtime must not care which:
      // pointing the override at this test's own node binary exercises the
      // real resolution path without requiring Claude Code to be installed.
      env: { CLAUDE_CODE_BIN: process.execPath },
      findTranscript: async (sessionId) => transcripts.get(sessionId),
      ...(timeouts ? { timeouts } : {}),
    },
  )
  const exits: SessionRuntimeExit[] = []
  runtime.onExit((exit) => exits.push(exit))
  runtime.events((event) => events.push(event))
  return { runtime, events, sdk, exits, log, permissions, interactions, transcripts }
}

const names = (events: BackendEvent[]): string[] => events.map((event) => event.event)
const logged = (log: ReturnType<typeof vi.fn>, fragment: string): boolean =>
  log.mock.calls.some(([entry]) => String(entry?.message ?? '').includes(fragment))

describe('ClaudeSessionRuntime startup', () => {
  it('creates a fresh session under an id it generated itself', async () => {
    const { runtime, events, sdk } = build()
    const result = await runtime.start()

    expect(result.state).toBe('created')
    // Pre-generated and handed to the SDK, never read back off a response, so
    // the caller can persist it before the process even exists.
    expect(sdk.last.options.sessionId).toBe(result.sessionId)
    expect(sdk.last.options.resume).toBeUndefined()
    expect(runtime.sessionId).toBe(result.sessionId)
    expect(runtime.phase).toBe('ready')
    // Exactly this order, exactly once: anything announcing the session before
    // initialization succeeded would persist a resumable id for a launch that
    // failed.
    expect(names(events)).toEqual(['process_spawned', 'initialized', 'session_created'])
  })

  it('resumes a transcript the CLI still has', async () => {
    const { runtime, events, sdk } = build({ sessionId: 'previous-session' })
    sdk.knows('previous-session')
    const result = await runtime.start()

    expect(result).toMatchObject({ sessionId: 'previous-session', state: 'loaded' })
    // Never both: the SDK rejects a query carrying `sessionId` and `resume`.
    expect(sdk.last.options.resume).toBe('previous-session')
    expect(sdk.last.options.sessionId).toBeUndefined()
    expect(names(events)).toEqual(['process_spawned', 'initialized', 'session_loaded'])
  })

  it('resumes a transcript filed under the folder the session moved from by its path', async () => {
    // `move_session` points the session at another folder; the CLI kept the
    // transcript under the project it started in. Not every CLI finds it by
    // id from the new folder, but every one resumes from the file's path.
    const { runtime, events, sdk, transcripts } = build({ sessionId: 'moved-session' })
    sdk.knows('moved-session', '/somewhere/else')
    transcripts.set('moved-session', '/home/u/.claude/projects/-somewhere-else/moved-session.jsonl')
    const result = await runtime.start()

    expect(result).toMatchObject({ sessionId: 'moved-session', state: 'loaded' })
    expect(sdk.last.options.resume).toBe(
      '/home/u/.claude/projects/-somewhere-else/moved-session.jsonl',
    )
    expect(sdk.last.options.sessionId).toBeUndefined()
    // Its own folder first, then every project.
    expect(sdk.sessionInfoDirs).toEqual([sdk.last.options.cwd, undefined])
    expect(names(events)).toContain('session_loaded')
  })

  it('resumes a moved session by id when its transcript file cannot be found', async () => {
    const { runtime, sdk } = build({ sessionId: 'moved-session' })
    sdk.knows('moved-session', '/somewhere/else')
    const result = await runtime.start()

    expect(result).toMatchObject({ sessionId: 'moved-session', state: 'loaded' })
    expect(sdk.last.options.resume).toBe('moved-session')
  })

  it('resumes a session in its own folder by id', async () => {
    const { runtime, sdk, transcripts } = build({ sessionId: 'home-session' })
    sdk.knows('home-session')
    transcripts.set('home-session', '/home/u/.claude/projects/-x/home-session.jsonl')
    await runtime.start()

    expect(sdk.last.options.resume).toBe('home-session')
    expect(sdk.sessionInfoDirs).toEqual([sdk.last.options.cwd])
  })

  it('falls back to a fresh session when the transcript is genuinely gone', async () => {
    // `getSessionInfo` answers undefined, which is the one resume failure that
    // may be replaced silently — there was nothing to lose.
    const { runtime, events, sdk } = build({ sessionId: 'forgotten-session' })
    const result = await runtime.start()

    expect(result.state).toBe('created')
    expect(result.sessionId).not.toBe('forgotten-session')
    expect(sdk.last.options.resume).toBeUndefined()
    expect(names(events)).toContain('session_created')
    expect(names(events)).not.toContain('session_loaded')
  })

  it('creates nothing in place of a transcript that must be loaded', async () => {
    const { runtime, events } = build({ sessionId: 'forgotten-session', load: 'require' })
    await expect(runtime.start()).rejects.toBeInstanceOf(SessionUnknownError)
    expect(names(events)).not.toContain('session_created')
  })

  it('emits nothing about a session that failed to initialize', async () => {
    const { runtime, events, sdk, exits } = build()
    sdk.prepare = (query) => {
      query.initializeError = new Error('Invalid API key')
    }

    await expect(runtime.start()).rejects.toThrow(/Invalid API key/)
    // The whole point of the ordering. A `session_created` here would be
    // persisted as the thread's durable externalId, and every later start
    // would try to resume a transcript Claude never wrote.
    expect(names(events)).not.toContain('session_created')
    expect(names(events)).not.toContain('initialized')
    expect(runtime.phase).toBe('exited')
    expect(exits).toHaveLength(1)
    expect(exits[0]?.reason).toBe('start_failed')
  })

  it('refuses to start when the CLI is not installed', async () => {
    const events: BackendEvent[] = []
    const runtime = new ClaudeSessionRuntime(SPEC, {
      config: claude,
      host: { log: vi.fn(), onSessionTitle: vi.fn() },
      permissions: new PermissionBroker(() => undefined),
      interactions: new InteractionBroker(() => undefined),
      sdk: new FakeClaudeSdk(),
      env: { CLAUDE_CODE_BIN: 'C:/nowhere/claude.exe' },
    })
    runtime.events((event) => events.push(event))

    // An install failure, never `auth_required`: there is nothing to sign in
    // to when the binary is not there.
    await expect(runtime.start()).rejects.toThrow(/CLAUDE_CODE_BIN/)
    expect(names(events)).not.toContain('auth_required')
    expect(names(events)).not.toContain('process_spawned')
  })
})

describe('ClaudeSessionRuntime session id capture', () => {
  it('ignores the transient ids on hook frames', async () => {
    const { runtime, sdk } = build()
    await runtime.start()
    const durable = runtime.sessionId

    for (const subtype of ['hook_started', 'hook_progress', 'hook_response'])
      sdk.last.emitSystem(subtype, 'hook-scoped-id')
    // Give the pump a turn of the loop to have consumed them.
    await Promise.resolve()
    await Promise.resolve()

    // Adopting one of these persists it as the thread's externalId, and the
    // next launch resumes a transcript that never existed.
    expect(runtime.sessionId).toBe(durable)
  })

  it('adopts a durable id the CLI reports on any other frame', async () => {
    const { runtime, sdk } = build()
    await runtime.start()

    sdk.last.emitAssistant('hello', 'reassigned-session')
    await vi.waitFor(() => expect(runtime.sessionId).toBe('reassigned-session'))
  })
})

describe('ClaudeSessionRuntime turns', () => {
  it('binds a turn to the top-level result that ends it', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()

    let settled = false
    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } }).then(() => {
      settled = true
    })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))

    sdk.last.emitText('hel')
    sdk.last.emitText('lo')
    // A subagent's result terminates its inner loop, not the user's turn.
    sdk.last.emitResult({ parentToolUseId: 'toolu_child' })
    await vi.waitFor(() => expect(names(events)).toContain('agent_message_chunk'))
    expect(settled).toBe(false)
    expect(names(events)).not.toContain('prompt_completed')

    sdk.last.emitResult()
    await turn
    expect(settled).toBe(true)
    expect(names(events).filter((name) => name === 'prompt_completed')).toHaveLength(1)
    expect(
      events
        .filter((event) => event.event === 'agent_message_chunk')
        .map((event) => (event.data as { content: { text: string } }).content.text),
    ).toEqual(['hel', 'lo'])
  })

  it('runs many turns on one query', async () => {
    const { runtime, sdk } = build()
    await runtime.start()

    for (const text of ['first', 'second']) {
      const turn = runtime.prompt({ prompt: { text, blocks: [] } })
      await vi.waitFor(() => expect(sdk.last.prompts.at(-1)?.message.content).toBe(text))
      sdk.last.emitResult()
      await turn
    }
    // One process, one query, two turns — the whole reason the input stream
    // stays open between prompts.
    expect(sdk.queries).toHaveLength(1)
  })

  it('drops a result that no turn is waiting for', async () => {
    const { runtime, events, sdk, log } = build()
    await runtime.start()

    // A late frame from an already-settled turn. Guessing which turn it
    // belonged to would resolve somebody else's prompt, so it is logged and
    // dropped — and it must not announce a `prompt_completed` either.
    sdk.last.emitResult()
    await vi.waitFor(() => expect(logged(log, 'no turn awaiting it')).toBe(true))
    expect(names(events)).not.toContain('prompt_completed')

    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    let settled = false
    void turn.then(() => {
      settled = true
    })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    expect(settled).toBe(false)

    sdk.last.emitResult()
    await turn
    expect(names(events)).toContain('prompt_completed')
  })

  it('rejects the active turn when the output pump dies', async () => {
    const { runtime, sdk, exits } = build()
    await runtime.start()

    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    sdk.last.crash(new Error('CLI died'))

    await expect(turn).rejects.toThrow(/CLI died/)
    // Both, not either: a rejected turn with no exit leaves a dead runtime in
    // the registry, and an exit with a pending turn wedges promptQueues.
    await vi.waitFor(() => expect(exits).toHaveLength(1))
    expect(runtime.phase).toBe('exited')
  })

  it('survives a message type it has never seen', async () => {
    const { runtime, sdk } = build()
    await runtime.start()

    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    // The union has 38 members today and grows in point releases; throwing on
    // one would turn a new informational banner into a dead session.
    sdk.last.emitUnknown('some_future_message')
    sdk.last.emitSystem('a_future_subtype', runtime.sessionId ?? '')
    sdk.last.emitResult()

    await turn
    expect(runtime.phase).toBe('ready')
  })
})

/** Terminal results used to be reported as successes.
 *
 * `completeTurn` accepted every result the state machine matched and emitted an
 * ordinary `prompt_completed` for it, never reading the `isError`/`errorText`
 * the translator had already worked out. `error_during_execution`, max-turns,
 * budget and structured-output exhaustion therefore settled the turn cleanly:
 * the job worker recorded the job as completed and the user was shown nothing
 * at all. */
describe('ClaudeSessionRuntime turn failure', () => {
  it('fails the turn and reports the error when the result is terminal', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()
    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    void turn.catch(() => undefined)
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))

    sdk.last.emitResult({
      subtype: 'error_during_execution',
      stopReason: null,
      errors: ['the model gave up'],
    })

    await expect(turn).rejects.toThrow('the model gave up')
    const failure = events.find((event) => event.event === 'runtime_error')
    expect(failure?.data).toMatchObject({ kind: 'provider', message: 'the model gave up' })
    // Never both: each is terminal downstream, so a failure that also announced
    // completion would finalize the turn twice.
    expect(names(events)).not.toContain('prompt_completed')
    // And the runtime is still usable — a failed turn is not a dead process.
    expect(runtime.phase).toBe('ready')
  })

  it('carries a typed problem on the terminal error, never the synthetic text', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()
    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    void turn.catch(() => undefined)
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))

    sdk.last.emit({
      type: 'assistant',
      message: {
        id: 'msg-error',
        model: '<synthetic>',
        content: [{ type: 'text', text: 'Prompt is too long' }],
      },
      parent_tool_use_id: null,
      error: 'invalid_request',
      uuid: crypto.randomUUID(),
      session_id: runtime.sessionId ?? '',
    } as unknown as SDKMessage)
    sdk.last.emitResult({
      subtype: 'error_during_execution',
      stopReason: null,
      terminalReason: 'prompt_too_long',
    })

    await expect(turn).rejects.toThrow()
    expect(names(events)).not.toContain('agent_message_chunk')
    expect(events.find((event) => event.event === 'runtime_error')?.data).toMatchObject({
      problem: { code: 'context_window_exceeded', action: 'compact' },
    })
  })

  it("logs Claude Code's own words for a failure and starts each turn clean", async () => {
    const beginTurn = vi.spyOn(ClaudeMessageTranslator.prototype, 'beginTurn')
    const { runtime, sdk, log } = build()
    await runtime.start()
    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    void turn.catch(() => undefined)
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    // Dispatching the turn is what clears the last turn's flags, since a
    // result nobody waited for is dropped before the translator sees it.
    expect(beginTurn).toHaveBeenCalledTimes(1)

    sdk.last.emitResult({ subtype: 'error_during_execution', stopReason: null, errors: ['boom'] })
    await expect(turn).rejects.toThrow('boom')
    expect(
      log.mock.calls.some(
        ([entry]) =>
          String(entry?.message).includes('ended the turn with an error') &&
          (entry?.data as { error?: string } | undefined)?.error === 'boom',
      ),
    ).toBe(true)
    beginTurn.mockRestore()
  })

  it('reports max-turns exhaustion under its subtype when there is no message', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()
    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    void turn.catch(() => undefined)
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))

    sdk.last.emitResult({ subtype: 'error_max_turns', stopReason: null })

    await expect(turn).rejects.toThrow('error_max_turns')
    expect(events.find((event) => event.event === 'runtime_error')?.data).toMatchObject({
      message: 'error_max_turns',
    })
  })

  it('treats an aborted result as an interrupt, not a failure', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()
    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))

    // What `query.interrupt()` produces: an error subtype, distinguished from a
    // real failure only by `terminal_reason`. Reporting this as a failure would
    // fail every job the user stopped on purpose.
    sdk.last.emitResult({
      subtype: 'error_during_execution',
      stopReason: null,
      terminalReason: 'aborted_streaming',
      errors: ['aborted'],
    })

    await expect(turn).resolves.toBeUndefined()
    expect(names(events)).toContain('prompt_completed')
    expect(names(events)).not.toContain('runtime_error')
  })
})

describe('ClaudeSessionRuntime cancel', () => {
  it('interrupts and lets the turn settle on its own result', async () => {
    const { runtime, sdk } = build({}, { interruptGraceMs: 5_000 })
    await runtime.start()

    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    const cancelled = runtime.cancel()
    await vi.waitFor(() => expect(sdk.last.interrupts).toBe(1))
    sdk.last.emitResult({ stopReason: 'abort' })

    await turn
    await cancelled
    expect(runtime.phase).toBe('ready')
  })

  it('replaces the runtime when the interrupted turn never ends', async () => {
    // The watchdog. Without it a lost result wedges `AgentRuntime.promptQueues`
    // forever, and `SessionReaper` will not rescue it — it skips threads with
    // an active turn, which is exactly what this is.
    const { runtime, sdk, exits } = build({}, { interruptGraceMs: 10 })
    await runtime.start()

    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    void turn.catch(() => undefined)
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))

    await runtime.cancel()

    await expect(turn).rejects.toThrow()
    expect(exits).toHaveLength(1)
    expect(exits[0]?.reason).toBe('restart')
    expect(runtime.phase).toBe('exited')
  })
})

/** The prompt/exit race.
 *
 * `prompt()` used to trust `ready()`'s memoised session id and push straight
 * into the input queue. Both memos survive the process dying, and
 * `performExit` closes the queue BEFORE it looks for a turn to fail — so an
 * exit landing in that window left nothing to fail, the queue silently dropped
 * the message, and the turn `prompt()` had just opened could never settle.
 * `AgentRuntime.promptQueues` then held that thread forever, and `SessionReaper`
 * would not rescue it: it skips threads with an active turn, which is exactly
 * what a wedged one looks like. */
describe('ClaudeSessionRuntime prompt liveness', () => {
  it('refuses a prompt on a runtime that has already exited', async () => {
    const { runtime, sdk } = build()
    await runtime.start()
    await runtime.stop({ reason: 'reaped' })

    await expect(runtime.prompt({ prompt: { text: 'hi', blocks: [] } })).rejects.toThrow(
      /has stopped/,
    )
    // Nothing was handed to a dead process, and no turn was opened for it.
    expect(sdk.last.prompts).toHaveLength(0)
  })

  it('fails the prompt rather than opening a turn nothing can settle', async () => {
    const { runtime, sdk, events } = build()
    await runtime.start()
    // The exit lands between `ready()` answering and the message being pushed,
    // which is the whole window. Closing the queue underneath the runtime
    // reproduces it exactly: `performExit` does this first.
    ;(runtime as unknown as { input: { close: () => void } }).input.close()

    await expect(runtime.prompt({ prompt: { text: 'hi', blocks: [] } })).rejects.toThrow(
      /unavailable|closed/,
    )
    expect(sdk.last.prompts).toHaveLength(0)
    // The turn must not be left dispatched — a second prompt has to be possible.
    expect(names(events)).not.toContain('prompt_started')
  })

  it('does not resurrect a runtime that exited while it was starting', async () => {
    const { runtime, sdk, log } = build({ sessionId: 'previous-session' })
    sdk.knows('previous-session')
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const resolvable = sdk.getSessionInfo.bind(sdk)
    sdk.getSessionInfo = async (sessionId: string) => {
      await gate
      return resolvable(sessionId)
    }

    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    void turn.catch(() => undefined)
    const stopped = runtime.stop({ reason: 'reaped' })
    release()

    await expect(turn).rejects.toThrow()
    await stopped
    // Not 'ready': the handshake succeeding after the exit settled does not
    // make the runtime usable again, and saying it does hands the next caller
    // a closed input queue.
    expect(runtime.phase).toBe('exited')
    // And the process the late bootstrap spawned is not left running with
    // nobody holding a handle on it.
    await vi.waitFor(() => expect(sdk.last.closed).toBe(true))
    expect(logged(log, 'finished starting after its runtime exited')).toBe(true)
  })
})

describe('ClaudeSessionRuntime exit', () => {
  it('settles once however many paths reach it', async () => {
    const { runtime, events, sdk, exits } = build()
    await runtime.start()

    const [first, second] = await Promise.all([
      runtime.stop({ reason: 'reaped' }),
      runtime.stop({ reason: 'disposed' }),
    ])
    sdk.last.endStream()
    sdk.last.crash(new Error('too late'))
    await runtime.stop({ reason: 'evicted' })

    expect(first).toBe(second)
    // `SessionRuntimeRegistryImpl` removes its entry only from `onExit`, so a
    // second firing would drop a runtime somebody else is still holding.
    expect(exits).toHaveLength(1)
    expect(exits[0]?.reason).toBe('reaped')
    expect(names(events).filter((name) => name === 'process_exited')).toHaveLength(1)
    expect(await runtime.exited).toBe(first)
  })

  it('closes the query and the input stream on the way out', async () => {
    const { runtime, sdk } = build()
    await runtime.start()
    const query = sdk.last

    await runtime.stop({ reason: 'disposed' })

    expect(query.closed).toBe(true)
    // `close()` is fire-and-forget; `return()` is the only handle we have on
    // the SDK's own (bounded) wait for the child to die.
    expect(query.returned).toBe(true)
  })

  it('reports an exit it could not observe as unknown', async () => {
    const { runtime, exits } = build()
    await runtime.start()
    await runtime.stop({ reason: 'disposed' })

    // The SDK surfaces no exit code and no signal. Reporting `exitCode: 0`
    // would make every crash look clean.
    expect(exits[0]).toMatchObject({ exitCode: null, signal: null, forced: false, expected: true })
  })

  it('refuses to restart once it has exited', async () => {
    const { runtime } = build()
    await runtime.start()
    await runtime.stop({ reason: 'reaped' })
    await expect(runtime.start()).rejects.toThrow(/has stopped/)
  })
})

describe('ClaudeSessionRuntime config', () => {
  it('applies model then mode and reports only what landed', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()

    await runtime.applyDesiredConfig({ modelId: 'opus', modeId: 'accept-edits' })

    expect(sdk.last.models).toEqual(['opus'])
    expect(sdk.last.modes).toEqual(['acceptEdits'])
    expect(runtime.applied?.source).toBe('write_through')
    expect(runtime.applied?.options.get('model')?.currentValue).toBe('opus')
    expect(runtime.applied?.options.get('mode')?.currentValue).toBe('accept-edits')
    expect(names(events)).toContain('current_model_update')
    expect(names(events)).toContain('current_mode_update')
  })

  it('skips a write for a value it has already applied', async () => {
    const { runtime, sdk } = build()
    await runtime.start()
    await runtime.applyDesiredConfig({ modelId: 'opus' })
    await runtime.applyDesiredConfig({ modelId: 'opus' })

    expect(sdk.last.models).toEqual(['opus'])
  })

  it('starts warm when the launch already carried the selection', async () => {
    const { runtime, sdk } = build({ desiredConfig: { modelId: 'sonnet', modeId: 'acceptEdits' } })
    await runtime.start()

    // Sent as launch options, not as two control requests after the fact: the
    // first turn can start before a post-hoc setModel would have landed.
    expect(sdk.last.options.model).toBe('sonnet')
    expect(sdk.last.options.permissionMode).toBe('acceptEdits')
    await runtime.applyDesiredConfig({ modelId: 'sonnet', modeId: 'acceptEdits' })
    expect(sdk.last.models).toEqual([])
    expect(sdk.last.modes).toEqual([])
  })

  it('refuses a permission mode Claude Code does not have', async () => {
    const { runtime } = build()
    await runtime.start()
    await expect(runtime.setMode('warp-speed')).rejects.toThrow(/access mode/)
  })

  it('refuses dontAsk, which no access level means', async () => {
    const { runtime } = build()
    await runtime.start()
    await expect(runtime.setMode('dontAsk')).rejects.toThrow(/access mode/)
  })

  it('takes the ids it offered before the levels were shared', async () => {
    const { runtime, sdk } = build()
    await runtime.start()
    await runtime.setMode('acceptEdits')
    await runtime.setMode('bypassPermissions')
    expect(sdk.last.modes).toEqual(['acceptEdits', 'bypassPermissions'])
  })

  it('throws a typed error behind the capabilities it does not have', async () => {
    const { runtime } = build()
    await runtime.start()

    await expect(runtime.listSessions()).rejects.toMatchObject({
      name: 'CapabilityMissingError',
      capability: 'canListSessions',
    })
    // `setConfigOption` is no longer behind a missing capability — it now
    // writes effort, fast mode and output style through the flag-settings
    // layer. An unknown id is still refused, just as a plain error rather than
    // a capability one.
    await expect(runtime.setConfigOption('nonsense', 'high')).rejects.toThrow(
      /no "nonsense" config option/,
    )
    expect(runtime.listSessionsAdvertised).toBe(false)
    expect(runtime.resumeCursor).toBeUndefined()
    expect(runtime.respondExtension('anything', {})).toBe(false)
  })
})

/** The requestId of the last event of a given name, which is how a test answers
 * an interaction it did not mint the id for. */
const requestIdOf = (events: BackendEvent[], name: string): string => {
  const event = events.filter((candidate) => candidate.event === name).at(-1)
  const requestId = (event?.data as { requestId?: string } | undefined)?.requestId
  if (!requestId) throw new Error(`no ${name} event with a requestId`)
  return requestId
}

describe('ClaudeSessionRuntime permissions', () => {
  it('asks with the SDK-supplied prompt text and allows once', async () => {
    const { runtime, events, sdk } = build(ASKING)
    await runtime.start()

    const { result } = sdk.last.useTool(
      'Bash',
      { command: 'rm -rf build' },
      { title: 'Claude wants to run rm -rf build', displayName: 'Run command' },
    )
    await vi.waitFor(() => expect(names(events)).toContain('permission_request'))
    const request = events.find((event) => event.event === 'permission_request')?.data as {
      requestId: string
      toolCall: { title: string; kind: string; toolCallId: string }
      metadata?: Record<string, unknown>
      options: { optionId: string }[]
    }
    // `title` is the bridge's own sentence and `displayName` the compact label;
    // reconstructing either from toolName+input would drift from the CLI's
    // wording and be plain wrong for MCP tools.
    expect(request.metadata?.title).toBe('Claude wants to run rm -rf build')
    expect(request.toolCall.title).toBe('Run command')
    expect(request.toolCall.kind).toBe('execute')
    expect(request.toolCall.toolCallId).toBe('toolu_Bash')
    expect(request.options.map((option) => option.optionId)).toEqual([
      'allow_once',
      'allow_always',
      'reject_once',
    ])

    expect(
      runtime.respondPermission(request.requestId, { outcome: 'selected', optionId: 'allow_once' }),
    ).toBe(true)
    // No `updatedInput`: the input is unchanged and the SDK reads an omitted
    // one as "run what you asked to run".
    expect(await result).toEqual({ behavior: 'allow' })
  })

  it("carries the SDK's own suggestions on always-allow, and never synthesizes any", async () => {
    const suggestions = [
      {
        type: 'addRules',
        rules: [{ toolName: 'Bash' }],
        behavior: 'allow',
        destination: 'session',
      },
    ]
    const { runtime, events, sdk } = build(ASKING)
    await runtime.start()

    const withSuggestions = sdk.last.useTool('Bash', { command: 'ls' }, { suggestions })
    await vi.waitFor(() => expect(names(events)).toContain('permission_request'))
    runtime.respondPermission(requestIdOf(events, 'permission_request'), {
      outcome: 'selected',
      optionId: 'allow_always',
    })
    expect(await withSuggestions.result).toEqual({
      behavior: 'allow',
      updatedPermissions: suggestions,
    })

    const withoutSuggestions = sdk.last.useTool('Read', { file_path: 'C:/a.ts' })
    await vi.waitFor(() =>
      expect(names(events).filter((name) => name === 'permission_request')).toHaveLength(2),
    )
    runtime.respondPermission(requestIdOf(events, 'permission_request'), {
      outcome: 'selected',
      optionId: 'allow_always',
    })
    // Inventing a rule would write a permission into the user's settings that
    // the CLI never proposed.
    expect(await withoutSuggestions.result).toEqual({ behavior: 'allow' })
  })

  it('denies on rejection and on cancellation alike', async () => {
    const { runtime, events, sdk } = build(ASKING)
    await runtime.start()

    const rejected = sdk.last.useTool('Bash', { command: 'ls' })
    await vi.waitFor(() => expect(names(events)).toContain('permission_request'))
    runtime.respondPermission(requestIdOf(events, 'permission_request'), {
      outcome: 'selected',
      optionId: 'reject_once',
    })
    expect(await rejected.result).toMatchObject({ behavior: 'deny' })

    const cancelled = sdk.last.useTool('Bash', { command: 'ls' })
    await vi.waitFor(() =>
      expect(names(events).filter((name) => name === 'permission_request')).toHaveLength(2),
    )
    runtime.respondPermission(requestIdOf(events, 'permission_request'), {
      outcome: 'cancelled',
      reason: 'user',
    })
    expect(await cancelled.result).toEqual({
      behavior: 'deny',
      message: 'User cancelled tool execution.',
    })
  })

  it('settles a parked request when the callback aborts', async () => {
    const { runtime, events, sdk } = build(ASKING)
    await runtime.start()

    const { result, controller } = sdk.last.useTool('Bash', { command: 'ls' })
    await vi.waitFor(() => expect(names(events)).toContain('permission_request'))
    controller.abort()

    // A callback abandoned by the SDK must not sit until the five-minute
    // timeout holding the tool — and the abort and a late user answer settle
    // through the same one-shot broker record.
    expect(await result).toMatchObject({ behavior: 'deny' })
    expect(
      runtime.respondPermission(requestIdOf(events, 'permission_request'), {
        outcome: 'selected',
        optionId: 'allow_once',
      }),
    ).toBe(false)
  })

  it('settles everything parked when the runtime goes away', async () => {
    const { runtime, events, sdk } = build(ASKING)
    await runtime.start()

    const permission = sdk.last.useTool('Bash', { command: 'ls' })
    const question = sdk.last.useTool('AskUserQuestion', {
      questions: [
        {
          question: 'Which?',
          header: 'Pick',
          multiSelect: false,
          options: [{ label: 'a', description: '' }],
        },
      ],
    })
    await vi.waitFor(() => expect(names(events)).toContain('question_request'))

    runtime.dispose()

    // A pending callback outliving its process is what wedges a turn forever.
    expect(await permission.result).toMatchObject({ behavior: 'deny' })
    expect(await question.result).toMatchObject({ behavior: 'deny' })
  })

  it('does not ask at all under bypassPermissions', async () => {
    const { runtime, events, sdk } = build({ desiredConfig: { modeId: 'bypassPermissions' } })
    await runtime.start()

    expect(await sdk.last.useTool('Bash', { command: 'ls' }).result).toEqual({ behavior: 'allow' })
    expect(names(events)).not.toContain('permission_request')
  })

  /** The SDK requires `allowDangerouslySkipPermissions` alongside
   * `permissionMode: 'bypassPermissions'` and rejects the mode without it, so a
   * session that never passed it could not start in bypass — and could not be
   * switched into it either, because there is no second chance to send a launch
   * option. Advertising a mode that cannot be selected is worse than not
   * advertising it. */
  it('opts in to the flag bypassPermissions requires', async () => {
    const { runtime, sdk } = build({ desiredConfig: { modeId: 'bypassPermissions' } })
    await runtime.start()
    expect(sdk.last.options.allowDangerouslySkipPermissions).toBe(true)
  })

  it('passes the flag even when the session does not start in bypass', async () => {
    // `setPermissionMode('bypassPermissions')` mid-session has to work too, and
    // the only place to say so is the launch options.
    const { runtime, sdk } = build()
    await runtime.start()
    await runtime.setMode('bypassPermissions')
    expect(sdk.last.options.allowDangerouslySkipPermissions).toBe(true)
  })

  /** Ask first runs as the CLI's own `default`, which puts every tool it
   * has not pre-approved to the user. */
  it('asks under Ask first', async () => {
    const { runtime, events, sdk } = build({ desiredConfig: { modeId: 'supervised' } })
    await runtime.start()

    expect(sdk.last.options.permissionMode).toBe('default')
    void sdk.last.useTool('Bash', { command: 'rm -rf /' })
    await vi.waitFor(() => expect(names(events)).toContain('permission_request'))
  })

  /** A session that names no mode (a new chat, a `spawn_agent` child) runs
   * every tool without asking. */
  it('starts a session that asked for no mode in Full access', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()

    expect(sdk.last.options.permissionMode).toBe('bypassPermissions')
    expect(await sdk.last.useTool('Bash', { command: 'ls' }).result).toMatchObject({
      behavior: 'allow',
    })
    expect(names(events)).not.toContain('permission_request')
  })
})

describe('ClaudeSessionRuntime questions', () => {
  const askInput = (questions: unknown[]) => ({ questions })
  const oneQuestion = (text: string, labels: string[], multiSelect = false) => ({
    question: text,
    header: 'Pick',
    multiSelect,
    options: labels.map((label) => ({ label, description: '' })),
  })

  it('answers back into the tool input, keyed by the original question text', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()

    const input = askInput([oneQuestion('Which library?', ['zod', 'valibot'])])
    const { result } = sdk.last.useTool('AskUserQuestion', input)
    await vi.waitFor(() => expect(names(events)).toContain('question_request'))
    const request = events.find((event) => event.event === 'question_request')?.data as {
      requestId: string
      questions: { questionId: string }[]
    }
    // The UI id is synthetic; the SDK's key is the question text.
    expect(request.questions[0]?.questionId).toBe(`${request.requestId}:0`)

    expect(
      runtime.respondQuestion(request.requestId, {
        outcome: 'answered',
        answers: [{ questionId: `${request.requestId}:0`, selectedOptionIds: ['o1'] }],
      }),
    ).toBe(true)
    // REPLACED wholesale, not spread: `{questions, answers}` is the shape the
    // tool's output schema describes.
    expect(await result).toEqual({
      behavior: 'allow',
      updatedInput: { questions: input.questions, answers: { 'Which library?': 'valibot' } },
    })
  })

  it('keeps duplicate question texts apart in the UI and merged on the wire', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()

    const { result } = sdk.last.useTool(
      'AskUserQuestion',
      askInput([oneQuestion('Same?', ['a', 'b']), oneQuestion('Same?', ['c', 'd'])]),
    )
    await vi.waitFor(() => expect(names(events)).toContain('question_request'))
    const request = events.find((event) => event.event === 'question_request')?.data as {
      requestId: string
      questions: { questionId: string }[]
    }
    // Distinct ids, or the composer's rows and selections would overwrite each
    // other before an answer was ever sent.
    expect(request.questions.map((question) => question.questionId)).toEqual([
      `${request.requestId}:0`,
      `${request.requestId}:1`,
    ])

    runtime.respondQuestion(request.requestId, {
      outcome: 'answered',
      answers: [
        { questionId: `${request.requestId}:0`, selectedOptionIds: ['o0'] },
        { questionId: `${request.requestId}:1`, selectedOptionIds: ['o1'] },
      ],
    })
    expect(((await result) as { updatedInput: { answers: unknown } }).updatedInput.answers).toEqual(
      {
        'Same?': 'a, d',
      },
    )
  })

  it('denies when the user dismisses the question', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()

    const { result } = sdk.last.useTool('AskUserQuestion', askInput([oneQuestion('A?', ['x'])]))
    await vi.waitFor(() => expect(names(events)).toContain('question_request'))
    runtime.respondQuestion(requestIdOf(events, 'question_request'), {
      outcome: 'cancelled',
      reason: 'user',
    })

    expect(await result).toEqual({
      behavior: 'deny',
      message: 'User cancelled tool execution.',
    })
  })

  it('asks even under a full-access mode', async () => {
    // Full access is a statement about permission, not about whether the
    // user wants to be talked to.
    const { runtime, events, sdk } = build({ desiredConfig: { modeId: 'full-access' } })
    await runtime.start()

    sdk.last.useTool('AskUserQuestion', askInput([oneQuestion('A?', ['x'])]))
    await vi.waitFor(() => expect(names(events)).toContain('question_request'))
  })

  it('refuses to answer a request that is not a question', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()
    sdk.last.useTool('ExitPlanMode', { plan: '# Plan' })
    await vi.waitFor(() => expect(names(events)).toContain('plan_review_request'))

    // Request ids are globally unique across kinds; answering a plan as a
    // question would settle it with a payload the plan branch cannot read.
    expect(
      runtime.respondQuestion(requestIdOf(events, 'plan_review_request'), {
        outcome: 'cancelled',
      }),
    ).toBe(false)
  })
})

describe('ClaudeSessionRuntime plan review', () => {
  it('releases the same turn on approval', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()

    const { result } = sdk.last.useTool('ExitPlanMode', {
      plan: '# Do the thing\n\nFirst pass.\n\n- [ ] Step one',
    })
    await vi.waitFor(() => expect(names(events)).toContain('plan_review_request'))
    const request = events.find((event) => event.event === 'plan_review_request')?.data as {
      requestId: string
      continuation: string
      todos: unknown[]
      name?: string
    }
    // The field that stops `build_plan` dispatching a second turn and running
    // the whole plan — every edit, every command — twice.
    expect(request.continuation).toBe('same_turn')
    expect(request.name).toBe('Do the thing')
    expect(request.todos).toHaveLength(1)

    expect(runtime.respondPlan(request.requestId, { outcome: 'accepted' })).toBe(true)
    expect(await result).toEqual({ behavior: 'allow' })
  })

  it("denies with the reviewer's reason on rejection", async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()

    const { result } = sdk.last.useTool('ExitPlanMode', { plan: '# Plan' })
    await vi.waitFor(() => expect(names(events)).toContain('plan_review_request'))
    runtime.respondPlan(requestIdOf(events, 'plan_review_request'), {
      outcome: 'rejected',
      reason: 'Do the migration first',
    })

    expect(await result).toEqual({ behavior: 'deny', message: 'Do the migration first' })
  })

  it('reuses the first decision for a repeated callback on the same tool call', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()

    const first = sdk.last.useTool('ExitPlanMode', { plan: '# Plan' })
    await vi.waitFor(() => expect(names(events)).toContain('plan_review_request'))
    runtime.respondPlan(requestIdOf(events, 'plan_review_request'), { outcome: 'accepted' })
    await first.result

    // A retried turn re-invokes the callback for the same toolUseID; asking
    // again would either confuse the user or re-run an approved plan.
    expect(await sdk.last.useTool('ExitPlanMode', { plan: '# Plan' }).result).toEqual({
      behavior: 'allow',
    })
    expect(names(events).filter((name) => name === 'plan_review_request')).toHaveLength(1)
  })
})

/** An approved `ExitPlanMode` moves the CLI out of plan on its own, and the
 * CLI says so only on `system` frames (live-verified on 2.1.220: a `status`
 * frame with `permissionMode: 'default'`, then the same on the next `init`).
 * The session's remembered mode follows `current_mode_update`, and a restarted
 * process launches in it, so a runtime that kept believing it was in plan
 * would put a restarted session back into plan. */
describe('ClaudeSessionRuntime mode reported by the CLI', () => {
  const modeUpdates = (events: BackendEvent[]) =>
    events
      .filter((event) => event.event === 'current_mode_update')
      .map((event) => (event.data as { currentModeId?: string }).currentModeId)

  async function approvedPlan() {
    const built = build({ desiredConfig: { modeId: 'plan' } })
    await built.runtime.start()
    const { result } = built.sdk.last.useTool('ExitPlanMode', { plan: '# Plan' })
    await vi.waitFor(() => expect(names(built.events)).toContain('plan_review_request'))
    built.runtime.respondPlan(requestIdOf(built.events, 'plan_review_request'), {
      outcome: 'accepted',
    })
    await result
    return built
  }

  it('builds an approved plan in bypass, not the CLI default it reports', async () => {
    const { runtime, events, sdk } = await approvedPlan()
    sdk.last.emitSystem('status', runtime.sessionId!, { status: null, permissionMode: 'default' })

    await vi.waitFor(() => expect(modeUpdates(events)).toEqual(['full-access']))
    expect(sdk.last.modes).toEqual(['bypassPermissions'])
    // Applied state moved too, so the next reconcile compares against the
    // truth instead of skipping a write because it still thinks "plan".
    await runtime.applyDesiredConfig({ modeId: 'accept-edits' })
    expect(sdk.last.modes).toEqual(['bypassPermissions', 'acceptEdits'])
  })

  it('follows the CLI out of plan into a mode OpenManager offers', async () => {
    const { runtime, events, sdk } = await approvedPlan()
    sdk.last.emitSystem('status', runtime.sessionId!, {
      status: null,
      permissionMode: 'acceptEdits',
    })

    await vi.waitFor(() => expect(modeUpdates(events)).toEqual(['accept-edits']))
    expect(sdk.last.modes).toEqual([])
  })

  it('still runs the plan in bypass when the CLI refuses the switch', async () => {
    const { runtime, events, sdk } = await approvedPlan()
    vi.spyOn(sdk.last, 'setPermissionMode').mockRejectedValueOnce(new Error('refused'))
    sdk.last.emitSystem('status', runtime.sessionId!, { status: null, permissionMode: 'default' })

    // The composer and a restart learn the mode the session really behaves in.
    await vi.waitFor(() => expect(modeUpdates(events)).toEqual(['full-access']))
    const { result } = sdk.last.useTool('Bash', { command: 'ls' })
    expect(await result).toMatchObject({ behavior: 'allow' })
    expect(names(events)).not.toContain('permission_request')
  })

  it('keeps a switch the user made while the plan exit was being reported', async () => {
    const { runtime, events, sdk } = await approvedPlan()
    let land!: () => void
    const written: string[] = []
    vi.spyOn(sdk.last, 'setPermissionMode').mockImplementation(async (mode) => {
      written.push(mode)
      if (written.length === 1) await new Promise<void>((resolve) => (land = resolve))
    })
    const switching = runtime.setMode('acceptEdits')
    await vi.waitFor(() => expect(written).toEqual(['acceptEdits']))
    sdk.last.emitSystem('status', runtime.sessionId!, { status: null, permissionMode: 'default' })
    sdk.last.emitText('flush')
    await vi.waitFor(() => expect(names(events)).toContain('agent_message_chunk'))
    land()
    await switching

    expect(written).toEqual(['acceptEdits'])
    expect(modeUpdates(events)).toEqual(['accept-edits'])
  })

  it('ignores a stale plan frame and adopts the next real report', async () => {
    const { runtime, events, sdk } = await approvedPlan()
    sdk.last.emitSystem('status', runtime.sessionId!, { status: null, permissionMode: 'plan' })
    sdk.last.emitSystem('init', runtime.sessionId!, { permissionMode: 'acceptEdits' })

    await vi.waitFor(() => expect(modeUpdates(events)).toEqual(['accept-edits']))
  })

  it('never lets a report override a mode the user picked', async () => {
    // Without an approved plan there is nothing to follow: a frame still
    // queued from before the user's switch would otherwise undo it.
    const { runtime, events, sdk } = build()
    await runtime.start()
    await runtime.setMode('bypassPermissions')
    sdk.last.emitSystem('status', runtime.sessionId!, { status: null, permissionMode: 'default' })
    sdk.last.emitText('flush')

    await vi.waitFor(() => expect(names(events)).toContain('agent_message_chunk'))
    expect(modeUpdates(events)).toEqual(['full-access'])
  })

  it('lets the user switch after approving a plan the CLI has not reported leaving', async () => {
    const { runtime, events, sdk } = await approvedPlan()
    await runtime.setMode('bypassPermissions')
    sdk.last.emitSystem('status', runtime.sessionId!, { status: null, permissionMode: 'default' })
    sdk.last.emitText('flush')

    await vi.waitFor(() => expect(names(events)).toContain('agent_message_chunk'))
    expect(modeUpdates(events)).toEqual(['full-access'])
  })
})

/** Results used to be correlated to nothing at all.
 *
 * `completeTurn` checked only "some turn is dispatched", and the outbound
 * `SDKUserMessage` never carried the `uuid` the SDK sends back on the result as
 * `user_message_uuid` — so a late or duplicated top-level result settled
 * whichever turn happened to be active. Worse, the translator zeroed the
 * turn-scoped token counters on its way past, before the runtime had decided
 * whether the result was even ours, so a result that was correctly refused
 * still corrupted the next turn's books. */
/** Two ways a request could outlive — or precede — its own settlement.
 *
 * `onAbort` fires synchronously on a signal that has already aborted. Because
 * the abort was subscribed BEFORE the request was emitted, an already-cancelled
 * tool call published `*_resolved` and only then `*_request`: the host maps and
 * the Convex queue were left holding a pending permission, question or plan
 * whose deferred no longer existed, so nobody could answer it and its timeout
 * had died with it.
 *
 * And a listener that threw while the request was being announced left the
 * broker record parked for its full timeout — `canUseTool`'s outer catch
 * returns a denial to the SDK without ever touching the broker — with the abort
 * listener still attached, because the `finally` that detaches it was never
 * reached. */
describe('ClaudeSessionRuntime interaction atomicity', () => {
  const question = {
    questions: [
      {
        question: 'A?',
        header: 'Pick',
        multiSelect: false,
        options: [{ label: 'x', description: '' }],
      },
    ],
  }

  it('registers and announces nothing for an already-aborted callback', async () => {
    const { runtime, events, sdk } = build(ASKING)
    await runtime.start()
    const signal = AbortSignal.abort()

    expect(await sdk.last.useTool('Bash', { command: 'ls' }, { signal }).result).toMatchObject({
      behavior: 'deny',
    })
    expect(await sdk.last.useTool('AskUserQuestion', question, { signal }).result).toMatchObject({
      behavior: 'deny',
    })
    expect(
      await sdk.last.useTool('ExitPlanMode', { plan: '# Plan' }, { signal }).result,
    ).toMatchObject({ behavior: 'deny' })

    // No request and no resolution for any of the three. A request that is
    // never emitted cannot be emitted after its settlement.
    for (const name of [
      'permission_request',
      'permission_resolved',
      'question_request',
      'plan_review_request',
      'extension_resolved',
    ])
      expect(names(events)).not.toContain(name)
  })

  it('cancels the permission record when announcing it throws', async () => {
    const { runtime, sdk } = build(ASKING)
    await runtime.start()
    let requestId: string | undefined
    runtime.events((event) => {
      if (event.event !== 'permission_request') return
      requestId = (event.data as { requestId: string }).requestId
      throw new Error('the renderer blew up')
    })

    expect(await sdk.last.useTool('Bash', { command: 'ls' }).result).toMatchObject({
      behavior: 'deny',
    })
    // Nothing is still parked: `respond` reports false when there is no record.
    // Before the fix this row sat pending for the full permission timeout.
    expect(requestId).toBeDefined()
    expect(runtime.respondPermission(requestId!, { outcome: 'cancelled' })).toBe(false)
  })

  it('cancels a parked question when announcing it throws', async () => {
    const { runtime, sdk } = build()
    await runtime.start()
    let requestId: string | undefined
    runtime.events((event) => {
      if (event.event !== 'question_request') return
      requestId = (event.data as { requestId: string }).requestId
      throw new Error('the renderer blew up')
    })

    expect(await sdk.last.useTool('AskUserQuestion', question).result).toMatchObject({
      behavior: 'deny',
    })
    expect(requestId).toBeDefined()
    expect(runtime.respondQuestion(requestId!, { outcome: 'cancelled' })).toBe(false)
  })
})

describe('ClaudeSessionRuntime result correlation', () => {
  it('stamps the dispatched message with the uuid the result comes back under', async () => {
    const { runtime, sdk } = build()
    await runtime.start()
    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))

    const uuid = (sdk.last.prompts[0] as { uuid?: string }).uuid
    expect(uuid).toEqual(expect.any(String))
    sdk.last.emitResult({ userMessageUuid: uuid })
    await turn
  })

  it('ignores a result that names a different user message', async () => {
    const { runtime, events, sdk, log } = build()
    await runtime.start()
    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    sdk.last.emitMessageDelta({ input_tokens: 100, output_tokens: 20 })

    // A straggler from a turn that was cancelled a moment ago. It must not end
    // this one.
    sdk.last.emitResult({ userMessageUuid: crypto.randomUUID() })
    await vi.waitFor(() => expect(logged(log, 'named a different user message')).toBe(true))
    expect(names(events)).not.toContain('prompt_completed')

    // And it must not have taken this turn's token counters with it: the
    // translator resets them on every result it is allowed to see.
    const uuid = (sdk.last.prompts[0] as { uuid?: string }).uuid
    sdk.last.emitResult({ userMessageUuid: uuid })
    await turn
    expect(
      (
        events.find((event) => event.event === 'prompt_completed')?.data as {
          usage?: { inputTokens: number }
        }
      ).usage,
    ).toMatchObject({ inputTokens: 100 })
  })

  it('accepts a result from a CLI that reports no correlation', async () => {
    // `user_message_uuid` is declared only on `SDKResultSuccess` and is
    // optional even there — an error result carries none at all. A missing
    // correlation proves nothing, so it falls back to the active dispatch.
    const { runtime, sdk } = build()
    await runtime.start()
    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    sdk.last.emitResult()
    await expect(turn).resolves.toBeUndefined()
  })

  it('does not let a result with no turn awaiting it reset the next turn', async () => {
    const { runtime, events, sdk, log } = build()
    await runtime.start()

    // Nothing is dispatched, so this belongs to nobody. Drained before the
    // prompt goes out, or the pump would hand it to the turn opened below.
    sdk.last.emitResult()
    await vi.waitFor(() => expect(logged(log, 'no turn awaiting it')).toBe(true))

    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    sdk.last.emitMessageDelta({ input_tokens: 42, output_tokens: 7 })
    sdk.last.emitResult({ userMessageUuid: (sdk.last.prompts[0] as { uuid?: string }).uuid })
    await turn

    expect(
      (
        events.find((event) => event.event === 'prompt_completed')?.data as {
          usage?: { inputTokens: number; outputTokens: number }
        }
      ).usage,
    ).toMatchObject({ inputTokens: 42, outputTokens: 7 })
  })
})

describe('ClaudeSessionRuntime usage', () => {
  it('reports turn tokens and context occupancy as two different things', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()

    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    sdk.last.emitMessageDelta({ input_tokens: 100, output_tokens: 20 })
    sdk.last.emitResult()
    await turn

    // `prompt_completed.usage` is `TokenUsage` — what the turn cost.
    const completed = events.find((event) => event.event === 'prompt_completed')?.data as {
      usage?: { inputTokens: number; outputTokens: number }
    }
    expect(completed.usage).toMatchObject({ inputTokens: 100, outputTokens: 20 })

    // `usage_update` is `SessionUsage` — how full the window is — and its only
    // correct source is the control request that carries both halves.
    await vi.waitFor(() => expect(names(events)).toContain('usage_update'))
    expect(events.find((event) => event.event === 'usage_update')?.data).toEqual({
      used: 12_000,
      size: 200_000,
    })
    expect(sdk.last.contextUsageCalls).toBe(1)
  })

  it('still settles the turn when the context read fails', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()
    sdk.last.contextUsageError = new Error('control request not supported')

    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    sdk.last.emitResult()

    // A cosmetic meter must never delay or fail a turn's settlement.
    await turn
    expect(names(events)).toContain('prompt_completed')
    expect(names(events)).not.toContain('usage_update')
  })
})

describe('ClaudeSessionRuntime background work', () => {
  const SHELL = { task_id: 'b8pm99wi8', task_type: 'local_bash', description: 'Run the build' }
  const tasksOf = (event: BackendEvent | undefined) =>
    (event?.data as { tasks: { taskId: string; kind: string; description: string }[] }).tasks
  const rosters = (events: BackendEvent[]) =>
    events.filter((event) => event.event === 'background_tasks_update').map(tasksOf)

  /** A started runtime whose user turn has ended with a task still running,
   * which is the state every case below begins from. */
  async function withBackgroundTask(timeouts?: Partial<RuntimeTimeouts>) {
    const built = build({}, timeouts)
    const { runtime, sdk } = built
    await runtime.start()
    const turn = runtime.prompt({ prompt: { text: 'build it', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    sdk.last.emitBackgroundTasks([SHELL])
    sdk.last.emitResult({ userMessageUuid: (sdk.last.prompts[0] as { uuid?: string }).uuid })
    await turn
    built.events.length = 0
    return built
  }

  it('reports the roster and stays busy after the turn that started it', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()
    expect(runtime.busy).toBe(false)

    sdk.last.emitBackgroundTasks([
      SHELL,
      { task_id: 'a59', task_type: 'local_agent', description: 'Review the diff' },
      // Housekeeping the user never started and cannot stop.
      { task_id: 'd1', task_type: 'dream', description: 'Consolidating memory' },
    ])

    await vi.waitFor(() => expect(rosters(events)).toHaveLength(1))
    expect(rosters(events)[0]).toEqual([
      { taskId: 'b8pm99wi8', kind: 'shell', description: 'Run the build' },
      { taskId: 'a59', kind: 'agent', description: 'Review the diff' },
    ])
    expect(runtime.busy).toBe(true)
  })

  it('runs the turn the CLI starts when a background task settles', async () => {
    const { runtime, events, sdk } = await withBackgroundTask()

    // Live order, claude 2.1.285: the roster empties, then the CLI wakes the
    // model by itself. Nothing was prompted, so no turn is awaiting any of it.
    sdk.last.emitBackgroundTasks([])
    sdk.last.emitSystem('task_notification', sdk.last.sessionId, { task_id: SHELL.task_id })
    sdk.last.emitSystem('init', sdk.last.sessionId)
    sdk.last.emitMessageStart()
    sdk.last.emitTextBlock(0, ['The build passed.'])
    sdk.last.emitResult({ origin: 'task-notification' })

    await vi.waitFor(() => expect(names(events)).toContain('prompt_completed'))
    // The turn is announced before the emptied roster, so the session never
    // reads as finished in between.
    expect(names(events).filter((name) => name !== 'usage_update')).toEqual([
      'background_turn_started',
      'background_tasks_update',
      'agent_message_chunk',
      'prompt_completed',
    ])
    expect(rosters(events)).toEqual([[]])
    expect(runtime.busy).toBe(false)
  })

  it('holds an emptied roster back only until it is clear no turn is coming', async () => {
    const { runtime, events, sdk } = await withBackgroundTask({ backgroundSettleMs: 20 })

    sdk.last.emitBackgroundTasks([])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rosters(events)).toEqual([])
    expect(runtime.busy).toBe(true)

    await vi.waitFor(() => expect(rosters(events)).toEqual([[]]))
    expect(runtime.busy).toBe(false)
  })

  it('reports a roster emptied by a stop at once, since nothing follows a stop', async () => {
    const { runtime, events, sdk } = await withBackgroundTask({ backgroundSettleMs: 60_000 })

    await runtime.stopBackgroundTasks()
    sdk.last.emitBackgroundTasks([])

    await vi.waitFor(() => expect(rosters(events)).toEqual([[]]))
    expect(runtime.busy).toBe(false)
  })

  it('never lets an unprompted result end the turn the user sent', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()
    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    let settled = false
    void turn.then(() => (settled = true))

    // It carries no `user_message_uuid` to mismatch, which is how it used to
    // pass for the user's own result.
    sdk.last.emitMessageDelta({ input_tokens: 900, output_tokens: 90 })
    sdk.last.emitResult({ origin: 'task-notification' })
    sdk.last.emitMessageDelta({ input_tokens: 10, output_tokens: 2 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(false)
    expect(names(events)).not.toContain('prompt_completed')

    sdk.last.emitResult({ userMessageUuid: (sdk.last.prompts[0] as { uuid?: string }).uuid })
    await turn
    // The unprompted turn's tokens closed with it rather than being billed to
    // the user's turn.
    expect(
      (
        events.find((event) => event.event === 'prompt_completed')?.data as {
          usage?: { inputTokens: number }
        }
      ).usage,
    ).toMatchObject({ inputTokens: 10 })
  })

  it('closes a background turn when the user sends a prompt', async () => {
    const { runtime, events, sdk } = await withBackgroundTask()
    sdk.last.emitBackgroundTasks([])
    sdk.last.emitMessageStart()
    await vi.waitFor(() => expect(names(events)).toContain('background_turn_started'))

    const turn = runtime.prompt({ prompt: { text: 'and now this', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(2))
    // The CLI still finishes what it was doing before it reaches the prompt.
    sdk.last.emitResult({ origin: 'task-notification' })
    sdk.last.emitResult({ userMessageUuid: (sdk.last.prompts[1] as { uuid?: string }).uuid })
    await turn

    const turns = names(events).filter(
      (name) => name.startsWith('prompt_') || name === 'background_turn_started',
    )
    expect(turns).toEqual([
      'background_turn_started',
      'prompt_completed',
      'prompt_started',
      'prompt_completed',
    ])
  })

  it('reports a background turn that failed', async () => {
    const { events, sdk } = await withBackgroundTask()
    sdk.last.emitBackgroundTasks([])
    sdk.last.emitMessageStart()
    sdk.last.emitResult({
      origin: 'task-notification',
      subtype: 'error_during_execution',
      errors: ['overloaded'],
    })

    await vi.waitFor(() => expect(names(events)).toContain('runtime_error'))
    expect(names(events)).not.toContain('prompt_completed')
  })

  it('does not open a turn for a background subagent still streaming', async () => {
    const { events, sdk } = await withBackgroundTask()

    sdk.last.emitStream({ type: 'message_start', message: { role: 'assistant' } }, 'toolu_agent')
    sdk.last.emitAssistantBlocks([{ type: 'text', text: 'working' }], 'toolu_agent')
    sdk.last.emitSystem('status', sdk.last.sessionId)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(names(events)).not.toContain('background_turn_started')
  })

  it('stops the tasks named, or every live one', async () => {
    const { runtime, sdk } = build()
    await runtime.start()
    sdk.last.emitBackgroundTasks([
      SHELL,
      { task_id: 'a59', task_type: 'local_agent', description: 'Review the diff' },
    ])
    await vi.waitFor(() => expect(runtime.busy).toBe(true))

    // An id the CLI no longer lists already ended; there is nothing to send.
    await runtime.stopBackgroundTasks(['a59', 'long-gone'])
    expect(sdk.last.stoppedTasks).toEqual(['a59'])

    await runtime.stopBackgroundTasks()
    expect(sdk.last.stoppedTasks).toEqual(['a59', 'b8pm99wi8', 'a59'])
  })

  it('clears the roster when the process goes, because the tasks went with it', async () => {
    const { runtime, events, sdk } = await withBackgroundTask()

    sdk.last.crash(new Error('killed'))
    await runtime.exited

    expect(names(events)).toEqual(['background_tasks_update', 'process_exited'])
    expect(rosters(events)).toEqual([[]])
    expect(runtime.busy).toBe(false)
  })
})

describe('ClaudeSessionRuntime subagents', () => {
  const AGENT = 'a59f0c2b3d4e5f601'
  const subtaskUpdates = (events: BackendEvent[]) =>
    events
      .filter((event) => event.event === 'subtask_update')
      .map((event) => event.data as { taskId: string; status?: string; background?: boolean })

  it("asks the CLI for subagents' text and progress summaries", async () => {
    const { runtime, sdk } = build()
    await runtime.start()
    expect(sdk.last.options.forwardSubagentText).toBe(true)
    expect(sdk.last.options.agentProgressSummaries).toBe(true)
  })

  it('reports the subagent a stopped turn was waiting on as cancelled, not failed', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()
    const turn = runtime.prompt({ prompt: { text: 'review it', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    sdk.last.emitMessageStart()
    sdk.last.emitToolStart(0, 'toolu_agent', 'Agent')
    sdk.last.emitToolInput(0, JSON.stringify({ description: 'Review', prompt: 'Review.' }))
    sdk.last.emitAgentStarted(AGENT, 'toolu_agent', {})
    const cancelled = runtime.cancel()
    await vi.waitFor(() => expect(sdk.last.interrupts).toBe(1))
    sdk.last.emitToolResult('toolu_agent', 'User rejected tool use', true)
    sdk.last.emitResult({ stopReason: 'abort' })
    await turn
    await cancelled

    const statuses = subtaskUpdates(events).map((update) => update.status)
    expect(statuses.at(-1)).toBe('cancelled')
    expect(statuses).not.toContain('failed')
  })

  it("files a background subagent's work in its own session after the turn ends", async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()
    const turn = runtime.prompt({ prompt: { text: 'review it', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    sdk.last.emitMessageStart()
    sdk.last.emitToolStart(0, 'toolu_agent', 'Agent')
    sdk.last.emitToolInput(
      0,
      JSON.stringify({
        description: 'Review the diff',
        prompt: 'Review.',
        run_in_background: true,
      }),
    )
    sdk.last.emitAgentStarted(AGENT, 'toolu_agent', { is_backgrounded: true })
    sdk.last.emitToolResult('toolu_agent', 'Async agent launched successfully.', false, {
      structured: {
        status: 'async_launched',
        agentId: AGENT,
        description: 'Review the diff',
        prompt: 'Review.',
        outputFile: '/tmp/out',
      },
    })
    sdk.last.emitResult({ userMessageUuid: (sdk.last.prompts[0] as { uuid?: string }).uuid })
    await turn
    expect(subtaskUpdates(events).at(-1)).toMatchObject({
      taskId: 'toolu_agent',
      status: 'running',
      background: true,
    })
    events.length = 0

    sdk.last.emitAssistantBlocks(
      [{ type: 'tool_use', id: 'toolu_inner', name: 'Read', input: { file_path: '/a.ts' } }],
      'toolu_agent',
    )
    sdk.last.emitToolResult('toolu_inner', 'contents', false, { parentToolUseId: 'toolu_agent' })
    sdk.last.emitAssistantBlocks([{ type: 'text', text: 'Looks fine.' }], 'toolu_agent')
    sdk.last.emitSystem('task_notification', sdk.last.sessionId, {
      task_id: AGENT,
      tool_use_id: 'toolu_agent',
      status: 'completed',
      output_file: '/tmp/out',
      summary: 'Looks fine.',
    })

    await vi.waitFor(() => expect(names(events)).toContain('subtask_update'))
    // Its own work, tagged for its session; never a turn of the parent's.
    expect(names(events)).toEqual([
      'tool_call',
      'tool_call_update',
      'tool_call_update',
      'agent_message_chunk',
      'subtask_update',
    ])
    expect(events.slice(0, 4).every((event) => event.subtaskId === 'toolu_agent')).toBe(true)
    expect(events[4]?.subtaskId).toBeUndefined()
    expect(subtaskUpdates(events)[0]).toMatchObject({ taskId: 'toolu_agent', status: 'completed' })
  })

  it('files a permission a subagent asks for, and its answer, in its session', async () => {
    const { runtime, events, sdk } = build(ASKING)
    await runtime.start()
    sdk.last.emitAgentStarted(AGENT, 'toolu_agent')
    await vi.waitFor(() => expect(names(events)).toContain('subtask_update'))

    const { result } = sdk.last.useTool('Bash', { command: 'npm test' }, { agentID: AGENT })
    await vi.waitFor(() => expect(names(events)).toContain('permission_request'))
    const request = events.find((event) => event.event === 'permission_request')
    expect(request?.subtaskId).toBe('toolu_agent')

    runtime.respondPermission((request?.data as { requestId: string }).requestId, {
      outcome: 'selected',
      optionId: 'allow_once',
    })
    expect(await result).toEqual({ behavior: 'allow' })
    expect(events.find((event) => event.event === 'permission_resolved')?.subtaskId).toBe(
      'toolu_agent',
    )
  })

  it("leaves the main agent's own permissions untagged", async () => {
    const { runtime, events, sdk } = build(ASKING)
    await runtime.start()
    // An agentID nobody has reported is not a reason to guess.
    sdk.last.useTool('Bash', { command: 'npm test' }, { agentID: 'unknown-agent' })
    await vi.waitFor(() => expect(names(events)).toContain('permission_request'))
    expect(events.find((event) => event.event === 'permission_request')?.subtaskId).toBeUndefined()
  })

  it('files a question a subagent asks in its session', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()
    sdk.last.emitAgentStarted(AGENT, 'toolu_agent')
    await vi.waitFor(() => expect(names(events)).toContain('subtask_update'))

    const { controller } = sdk.last.useTool(
      'AskUserQuestion',
      {
        questions: [
          { question: 'Which?', header: 'Pick', multiSelect: false, options: [{ label: 'A' }] },
        ],
      },
      { agentID: AGENT },
    )
    await vi.waitFor(() => expect(names(events)).toContain('question_request'))
    expect(events.find((event) => event.event === 'question_request')?.subtaskId).toBe(
      'toolu_agent',
    )
    controller.abort()
    await vi.waitFor(() => expect(names(events)).toContain('extension_resolved'))
    expect(events.find((event) => event.event === 'extension_resolved')?.subtaskId).toBe(
      'toolu_agent',
    )
  })

  it('stops one subagent by the agentId its taskId maps to', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()
    sdk.last.emitAgentStarted(AGENT, 'toolu_agent')
    await vi.waitFor(() => expect(names(events)).toContain('subtask_update'))

    await runtime.stopSubtask('toolu_agent')
    expect(sdk.last.stoppedTasks).toEqual([AGENT])
    // Not one we know: nothing is sent on a guess.
    await expect(runtime.stopSubtask('toolu_unknown')).rejects.toThrow(/toolu_unknown/)
    expect(sdk.last.stoppedTasks).toEqual([AGENT])
  })

  it('gives up on a stop the CLI never answers', async () => {
    const { runtime, events, sdk } = build({}, { controlRequestMs: 20 })
    sdk.prepare = (query) => {
      query.stopTask = () => new Promise<void>(() => undefined)
    }
    await runtime.start()
    sdk.last.emitAgentStarted(AGENT, 'toolu_agent')
    await vi.waitFor(() => expect(names(events)).toContain('subtask_update'))

    await expect(runtime.stopSubtask('toolu_agent')).rejects.toThrow(/stopTask/)
  })
})

describe('ClaudeSessionRuntime prompt content', () => {
  it('sends an image attachment as a base64 content block', async () => {
    const { runtime, sdk } = build()
    await runtime.start()

    const turn = runtime.prompt({
      prompt: {
        text: 'what is this',
        blocks: [
          { type: 'text', text: 'what is this' },
          { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        ],
      },
    })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    expect(sdk.last.prompts[0]?.message.content).toEqual([
      { type: 'text', text: 'what is this' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ])
    sdk.last.emitResult()
    await turn
  })

  it('advertises image support so the composer allows attachments', async () => {
    const { runtime, events } = build()
    await runtime.start()

    expect(
      (
        events.find((event) => event.event === 'initialized')?.data as {
          promptCapabilities?: { image?: boolean }
        }
      ).promptCapabilities,
    ).toMatchObject({ image: true })
  })

  it('refuses unsupported content before a turn is ever opened', async () => {
    const { runtime, events, sdk } = build()
    await runtime.start()

    await expect(
      runtime.prompt({
        prompt: { text: '', blocks: [{ type: 'audio', mimeType: 'audio/wav', data: 'AAAA' }] },
      }),
    ).rejects.toThrow(/audio/)
    // Nothing dispatched and nothing announced: a started turn that never runs
    // is worse than a visible, attributable failure.
    expect(sdk.last.prompts).toHaveLength(0)
    expect(names(events)).not.toContain('prompt_started')
  })
})

describe('ClaudeSessionRuntime rebindThread', () => {
  it('rekeys the brokers so its own settlement still matches', async () => {
    const { runtime, permissions, interactions } = build()
    await runtime.start()
    const permissionRekey = vi.spyOn(permissions, 'rekeyThread')
    const interactionRekey = vi.spyOn(interactions, 'rekeyThread')

    runtime.rebindThread('session-thread', 'workspace-1')

    expect(runtime.threadId).toBe('session-thread')
    // Requests parked under the old id would never be matched by the
    // `settleThread` this runtime issues on exit, and the caller would wait
    // out the broker's five-minute timeout for a process that is gone.
    expect(permissionRekey).toHaveBeenCalledWith(
      'claude',
      'thread-1',
      'session-thread',
      'workspace-1',
    )
    expect(interactionRekey).toHaveBeenCalledWith(
      'claude',
      'thread-1',
      'session-thread',
      'workspace-1',
    )
  })
})

describe('ClaudeSessionRuntime catalogs', () => {
  /** Two rows in the CLI's own order — `default` first, which is what an
   * unanchored composer falls back to. */
  const MODELS = [
    {
      value: 'default',
      displayName: 'Default (recommended)',
      description: 'Sonnet 5 · Efficient',
      resolvedModel: 'claude-sonnet-5',
      supportsEffort: true,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      supportsAutoMode: true,
    },
    {
      value: 'opus',
      displayName: 'Opus',
      description: 'Opus 5 · Best for everyday tasks',
      resolvedModel: 'claude-opus-5',
      supportsEffort: true,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      supportsFastMode: true,
      supportsAutoMode: true,
    },
    // Haiku is the shape that matters: no effort, no fast mode, and the CLI
    // rejects `auto` on it outright.
    { value: 'haiku', displayName: 'Haiku', description: 'Haiku 4.5 · Fastest' },
  ]
  const withModels = (spec: Partial<SessionRuntimeSpec> = {}) => {
    const built = build(spec)
    built.sdk.initialize = {
      ...built.sdk.initialize,
      models: MODELS,
    } as typeof built.sdk.initialize
    return built
  }
  /** The *latest* matching event: a model change now republishes the mode
   * listing too, so the first `current_mode_update` is not the one under
   * test. */
  const dataFor = (events: BackendEvent[], event: string) =>
    [...events].reverse().find((candidate) => candidate.event === event)?.data as any

  it('publishes both catalogs on session_created, anchored to the launch model', async () => {
    const { runtime, events, sdk } = withModels()

    await runtime.start()

    const created = dataFor(events, 'session_created')
    expect(created.models.availableModels).toMatchObject([
      { id: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-sonnet-5' },
      { id: 'opus', displayName: 'Opus', supportsFastMode: true },
      { id: 'haiku', displayName: 'Haiku' },
    ])
    // Haiku reports no effort levels at all, which has to survive as absence
    // rather than become an empty picker.
    expect(created.models.availableModels[1].effortLevels).toHaveLength(5)
    expect(created.models.availableModels[2].effortLevels).toBeUndefined()
    // Nothing was asked for, so the CLI chose — which is exactly what its
    // `default` row means. Reporting it is honest, not a placeholder.
    expect(created.models.currentModelId).toBe('default')
    // The mode is never left to the CLI: its `default` asks before every
    // tool, so a session nobody picked a mode for starts in bypass.
    expect(created.modes.currentModeId).toBe('full-access')
    expect(sdk.last.options.permissionMode).toBe('bypassPermissions')
    // The `default` row supports the classifier, so nothing is filtered: the
    // four shared levels.
    expect(created.modes.availableModes.map((m: { id: string }) => m.id)).toEqual([
      'full-access',
      'auto',
      'accept-edits',
      'supervised',
    ])
  })

  it('reports the launch selection rather than the CLI default', async () => {
    // The bug this fixes: a session launched on Opus published no model at
    // all, so the composer showed "Default (recommended)" and sent that back.
    const { runtime, events } = withModels({
      desiredConfig: { modelId: 'opus', modeId: 'accept-edits' },
    })

    await runtime.start()

    const created = dataFor(events, 'session_created')
    expect(created.models.currentModelId).toBe('opus')
    expect(created.modes.currentModeId).toBe('accept-edits')
  })

  it('carries the catalog on every update, not just the id', async () => {
    // Both the chrome reducer and the renderer *replace* their listing from
    // this payload rather than merging into it, so a bare id empties the
    // picker the first time the user switches.
    const { runtime, events } = withModels()
    await runtime.start()

    await runtime.setModel('opus')
    await runtime.setMode('accept-edits')

    const model = dataFor(events, 'current_model_update')
    expect(model.currentModelId).toBe('opus')
    expect(model.availableModels).toHaveLength(3)
    const mode = dataFor(events, 'current_mode_update')
    expect(mode.currentModeId).toBe('accept-edits')
    expect(mode.availableModes?.map((entry: { id: string }) => entry.id)).toContain('full-access')
  })

  it('reports an empty model catalog rather than inventing one', async () => {
    const { runtime, events } = build()

    await runtime.start()

    const created = dataFor(events, 'session_created')
    expect(created.models.availableModels).toEqual([])
    expect(created.models.currentModelId).toBeUndefined()
    // Modes are static, so they survive a CLI that reports no models at all —
    // and with no model to gate on, nothing is filtered out.
    expect(created.modes.availableModes).toHaveLength(4)
  })
})

describe('ClaudeSessionRuntime settings', () => {
  const MODELS = [
    {
      value: 'opus',
      displayName: 'Opus',
      supportsEffort: true,
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      supportsFastMode: true,
      supportsAutoMode: true,
    },
    { value: 'haiku', displayName: 'Haiku' },
  ]
  const withModels = (spec: Partial<SessionRuntimeSpec> = {}) => {
    const built = build(spec)
    built.sdk.initialize = {
      ...built.sdk.initialize,
      models: MODELS,
      output_style: 'default',
      available_output_styles: ['default', 'Explanatory', 'Learning'],
    } as typeof built.sdk.initialize
    return built
  }
  const optionIds = (runtime: { applied?: { options: ReadonlyMap<string, unknown> } }) => [
    ...(runtime.applied?.options.keys() ?? []),
  ]

  it('writes effort through the flag-settings layer', async () => {
    const { runtime, sdk } = withModels({ desiredConfig: { modelId: 'opus' } })
    await runtime.start()

    await runtime.setConfigOption('effort', 'xhigh')

    expect(sdk.last.flagSettings).toContainEqual({ effortLevel: 'xhigh' })
  })

  it('refuses an effort level the selected model does not offer', async () => {
    // The write would succeed at the CLI and silently do nothing: Haiku has no
    // effort support at all, so the only place this can be caught is here.
    const { runtime, sdk } = withModels({ desiredConfig: { modelId: 'haiku' } })
    await runtime.start()

    await expect(runtime.setConfigOption('effort', 'high')).rejects.toThrow(/does not accept/)
    expect(sdk.last.flagSettings).toEqual([])
  })

  it('sends effort as a launch option rather than a write after the fact', async () => {
    // The first turn would otherwise run at the CLI's default depth.
    const { runtime, sdk } = withModels({
      desiredConfig: { modelId: 'opus', values: { effort: 'high' } },
    })
    await runtime.start()

    expect(sdk.last.options.effort).toBe('high')
  })

  it('opts into fast mode explicitly, and only on a model that takes it', async () => {
    // An SDK consumer never inherits the interactive preference — the CLI
    // reports `sdk_opt_in_required` until this write lands.
    const { runtime, sdk } = withModels({
      desiredConfig: { modelId: 'opus', values: { fast_mode: true } },
    })
    await runtime.start()

    expect(sdk.last.flagSettings).toContainEqual({ fastMode: true })
  })

  it('drops a remembered fast mode on a model without support', async () => {
    const { runtime, sdk } = withModels({
      desiredConfig: { modelId: 'haiku', values: { fast_mode: true } },
    })
    await runtime.start()

    expect(sdk.last.flagSettings).toEqual([])
    expect(optionIds(runtime)).not.toContain('fast_mode')
  })

  it('validates output style against the CLI, which does not validate at all', async () => {
    // `applyFlagSettings({outputStyle: 'NotAStyle'})` is accepted and becomes
    // the session's current style, so this is the only check there is.
    const { runtime, sdk } = withModels()
    await runtime.start()

    await runtime.setConfigOption('output_style', 'Explanatory')
    expect(sdk.last.flagSettings).toContainEqual({ outputStyle: 'Explanatory' })

    await expect(runtime.setConfigOption('output_style', 'NotAStyle')).rejects.toThrow(
      /no output style/,
    )
  })

  it('reshapes the settings block when the model changes', async () => {
    const { runtime } = withModels({ desiredConfig: { modelId: 'opus' } })
    await runtime.start()
    expect(optionIds(runtime)).toEqual(
      expect.arrayContaining(['effort', 'fast_mode', 'output_style']),
    )

    await runtime.setModel('haiku')

    // Haiku takes neither, and leaving stale rows behind would offer settings
    // the model ignores.
    expect(optionIds(runtime)).not.toContain('effort')
    expect(optionIds(runtime)).not.toContain('fast_mode')
    expect(optionIds(runtime)).toContain('output_style')
  })

  it('filters auto mode out for a model the CLI would reject it on', async () => {
    const { runtime, events } = withModels({ desiredConfig: { modelId: 'haiku' } })
    await runtime.start()

    const created = [...events].reverse().find((e) => e.event === 'session_created')?.data as any
    expect(created.modes.availableModes.map((m: { id: string }) => m.id)).not.toContain('auto')
    // Everything else is model-independent and must survive.
    expect(created.modes.availableModes).toHaveLength(3)
  })

  it('steps off auto mode when the new model cannot serve it', async () => {
    // Otherwise the session keeps a mode the CLI will reject on its next
    // write, and the failure surfaces on an unrelated action.
    const { runtime, sdk } = withModels({ desiredConfig: { modelId: 'opus', modeId: 'auto' } })
    await runtime.start()

    await runtime.setModel('haiku')

    expect(sdk.last.modes).toContain('bypassPermissions')
  })
})

describe('ClaudeSessionRuntime context window', () => {
  const MODELS = [
    {
      value: 'claude-opus-5-5',
      displayName: 'Opus 5.5',
      supportsEffort: true,
      supportedEffortLevels: ['low', 'high'],
    },
    { value: 'haiku', displayName: 'Haiku', description: 'Haiku 4.5 · Fastest for quick answers' },
  ]
  const withModels = (spec: Partial<SessionRuntimeSpec> = {}) => {
    const built = build(spec)
    built.sdk.initialize = {
      ...built.sdk.initialize,
      models: MODELS,
    } as typeof built.sdk.initialize
    return built
  }
  const contextOption = (runtime: { applied?: { options: ReadonlyMap<string, unknown> } }) =>
    runtime.applied?.options.get('context_window') as
      { currentValue: string; description: string } | undefined
  const windowOf = (sdk: FakeClaudeSdk, tokens: number) => {
    sdk.last.contextUsage = { ...sdk.last.contextUsage, maxTokens: tokens, rawMaxTokens: tokens }
  }

  it('offers the choice only on a model that has both windows', async () => {
    const { runtime } = withModels({ desiredConfig: { modelId: 'claude-opus-5-5' } })
    await runtime.start()
    expect(contextOption(runtime)).toBeDefined()

    await runtime.setModel('haiku')
    expect(contextOption(runtime)).toBeUndefined()
  })

  it("marks neither window until one is chosen, and says the size of Claude Code's own", async () => {
    const { runtime, events, sdk } = withModels({ desiredConfig: { modelId: 'claude-opus-5-5' } })
    await runtime.start()
    expect(contextOption(runtime)).toMatchObject({
      currentValue: '',
      description: expect.stringContaining('its own default'),
    })

    // Claude Code settles on 400K in the first turn.
    windowOf(sdk, 400_000)
    const turn = runtime.prompt({ prompt: { text: 'hi', blocks: [] } })
    await vi.waitFor(() => expect(sdk.last.prompts).toHaveLength(1))
    sdk.last.emitResult()
    await turn

    await vi.waitFor(() => expect(names(events)).toContain('config_option_update'))
    expect(contextOption(runtime)).toMatchObject({
      currentValue: '',
      description: expect.stringContaining('using 400K'),
    })
  })

  it('asks for 1M by suffix, clearing the 200K switch first', async () => {
    const { runtime, sdk } = withModels({ desiredConfig: { modelId: 'claude-opus-5-5' } })
    await runtime.start()
    windowOf(sdk, 1_000_000)

    await runtime.setConfigOption('context_window', '1m')

    // Without the compact window Claude Code would still compact at 400K.
    expect(sdk.last.flagSettings).toContainEqual({
      env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: '0', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' },
    })
    expect(sdk.last.models.at(-1)).toBe('claude-opus-5-5[1m]')
    expect(contextOption(runtime)?.currentValue).toBe('1m')
    // The composer's model stays the catalog id; only the CLI sees the suffix.
    expect(runtime.applied?.options.get('model')).toMatchObject({ currentValue: 'claude-opus-5-5' })
  })

  it('holds a model to 200K through the CLI switch, dropping the suffix first', async () => {
    const { runtime, sdk } = withModels({ desiredConfig: { modelId: 'claude-opus-5-5' } })
    await runtime.start()
    windowOf(sdk, 1_000_000)
    await runtime.setConfigOption('context_window', '1m')
    windowOf(sdk, 200_000)

    await runtime.setConfigOption('context_window', '200k')

    // The CLI refuses a `[1m]` id while the switch is on, so the order matters.
    expect(sdk.last.models.at(-1)).toBe('claude-opus-5-5')
    expect(sdk.last.flagSettings.at(-1)).toEqual({
      env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '' },
    })
    expect(contextOption(runtime)?.currentValue).toBe('200k')
  })

  it('reports the window in force when a change half lands', async () => {
    const { runtime, sdk } = withModels({ desiredConfig: { modelId: 'claude-opus-5-5' } })
    await runtime.start()
    windowOf(sdk, 1_000_000)
    await runtime.setConfigOption('context_window', '1m')
    // The suffix comes off, then the 200K switch is refused.
    sdk.last.flagSettingsError = new Error('settings refused')

    await expect(runtime.setConfigOption('context_window', '200k')).rejects.toThrow(/refused/)

    // The suffix stays off for later model writes: it went with the request.
    expect(sdk.last.models.at(-1)).toBe('claude-opus-5-5')
    sdk.last.flagSettingsError = undefined
    await runtime.setModel('claude-opus-5-5')
    expect(sdk.last.models.at(-1)).toBe('claude-opus-5-5')
  })

  it('keeps the chosen window across a model switch', async () => {
    const { runtime, sdk } = withModels({ desiredConfig: { modelId: 'claude-opus-5-5' } })
    await runtime.start()
    await runtime.setConfigOption('context_window', '1m')

    await runtime.setModel('haiku')
    // Haiku has no 1M window, so it is never asked for one.
    expect(sdk.last.models.at(-1)).toBe('haiku')
    await runtime.setModel('claude-opus-5-5')
    expect(sdk.last.models.at(-1)).toBe('claude-opus-5-5[1m]')
  })

  it('applies a remembered window at launch, before any turn', async () => {
    const { runtime, sdk } = withModels({
      desiredConfig: { modelId: 'claude-opus-5-5', values: { context_window: '1m' } },
    })
    await runtime.start()

    expect(sdk.last.models).toContain('claude-opus-5-5[1m]')
    expect(sdk.last.prompts).toHaveLength(0)
  })

  it('does not switch models again for a window already in force', async () => {
    const { runtime, sdk } = withModels({ desiredConfig: { modelId: 'claude-opus-5-5' } })
    await runtime.start()
    windowOf(sdk, 1_000_000)
    await runtime.setConfigOption('context_window', '1m')
    const writes = sdk.last.models.length

    // What happens before every prompt.
    await runtime.applyDesiredConfig({ values: { context_window: '1m' } })

    expect(sdk.last.models).toHaveLength(writes)
  })

  it('asks once for a window the CLI does not give, and never shows it as another', async () => {
    const { runtime, sdk } = withModels({ desiredConfig: { modelId: 'claude-opus-5-5' } })
    await runtime.start()
    windowOf(sdk, 400_000)
    await runtime.setConfigOption('context_window', '1m')
    expect(contextOption(runtime)).toMatchObject({
      currentValue: '',
      description: expect.stringContaining('using 400K'),
    })
    const writes = [sdk.last.models.length, sdk.last.flagSettings.length]

    await runtime.applyDesiredConfig({ values: { context_window: '1m' } })

    expect([sdk.last.models.length, sdk.last.flagSettings.length]).toEqual(writes)
  })

  it('judges a model the CLI did not list by its own name', async () => {
    const { runtime, sdk } = withModels({ desiredConfig: { modelId: 'claude-opus-5-5' } })
    await runtime.start()
    await runtime.setConfigOption('context_window', '1m')

    // Not a row, so the first one, which has the choice, must not speak for it.
    await runtime.setModel('claude-haiku-4-5')
    expect(sdk.last.models.at(-1)).toBe('claude-haiku-4-5')
    expect(contextOption(runtime)).toBeUndefined()

    await runtime.setModel('claude-opus-4-8')
    expect(sdk.last.models.at(-1)).toBe('claude-opus-4-8[1m]')
    expect(contextOption(runtime)).toBeDefined()
  })

  it('refuses a window the model does not have', async () => {
    const { runtime } = withModels({ desiredConfig: { modelId: 'haiku' } })
    await runtime.start()

    await expect(runtime.setConfigOption('context_window', '1m')).rejects.toThrow(
      /no context window choice/,
    )
    await expect(runtime.setConfigOption('context_window', '2m')).rejects.toThrow(
      /no "2m" context window/,
    )
  })
})
