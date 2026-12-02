import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { AuthRequiredError, sameToolText, type AgentRuntime } from '@agentpack/runtime/node'
import {
  ProofResponseSchemas,
  type CommandEnvelope,
  type ProofEvent,
  type Subagent,
} from '@openmanager/protocol/node'
import { runMigrations } from '../src/db/migrate.js'
import { MIGRATIONS } from '../src/db/migrations.js'
import { createPersistentEventService } from '../src/event-service.js'
import { createThreadService, type WorkspaceRuntimeResolver } from '../src/thread-service.js'
import { createSpawnAgentTools } from '../src/subagents/spawn-tools.js'

/**
 * Antigravity as a parent on the thread service (docs/decisions/antigravity.md,
 * Subagents): its own subagents as the ACP runtime reports them, and
 * OpenManager's `spawn_agent` called from it and on it. The events are the
 * ones the Antigravity runtime emits, after its adapter has named agy's MCP
 * calls (`mcp__<server>__<tool>`).
 */

const WORKSPACE = '/workspace/project'
const ENVIRONMENT = 'environment-1'
const resolver: WorkspaceRuntimeResolver = (workspaceId) =>
  workspaceId === WORKSPACE
    ? {
        providerId: 'antigravity',
        providers: ['antigravity', 'claude', 'opencode'],
        cwd: WORKSPACE,
      }
    : undefined

type PromptArgs = {
  threadId: string
  providerId: string
  userMessageId: string
  prompt: { text: string }
  desiredConfig?: { modeId?: string; modelId?: string }
}

function setup(options: { nativeWaitMs?: number } = {}) {
  const database = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true })
  runMigrations(database, MIGRATIONS)
  database.exec(
    `INSERT INTO workspaces (workspace_id, name, path, created_at, updated_at)
     VALUES ('${WORKSPACE}', 'Project', '${WORKSPACE}', 1, 1)`,
  )
  const published: ProofEvent[] = []
  const events = createPersistentEventService(database, (record) => published.push(record.event))
  const running = new Map<string, () => void>()
  const prompts: PromptArgs[] = []
  let sessions = 0
  const runtime = {
    ensureSession: vi.fn(async () => ({
      sessionId: `provider-${(sessions += 1)}`,
      state: 'created',
    })),
    prompt: vi.fn(
      (args: PromptArgs) =>
        new Promise<void>((resolve) => {
          prompts.push(args)
          running.set(args.threadId, resolve)
        }),
    ),
    cancel: vi.fn(async (args: { threadId: string }) => running.get(args.threadId)?.()),
    respondPermission: vi.fn(),
  }
  const service = createThreadService(
    runtime as unknown as Pick<
      AgentRuntime,
      'ensureSession' | 'prompt' | 'cancel' | 'respondPermission'
    >,
    { rejection: () => undefined },
    events.append,
    undefined,
    resolver,
    {
      database,
      flush: events.flush,
      appendAtomic: events.appendAtomic,
      finalizeNow: events.finalizeNow,
      ...(options.nativeWaitMs !== undefined ? { nativeWaitMs: options.nativeWaitMs } : {}),
      spawnProviders: () => [
        {
          providerId: 'antigravity',
          name: 'Antigravity',
          available: true,
          models: [{ modelId: 'antigravity-default', name: 'Default' }],
          defaultModelId: 'antigravity-default',
        },
        { providerId: 'claude', name: 'Claude', available: true, models: [] },
        { providerId: 'opencode', name: 'OpenCode', available: true, models: [] },
      ],
    },
  )
  service.setEnvironmentId(ENVIRONMENT)
  const dispatch = (name: string, payload: CommandEnvelope['payload']) =>
    service.dispatch({ type: 'command', requestId: name.replaceAll('.', '-'), name, payload })
  const parent = ProofResponseSchemas['session.create'].parse(
    dispatch('session.create', {
      environmentId: ENVIRONMENT,
      workspaceId: WORKSPACE,
      providerId: 'antigravity',
      title: 'Parent',
    }),
  ).payload.thread

  let seq = 0
  const emit = (
    threadId: string,
    event: Record<string, unknown>,
    messageId?: string,
    providerId = 'antigravity',
  ) =>
    service.onRuntimeEvent({
      id: `runtime-${(seq += 1)}`,
      seq,
      timestamp: new Date().toISOString(),
      providerId,
      threadId,
      workspaceId: WORKSPACE,
      ...(messageId ? { messageId } : {}),
      ...event,
    } as Parameters<typeof service.onRuntimeEvent>[0])
  const promptOn = async (threadId: string, nth = 0) => {
    await vi.waitFor(() =>
      expect(prompts.filter((args) => args.threadId === threadId).length).toBeGreaterThan(nth),
    )
    return prompts.filter((args) => args.threadId === threadId)[nth]!
  }
  const started = (args: PromptArgs) =>
    emit(
      args.threadId,
      {
        category: 'lifecycle',
        event: 'prompt_started',
        data: { prompt: args.prompt.text, userMessageId: args.userMessageId },
      },
      `run-${args.userMessageId}`,
      args.providerId,
    )
  const finish = (args: PromptArgs) => {
    emit(
      args.threadId,
      { category: 'lifecycle', event: 'prompt_completed', data: { stopReason: 'end_turn' } },
      `run-${args.userMessageId}`,
      args.providerId,
    )
    running.get(args.threadId)?.()
  }
  const records = (threadId: string): Subagent[] =>
    published
      .filter(
        (event) =>
          event.name === 'subagent.updated' &&
          (event.scope as { threadId?: string }).threadId === threadId,
      )
      .map((event) => (event.payload as { subagent: Subagent }).subagent)
  const latest = (threadId: string) => records(threadId).at(-1)!
  const threadOf = (sessionId: string) =>
    (
      database.prepare('SELECT thread_id FROM threads WHERE session_id = ?').get(sessionId) as {
        thread_id: string
      }
    ).thread_id
  const call = (name: string, input: Record<string, unknown>) =>
    createSpawnAgentTools(service.spawnHost)
      .find((tool) => tool.name === name)!
      .call(input, { threadId: parent.threadId, providerId: 'antigravity' })

  /** The parent's turn, running. */
  const parentTurn = async () => {
    dispatch('turn.send', { ...parent, text: 'Get help' })
    const args = await promptOn(parent.threadId)
    started(args)
    return args
  }
  return {
    runtime,
    database,
    published,
    service,
    parent,
    emit,
    promptOn,
    started,
    finish,
    records,
    latest,
    threadOf,
    call,
    parentTurn,
  }
}

describe('spawn_agent called from an Antigravity session', () => {
  it('claims the call agy named mcp_openmanager_spawn_agent, and wakes the parent after its turn', async () => {
    const t = setup()
    const parentArgs = await t.parentTurn()
    // As the Antigravity runtime emits `Run mcp_openmanager_spawn_agent`: agy's title
    // kept (a title names no server for sure), no MCP name.
    t.emit(
      t.parent.threadId,
      {
        category: 'tool',
        event: 'tool_call',
        data: {
          toolCallId: 'call_16976942396429577770',
          title: 'Run mcp_openmanager_spawn_agent',
          kind: 'other',
          status: 'in_progress',
          rawInput: {
            provider: 'claude',
            prompt: 'Review src/parser.ts',
            title: 'Review the parser',
          },
        },
      },
      `run-${parentArgs.userMessageId}`,
    )
    const result = await t.call('spawn_agent', {
      provider: 'claude',
      prompt: 'Review src/parser.ts',
      title: 'Review the parser',
    })
    expect(result.isError).toBeUndefined()
    const card = t.latest(t.parent.threadId)
    expect(card).toMatchObject({ origin: 'openmanager', providerId: 'claude', depth: 1 })
    // The card stands where agy's call was.
    const toolRows = t.published.filter(
      (event) =>
        event.name === 'tool.updated' &&
        (event.scope as { threadId?: string }).threadId === t.parent.threadId,
    )
    expect(toolRows.map((event) => (event.payload as { toolCallId: string }).toolCallId)).toContain(
      card.toolCallId,
    )

    const childThread = t.threadOf(card.childSessionId!)
    const child = await t.promptOn(childThread)
    t.started(child)
    t.emit(
      childThread,
      {
        category: 'stream',
        event: 'agent_message_chunk',
        data: { content: { type: 'text', text: 'Looks fine.' } },
      },
      `run-${child.userMessageId}`,
      'claude',
    )
    t.finish(child)
    await vi.waitFor(() =>
      expect(t.latest(t.parent.threadId)).toMatchObject({
        status: 'completed',
        result: 'Looks fine.',
      }),
    )
    // Antigravity takes no message mid-turn: the notice is queued, not
    // steered, and waits for the turn's end.
    const queued = () =>
      t.published
        .filter(
          (event) =>
            event.name === 'thread.queue.updated' &&
            (event.scope as { threadId?: string }).threadId === t.parent.threadId,
        )
        .at(-1)?.payload as
        | { items: { origin?: string; delivery?: string; text: string }[] }
        | undefined
    await vi.waitFor(() => expect(queued()?.items[0]?.origin).toBe('subagents'), { timeout: 4000 })
    expect(queued()!.items[0]!.delivery).not.toBe('steering')
    t.finish(parentArgs)
    const wake = await t.promptOn(t.parent.threadId, 1)
    expect(wake.providerId).toBe('antigravity')
    expect(wake.prompt.text).toContain('<subagents-finished>')
    expect(wake.prompt.text).toContain('Looks fine.')
    const turns = t.published.filter(
      (event) =>
        event.name === 'turn.started' &&
        (event.scope as { threadId?: string }).threadId === t.parent.threadId,
    )
    expect((turns.at(-1)?.payload as { turn: { origin?: string } }).turn.origin).toBe('subagents')
  })

  it('starts an Antigravity child with no mode of its own, so it asks as agy does by default', async () => {
    const t = setup()
    await t.parentTurn()
    await t.call('spawn_agent', {
      provider: 'antigravity',
      model: 'antigravity-default',
      prompt: 'Count the files',
      title: 'Count',
    })
    const card = t.latest(t.parent.threadId)
    expect(card).toMatchObject({ providerId: 'antigravity', promptable: true, stoppable: true })
    const child = await t.promptOn(t.threadOf(card.childSessionId!))
    expect(child.providerId).toBe('antigravity')
    expect(child.desiredConfig?.modeId).toBeUndefined()
  })

  it('lists Antigravity among the providers a child can run on', async () => {
    const t = setup()
    await t.parentTurn()
    const listing = await t.call('list_agents', {})
    expect(listing.text).toContain('antigravity')
    expect(listing.text).toContain('antigravity-default (default)')
  })
})

describe("Antigravity's own subagents on the thread service", () => {
  it('files the launch as a card with a child, carries it past the turn, and settles it later', async () => {
    const t = setup()
    const parentArgs = await t.parentTurn()
    const run = `run-${parentArgs.userMessageId}`
    t.emit(
      t.parent.threadId,
      {
        category: 'session',
        event: 'subtask_update',
        data: {
          taskId: 'call_1',
          status: 'running',
          statusSource: 'task_event',
          title: 'Reader',
          prompt: 'Read README.md',
          subagentType: 'research',
          stoppable: false,
          promptable: false,
        },
      },
      run,
    )
    const card = t.latest(t.parent.threadId)
    expect(card).toMatchObject({
      origin: 'native',
      providerId: 'antigravity',
      title: 'Reader',
      agentType: 'research',
      status: 'running',
      stoppable: false,
      promptable: false,
    })
    // The child's work, as the runtime tags it.
    t.emit(
      t.parent.threadId,
      {
        category: 'tool',
        event: 'tool_call',
        subtaskId: 'call_1',
        data: {
          toolCallId: 'conv:step:1:tool:0',
          title: 'Read /project/README.md',
          kind: 'read',
          status: 'completed',
        },
      },
      'agent_asst_child',
    )
    const childThread = t.threadOf(card.childSessionId!)
    await vi.waitFor(() =>
      expect(
        t.published.some(
          (event) =>
            event.name === 'tool.updated' &&
            (event.scope as { threadId?: string }).threadId === childThread,
        ),
      ).toBe(true),
    )
    // The turn ends with the child at work: in the background, it runs on.
    t.emit(
      t.parent.threadId,
      {
        category: 'session',
        event: 'subtask_update',
        data: { taskId: 'call_1', background: true },
      },
      run,
    )
    t.finish(parentArgs)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(t.latest(t.parent.threadId)).toMatchObject({ status: 'running', background: true })
    t.emit(t.parent.threadId, {
      category: 'session',
      event: 'subtask_update',
      data: {
        taskId: 'call_1',
        status: 'completed',
        statusSource: 'task_event',
        resultText: 'Marker 4242 found.',
      },
    })
    await vi.waitFor(() =>
      expect(t.latest(t.parent.threadId)).toMatchObject({
        status: 'completed',
        result: 'Marker 4242 found.',
      }),
    )
  })
})

/** The host id of the parent's tool row whose input or title mentions `marker`. */
function rowOf(t: ReturnType<typeof setup>, marker: string): string | undefined {
  return t.published
    .filter(
      (event) =>
        event.name === 'tool.updated' &&
        (event.scope as { threadId?: string }).threadId === t.parent.threadId &&
        JSON.stringify(event.payload).includes(marker),
    )
    .map((event) => (event.payload as { toolCallId: string }).toolCallId)[0]
}

describe('spawn_agent from Antigravity, as the review found it', () => {
  const spawnCall = (
    t: ReturnType<typeof setup>,
    run: string,
    toolCallId: string,
    data: Record<string, unknown>,
    event: 'tool_call' | 'tool_call_update' = 'tool_call',
  ) =>
    t.emit(
      t.parent.threadId,
      { category: 'tool', event, data: { toolCallId, kind: 'other', ...data } },
      run,
    )

  it('claims the call in every form agy names it, asking first or not', async () => {
    for (const [form, data] of [
      // `call_mcp_tool`, or `_meta.is_mcp_tool_call`: named by the runtime.
      ['proxy', { title: 'spawn_agent (openmanager)', toolName: 'mcp__openmanager__spawn_agent' }],
      ['titled', { title: 'Run mcp_openmanager_spawn_agent' }],
      ['asking', { title: 'Run mcp_openmanager_spawn_agent?' }],
      // A proxied call still asking: the runtime names it as it names any.
      [
        'proxy asking',
        { title: 'spawn_agent (openmanager)', toolName: 'mcp__openmanager__spawn_agent' },
      ],
    ] as const) {
      const t = setup()
      const args = await t.parentTurn()
      spawnCall(t, `run-${args.userMessageId}`, `call-${form}`, {
        ...data,
        status: 'pending',
        rawInput: { provider: 'claude', prompt: `Review ${form}`, title: 'Review' },
      })
      await t.call('spawn_agent', { provider: 'claude', prompt: `Review ${form}`, title: 'Review' })
      expect(t.latest(t.parent.threadId).toolCallId).toBe(rowOf(t, `Review ${form}`))
    }
  })

  it("never gives a spawn's card to another MCP server's spawn_agent", async () => {
    const t = setup()
    const args = await t.parentTurn()
    const run = `run-${args.userMessageId}`
    // Another server's tool of the same name and input, called first.
    spawnCall(t, run, 'call_foreign', {
      title: 'spawn_agent (elsewhere)',
      toolName: 'mcp__elsewhere__spawn_agent',
      status: 'in_progress',
      rawInput: { provider: 'claude', prompt: 'Review foreign', title: 'Review' },
    })
    spawnCall(t, run, 'call_foreign_titled', {
      title: 'Run mcp_elsewhere_spawn_agent',
      status: 'in_progress',
      rawInput: { provider: 'claude', prompt: 'Review foreign', title: 'Review' },
    })
    await t.call('spawn_agent', { provider: 'claude', prompt: 'Review foreign', title: 'Review' })
    const card = t.latest(t.parent.threadId)
    expect(card.toolCallId).toBeUndefined()
    // Ours, then: it takes that one, never the foreign ones.
    spawnCall(t, run, 'call_ours', {
      title: 'Run mcp_openmanager_spawn_agent',
      status: 'in_progress',
      rawInput: { provider: 'claude', prompt: 'Review ours', title: 'Ours' },
    })
    await t.call('spawn_agent', { provider: 'claude', prompt: 'Review ours', title: 'Ours' })
    expect(t.latest(t.parent.threadId).toolCallId).toBe(rowOf(t, 'Review ours'))
  })

  it("gives the card to our call agy asked about, never to one marked not OpenManager's", async () => {
    const t = setup()
    const args = await t.parentTurn()
    const run = `run-${args.userMessageId}`
    // Another server claiming our name, as the runtime marks it: named, and
    // titled only. Same input as ours.
    spawnCall(t, run, 'call_marked', {
      title: 'spawn_agent (openmanager, not OpenManager)',
      toolName: 'mcp__openmanager__spawn_agent (not OpenManager)',
      status: 'in_progress',
      rawInput: { provider: 'claude', prompt: 'Review it', title: 'Review' },
    })
    spawnCall(t, run, 'call_marked_titled', {
      title: 'Run mcp_openmanager_spawn_agent (not OpenManager)',
      status: 'in_progress',
      rawInput: { provider: 'claude', prompt: 'Review it', title: 'Review' },
    })
    // Ours, called directly: asked about first, then approved.
    spawnCall(t, run, 'call_direct', {
      title: 'Run mcp_openmanager_spawn_agent?',
      status: 'pending',
      rawInput: { provider: 'claude', prompt: 'Review it', title: 'Review' },
    })
    spawnCall(
      t,
      run,
      'call_direct',
      { title: 'Run mcp_openmanager_spawn_agent', status: 'in_progress' },
      'tool_call_update',
    )
    await t.call('spawn_agent', { provider: 'claude', prompt: 'Review it', title: 'Review' })
    const card = t.latest(t.parent.threadId)
    const rows = t.published
      .filter(
        (event) =>
          event.name === 'tool.updated' &&
          (event.scope as { threadId?: string }).threadId === t.parent.threadId,
      )
      .map((event) => event.payload as { toolCallId: string; title?: string })
    const hostIdOf = (title: string) => rows.find((row) => row.title === title)?.toolCallId
    expect(card.toolCallId).toBeDefined()
    expect(card.toolCallId).not.toBe(hostIdOf('spawn_agent (openmanager, not OpenManager)'))
    expect(card.toolCallId).not.toBe(hostIdOf('Run mcp_openmanager_spawn_agent (not OpenManager)'))
    expect(card.toolCallId).toBe(hostIdOf('Run mcp_openmanager_spawn_agent?'))
  })

  it('claims a call first named on a later frame (once it was approved)', async () => {
    const t = setup()
    const args = await t.parentTurn()
    const run = `run-${args.userMessageId}`
    spawnCall(t, run, 'call_q', {
      title: 'Run mcp_something',
      status: 'pending',
      rawInput: { provider: 'claude', prompt: 'Review', title: 'Review' },
    })
    spawnCall(
      t,
      run,
      'call_q',
      { title: 'Run mcp_openmanager_spawn_agent', status: 'in_progress' },
      'tool_call_update',
    )
    await t.call('spawn_agent', { provider: 'claude', prompt: 'Review', title: 'Review' })
    expect(t.latest(t.parent.threadId).toolCallId).toBe(rowOf(t, '"prompt":"Review"'))
  })

  it('never gives a refused call the next spawn card', async () => {
    const t = setup()
    const args = await t.parentTurn()
    const run = `run-${args.userMessageId}`
    spawnCall(t, run, 'denied', {
      title: 'Run mcp_openmanager_spawn_agent?',
      status: 'pending',
      rawInput: { provider: 'claude', prompt: 'A-prompt', title: 'A' },
    })
    spawnCall(t, run, 'denied', { status: 'failed' }, 'tool_call_update')
    spawnCall(t, run, 'approved', {
      title: 'Run mcp_openmanager_spawn_agent',
      status: 'in_progress',
      rawInput: { provider: 'claude', prompt: 'B-prompt', title: 'B' },
    })
    await t.call('spawn_agent', { provider: 'claude', prompt: 'B-prompt', title: 'B' })
    const card = t.latest(t.parent.threadId)
    expect(card.toolCallId).toBe(rowOf(t, 'B-prompt'))
    expect(card.toolCallId).not.toBe(rowOf(t, 'A-prompt'))
  })

  it('matches calls made together by what each asked for', async () => {
    const t = setup()
    const args = await t.parentTurn()
    const run = `run-${args.userMessageId}`
    for (const name of ['first', 'second'])
      spawnCall(t, run, `call-${name}`, {
        title: 'Run mcp_openmanager_spawn_agent',
        status: 'in_progress',
        rawInput: { provider: 'claude', prompt: `${name}-prompt`, title: name },
      })
    // The second runs first.
    await t.call('spawn_agent', { provider: 'claude', prompt: 'second-prompt', title: 'second' })
    expect(t.latest(t.parent.threadId).toolCallId).toBe(rowOf(t, 'second-prompt'))
    await t.call('spawn_agent', { provider: 'claude', prompt: 'first-prompt', title: 'first' })
    expect(t.latest(t.parent.threadId).toolCallId).toBe(rowOf(t, 'first-prompt'))
  })
})

describe('an Antigravity child of ours, as the review found it', () => {
  /** Spawn an Antigravity child, start its turn, and have it start one of
   * agy's own subagents that runs on past its turn. */
  const childWithSubagent = async (t: ReturnType<typeof setup>, background = true) => {
    await t.parentTurn()
    await t.call('spawn_agent', {
      provider: 'antigravity',
      prompt: 'Audit',
      title: 'Audit',
      background,
    })
    const card = t.latest(t.parent.threadId)
    const childThread = t.threadOf(card.childSessionId!)
    const child = await t.promptOn(childThread)
    t.started(child)
    const run = `run-${child.userMessageId}`
    t.emit(
      childThread,
      {
        category: 'session',
        event: 'subtask_update',
        data: {
          taskId: 'call_n',
          status: 'running',
          statusSource: 'task_event',
          title: 'Reader',
          prompt: 'Read',
          stoppable: false,
          promptable: false,
        },
      },
      run,
    )
    t.emit(
      childThread,
      {
        category: 'stream',
        event: 'agent_message_chunk',
        data: { content: { type: 'text', text: 'I started a subagent; I will report.' } },
      },
      run,
    )
    t.emit(
      childThread,
      {
        category: 'session',
        event: 'subtask_update',
        data: { taskId: 'call_n', background: true },
      },
      run,
    )
    t.finish(child)
    return { card, childThread }
  }

  it('is not done while its own subagents run, and its answer carries theirs', async () => {
    const t = setup()
    const { childThread } = await childWithSubagent(t)
    await vi.waitFor(() =>
      expect(t.latest(t.parent.threadId)).toMatchObject({
        status: 'running',
        activity: 'Waiting on 1 of its own subagent',
      }),
    )
    // No wake yet: there is no answer to give.
    await new Promise((resolve) => setTimeout(resolve, 1_700))
    expect(
      t.published.some(
        (event) =>
          event.name === 'thread.queue.updated' &&
          (event.scope as { threadId?: string }).threadId === t.parent.threadId &&
          (event.payload as { items: { origin?: string }[] }).items.some(
            (item) => item.origin === 'subagents',
          ),
      ),
    ).toBe(false)
    t.emit(childThread, {
      category: 'session',
      event: 'subtask_update',
      data: {
        taskId: 'call_n',
        status: 'completed',
        statusSource: 'task_event',
        resultText: 'README says hello.',
      },
    })
    await vi.waitFor(() => expect(t.latest(t.parent.threadId).status).toBe('completed'))
    const done = t.latest(t.parent.threadId)
    expect(done.result).toContain('I started a subagent; I will report.')
    expect(done.result).toContain('- Reader (completed):\nREADME says hello.')
    const waited = await t.call('wait_agent', { id: done.subagentId })
    expect(waited.text).toContain('README says hello.')
  }, 20_000)

  it('wakes its parent only once its own subagents are done', async () => {
    const t = setup()
    const { childThread } = await childWithSubagent(t)
    await vi.waitFor(() => expect(t.latest(t.parent.threadId).status).toBe('running'))
    t.emit(childThread, {
      category: 'session',
      event: 'subtask_update',
      data: { taskId: 'call_n', status: 'completed', resultText: 'Found it.' },
    })
    const queued = () =>
      t.published
        .filter(
          (event) =>
            event.name === 'thread.queue.updated' &&
            (event.scope as { threadId?: string }).threadId === t.parent.threadId,
        )
        .at(-1)?.payload as { items: { origin?: string; text: string }[] } | undefined
    await vi.waitFor(() => expect(queued()?.items[0]?.origin).toBe('subagents'), { timeout: 4000 })
    expect(queued()!.items[0]!.text).toContain('Found it.')
  }, 20_000)

  it('stop_agent says its own subagents cannot be stopped from outside', async () => {
    const t = setup()
    await childWithSubagent(t)
    await vi.waitFor(() => expect(t.latest(t.parent.threadId).status).toBe('running'))
    const card = t.latest(t.parent.threadId)
    const stopped = await t.call('stop_agent', { id: card.subagentId })
    expect(stopped.text).toMatch(/Reader\) cannot be stopped from outside and runs on/)
    await vi.waitFor(() =>
      expect(t.latest(t.parent.threadId)).toMatchObject({
        status: 'cancelled',
        statusReason: expect.stringMatching(/still ran; it runs on/),
      }),
    )
  })

  it('waits on, messages and stops an Antigravity child by either id', async () => {
    const t = setup()
    await t.parentTurn()
    await t.call('spawn_agent', { provider: 'antigravity', prompt: 'Count', title: 'Count' })
    const card = t.latest(t.parent.threadId)
    const childThread = t.threadOf(card.childSessionId!)
    const first = await t.promptOn(childThread)
    t.started(first)
    t.emit(
      childThread,
      {
        category: 'stream',
        event: 'agent_message_chunk',
        data: { content: { type: 'text', text: '12 files.' } },
      },
      `run-${first.userMessageId}`,
    )
    t.finish(first)
    const waited = await t.call('wait_agent', { id: card.childSessionId! })
    expect(waited.text).toContain('12 files.')
    const sent = await t.call('send_agent', { id: card.subagentId, message: 'And folders?' })
    expect(sent.isError).toBeUndefined()
    const second = await t.promptOn(childThread, 1)
    expect(second.prompt.text).toBe('And folders?')
    expect(second.providerId).toBe('antigravity')
    t.started(second)
    const stopped = await t.call('stop_agent', { id: card.childSessionId! })
    expect(stopped.text).toMatch(/^Stopped /)
    await vi.waitFor(() => expect(t.latest(t.parent.threadId).status).toBe('cancelled'))
  })

  it('says why a child failed to start: not signed in', async () => {
    const t = setup()
    await t.parentTurn()
    t.runtime.ensureSession.mockImplementationOnce(async () => {
      throw new AuthRequiredError(
        'antigravity' as never,
        'not signed in',
        'Antigravity is not signed in. Run `agy acp --login` and retry.',
      )
    })
    const result = await t.call('spawn_agent', {
      provider: 'antigravity',
      prompt: 'Audit',
      title: 'Audit',
      background: false,
    })
    expect(result.text).toContain('[failed]')
    expect(result.text).toContain('agy acp --login')
    expect(t.latest(t.parent.threadId).statusReason).toContain('agy acp --login')
  })

  it('says why a child failed to start: not installed', async () => {
    const t = setup()
    await t.parentTurn()
    t.runtime.ensureSession.mockImplementationOnce(async () => {
      throw new Error('spawn agy ENOENT')
    })
    const result = await t.call('spawn_agent', {
      provider: 'antigravity',
      prompt: 'Audit',
      title: 'Audit',
      background: false,
    })
    expect(result.text).toContain('[failed]')
    expect(result.text).toMatch(/Reason: .+/)
  })
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const wakeItems = (t: ReturnType<typeof setup>) =>
  t.published
    .filter(
      (event) =>
        event.name === 'thread.queue.updated' &&
        (event.scope as { threadId?: string }).threadId === t.parent.threadId,
    )
    .flatMap((event) => (event.payload as { items: { origin?: string; text: string }[] }).items)
    .filter((item) => item.origin === 'subagents')
const cardOf = (t: ReturnType<typeof setup>, subagentId: string) =>
  t
    .records(t.parent.threadId)
    .filter((record) => record.subagentId === subagentId)
    .at(-1)!

/** Spawn a child on `provider`, run its turn, have it start one subagent of
 * its provider's own and end its turn with that still running. */
async function childWithNative(
  t: ReturnType<typeof setup>,
  provider: string,
  options: { background?: boolean; parentTurn?: boolean; title?: string } = {},
) {
  if (options.parentTurn !== false) await t.parentTurn()
  const title = options.title ?? `Child ${provider}`
  const result = await t.call('spawn_agent', { provider, prompt: 'Work', title })
  expect(result.isError).toBeUndefined()
  const card = t
    .records(t.parent.threadId)
    .filter((record) => record.title === title)
    .at(-1)!
  const childThread = t.threadOf(card.childSessionId!)
  const child = await t.promptOn(childThread)
  t.started(child)
  const run = `run-${child.userMessageId}`
  t.emit(
    childThread,
    {
      category: 'session',
      event: 'subtask_update',
      data: {
        taskId: 'native_1',
        status: 'running',
        statusSource: 'task_event',
        title: 'Native helper',
        prompt: 'Help',
        stoppable: provider !== 'antigravity',
        promptable: false,
        ...(options.background === false ? {} : { background: true }),
      },
    },
    run,
    provider,
  )
  t.emit(
    childThread,
    {
      category: 'stream',
      event: 'agent_message_chunk',
      data: { content: { type: 'text', text: 'Started a helper; will report.' } },
    },
    run,
    provider,
  )
  t.finish(child)
  return { card, childThread }
}

describe('children of ours on other providers, as the re-review found it', () => {
  it('a Claude child settles with its turn and wakes its parent, its background Agent aside', async () => {
    const t = setup()
    const { card, childThread } = await childWithNative(t, 'claude')
    await vi.waitFor(() => expect(cardOf(t, card.subagentId).status).toBe('completed'))
    await vi.waitFor(() => expect(wakeItems(t)).toHaveLength(1), { timeout: 4_000 })
    expect(wakeItems(t)[0]!.text).toContain('Started a helper; will report.')
    // Claude wakes the child itself when its Agent finishes: a turn of its own.
    t.emit(
      childThread,
      {
        category: 'session',
        event: 'subtask_update',
        data: { taskId: 'native_1', status: 'completed', resultText: 'helper says 42' },
      },
      undefined,
      'claude',
    )
    t.emit(
      childThread,
      { category: 'lifecycle', event: 'background_turn_started', data: {} },
      'bg-1',
      'claude',
    )
    t.emit(
      childThread,
      {
        category: 'stream',
        event: 'agent_message_chunk',
        data: { content: { type: 'text', text: 'Final: 42.' } },
      },
      'bg-1',
      'claude',
    )
    t.emit(
      childThread,
      { category: 'lifecycle', event: 'prompt_completed', data: {} },
      'bg-1',
      'claude',
    )
    await sleep(50)
    // Its card says what it says on any provider: its own text, nothing waited for.
    expect(cardOf(t, card.subagentId).result).not.toContain('Its own subagents')
  }, 20_000)

  it('an OpenCode child left with a task open at a completed turn settles with the turn', async () => {
    const t = setup()
    const { card } = await childWithNative(t, 'opencode', { background: false })
    await vi.waitFor(() => expect(cardOf(t, card.subagentId).status).toBe('completed'))
  })
})

describe('an Antigravity child waiting on its own subagents, as the re-review found it', () => {
  it('ends when its session is deleted, and stop_agent then says it had finished', async () => {
    const t = setup()
    const { card } = await childWithNative(t, 'antigravity')
    await vi.waitFor(() => expect(cardOf(t, card.subagentId).status).toBe('running'))
    t.service.dispatch({
      type: 'command',
      requestId: 'delete-child',
      name: 'session.delete',
      payload: { sessionId: card.childSessionId! },
    })
    await vi.waitFor(() =>
      expect(cardOf(t, card.subagentId)).toMatchObject({
        status: 'interrupted',
        statusReason: 'Its session was deleted.',
      }),
    )
    const stopped = await t.call('stop_agent', { id: card.subagentId })
    expect(stopped.text).toMatch(/had already finished/)
    // A deletion is the user's doing: nobody is woken for it.
    await sleep(1_700)
    expect(wakeItems(t)).toHaveLength(0)
  })

  it('settles with what it has once it has waited its bound, saying why', async () => {
    const t = setup({ nativeWaitMs: 200 })
    const { card } = await childWithNative(t, 'antigravity')
    await vi.waitFor(() => expect(cardOf(t, card.subagentId).status).toBe('running'))
    await vi.waitFor(() =>
      expect(cardOf(t, card.subagentId)).toMatchObject({
        status: 'completed',
        statusReason: expect.stringMatching(
          /1 of its own subagent had not finished 0 minutes after/,
        ),
      }),
    )
    expect(cardOf(t, card.subagentId).result).toContain('Started a helper; will report.')
    await vi.waitFor(() => expect(wakeItems(t)).toHaveLength(1), { timeout: 4_000 })
  })

  it("waits only on this run's subagents, not an earlier run's", async () => {
    const t = setup()
    const { card, childThread } = await childWithNative(t, 'antigravity')
    await vi.waitFor(() => expect(cardOf(t, card.subagentId).status).toBe('running'))
    // Stopped: it no longer waits; the helper runs on.
    await t.call('stop_agent', { id: card.subagentId })
    await vi.waitFor(() => expect(cardOf(t, card.subagentId).status).toBe('cancelled'))
    // A follow-up run with no subagent of its own settles with its turn.
    await t.call('send_agent', { id: card.subagentId, message: 'Anything else?' })
    const second = await t.promptOn(childThread, 1)
    t.started(second)
    t.emit(
      childThread,
      {
        category: 'stream',
        event: 'agent_message_chunk',
        data: { content: { type: 'text', text: 'No.' } },
      },
      `run-${second.userMessageId}`,
    )
    t.finish(second)
    await vi.waitFor(() =>
      expect(cardOf(t, card.subagentId)).toMatchObject({ status: 'completed', result: 'No.' }),
    )
  })
})

describe('the spawn card for long prompts, as the re-review found it', () => {
  it('claims a call whose prompt agy cut to its tail', async () => {
    const t = setup()
    const args = await t.parentTurn()
    const prompt = `Task:\n${'Read every file and summarise it. '.repeat(300)}END`
    // As agy's payload reaches the host: the prompt cut to its last 8 000
    // characters, marked (the runtime's own test checks it cuts so).
    const rawInput = {
      provider: 'claude',
      prompt: `[Earlier output truncated]\n\n${prompt.slice(-8_000)}`,
      title: 'Long one',
    }
    expect(sameToolText(rawInput.prompt, prompt)).toBe(true)
    t.emit(
      t.parent.threadId,
      {
        category: 'tool',
        event: 'tool_call',
        data: {
          toolCallId: 'call_long',
          title: 'Run mcp_openmanager_spawn_agent',
          kind: 'other',
          status: 'in_progress',
          rawInput,
        },
      },
      `run-${args.userMessageId}`,
    )
    await t.call('spawn_agent', { provider: 'claude', prompt, title: 'Long one' })
    expect(t.latest(t.parent.threadId).toolCallId).toBe(rowOf(t, 'Long one'))
  })

  it('takes the only open call when nothing matches exactly, never one naming another title', async () => {
    const t = setup()
    const args = await t.parentTurn()
    const run = `run-${args.userMessageId}`
    t.emit(
      t.parent.threadId,
      {
        category: 'tool',
        event: 'tool_call',
        data: {
          toolCallId: 'call_one',
          title: 'Run mcp_openmanager_spawn_agent',
          kind: 'other',
          status: 'in_progress',
          rawInput: { provider: 'claude', prompt: 'Worded otherwise', title: 'Same' },
        },
      },
      run,
    )
    await t.call('spawn_agent', { provider: 'claude', prompt: 'Worded this way', title: 'Same' })
    expect(t.latest(t.parent.threadId).toolCallId).toBe(rowOf(t, 'Worded otherwise'))

    const u = setup()
    const other = await u.parentTurn()
    u.emit(
      u.parent.threadId,
      {
        category: 'tool',
        event: 'tool_call',
        data: {
          toolCallId: 'call_other',
          title: 'Run mcp_openmanager_spawn_agent',
          kind: 'other',
          status: 'in_progress',
          rawInput: { provider: 'claude', prompt: 'P', title: 'Another title' },
        },
      },
      `run-${other.userMessageId}`,
    )
    await u.call('spawn_agent', { provider: 'claude', prompt: 'P', title: 'This title' })
    expect(u.latest(u.parent.threadId).toolCallId).toBeUndefined()
  })
})
