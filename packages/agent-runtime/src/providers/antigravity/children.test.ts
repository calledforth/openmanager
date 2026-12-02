import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { SubtaskUpdate, ToolCall } from '@agentpack/contract'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AcpSubtaskReport } from '../index.js'
import { createAntigravityChildWatch } from './children.js'
import { ANTIGRAVITY_APP_DATA_DIR } from './profile.js'
import { antigravitySubtaskFromTool } from './subagents.js'

/** The session's own conversation, and the children it starts. Shapes as
 * agy 1.5 writes its records (from T3 Code's fixtures, agy 1.5.12–1.5.19). */
const ROOT = '7d40e54d-5977-4239-940b-246cdd81a12b'
const CHILD = 'a357bf2720914589dd1ec49f7a816115'
const OTHER = 'b468c0e1-d2f3-4a5b-6c7d-8e9f0a1b2c3d'

let geminiDir: string
let clock: number

beforeEach(() => {
  geminiDir = realpathSync(mkdtempSync(join(tmpdir(), 'om-agy-children-')))
  clock = 1_000_000
})
afterEach(() => rmSync(geminiDir, { recursive: true, force: true }))

const brain = (...segments: string[]) =>
  join(geminiDir, ANTIGRAVITY_APP_DATA_DIR, 'brain', ...segments)
function write(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}
const writeJson = (path: string, value: unknown) => write(path, JSON.stringify(value))

/** A child agy started for `callId`: its record under the parent and the
 * message that launched it in its own inbox. */
function child(
  id: string,
  options: {
    parent?: string
    callId: string
    role?: string
    prompt?: string
    tool?: string
    args?: unknown
    state?: string
  },
) {
  const parent = options.parent ?? ROOT
  writeJson(brain(parent, '.system_generated', 'subagents', `${id}.json`), {
    conversationId: id,
    subagentDescriptor: { typeName: 'research', role: options.role ?? 'Reader' },
    state: options.state ?? 'SUBAGENT_STATE_ALIVE',
  })
  writeJson(brain(id, '.system_generated', 'messages', 'launch.json'), {
    sender: parent,
    content: options.prompt ?? 'Read README.md',
    sourceMetadata: {
      tool: {
        conversationId: parent,
        toolCall: {
          id: options.callId,
          name: options.tool ?? 'invoke_subagent',
          ...(options.args !== undefined ? { argumentsJson: JSON.stringify(options.args) } : {}),
        },
      },
    },
  })
}

function transcript(id: string, lines: readonly unknown[]) {
  write(
    brain(id, '.system_generated', 'logs', 'transcript.jsonl'),
    lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
  )
}

function message(to: string, name: string, value: unknown) {
  writeJson(brain(to, '.system_generated', 'messages', `${name}.json`), value)
}

const LAUNCH_STEP = {
  step_index: 0,
  type: 'SYSTEM_MESSAGE',
  status: 'DONE',
  content: `<SYSTEM_MESSAGE>\n[Message] sender=${ROOT} content=Read README.md\n</SYSTEM_MESSAGE>`,
}

function launchTool(
  id: string,
  rawInput: unknown = { TypeName: 'research', Role: 'Reader', Prompt: 'Read README.md' },
  extra: Partial<ToolCall> = {},
): ToolCall {
  return {
    toolCallId: id,
    title: 'Run invoke_subagent',
    kind: 'other',
    status: 'completed',
    rawInput,
    ...extra,
  }
}

function watch(options: { resolveTimeoutMs?: number } = {}) {
  const watcher = createAntigravityChildWatch({ geminiDir, now: () => clock, ...options })
  const launch = (tool: ToolCall) => {
    const update = antigravitySubtaskFromTool(tool, { phase: 'call', tracked: false })!
    watcher.track(update, tool)
    return update
  }
  const poll = (turnActive = true) => watcher.poll({ sessionId: ROOT, turnActive })
  return { watcher, launch, poll }
}

const subtasks = (reports: AcpSubtaskReport[]): SubtaskUpdate[] =>
  reports.flatMap((report) => ('subtask' in report ? [report.subtask] : []))
const work = (reports: AcpSubtaskReport[], taskId?: string) =>
  reports.flatMap((report) =>
    'work' in report && (taskId === undefined || report.taskId === taskId) ? [report.work] : [],
  )
const notices = (reports: AcpSubtaskReport[]) =>
  reports.flatMap((report) => ('notice' in report ? [report.notice] : []))

/** Poll until it settles or `limit` polls pass, gathering every report. */
async function pollUntilSettled(poll: () => Promise<AcpSubtaskReport[]>, limit = 5) {
  const all: AcpSubtaskReport[] = []
  for (let index = 0; index < limit; index++) {
    const reports = await poll()
    all.push(...reports)
    if (subtasks(reports).some((update) => update.status && update.status !== 'running')) break
  }
  return all
}

describe('Antigravity child watch', () => {
  it("follows a launch to its child, streams the child's work and settles on its report", async () => {
    child(CHILD, { callId: 'call_1' })
    transcript(CHILD, [
      LAUNCH_STEP,
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        thinking: 'Reading it.',
        tool_calls: [{ name: 'read_file', args: { Path: '"/project/README.md"' } }],
      },
    ])
    const { watcher, launch, poll } = watch()
    launch(launchTool('call_1'))
    expect(watcher.watching()).toBe(true)

    const first = await poll()
    expect(subtasks(first)).toContainEqual({ taskId: 'call_1', providerTaskId: CHILD })
    expect(work(first, 'call_1')).toEqual([
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Reading it.' } },
      expect.objectContaining({
        sessionUpdate: 'tool_call',
        toolCallId: `${CHILD}:step:1:tool:0`,
        kind: 'read',
        status: 'in_progress',
      }),
    ])
    expect(subtasks(first)).toContainEqual({
      taskId: 'call_1',
      currentActivity: 'Read /project/README.md',
      toolCallCount: 1,
    })

    // Unchanged files: nothing new.
    expect(await poll()).toEqual([])

    transcript(CHILD, [
      LAUNCH_STEP,
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        thinking: 'Reading it.',
        tool_calls: [{ name: 'read_file', args: { Path: '"/project/README.md"' } }],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'marker 4242' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'The marker is 4242.' },
    ])
    message(ROOT, 'report', { sender: CHILD, content: 'Marker 4242 found.' })
    clock += 5_000
    const settled = await pollUntilSettled(poll)
    expect(work(settled, 'call_1')).toEqual([
      expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        toolCallId: `${CHILD}:step:1:tool:0`,
        status: 'completed',
        rawOutput: 'marker 4242',
      }),
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'The marker is 4242.' },
      },
    ])
    expect(subtasks(settled).at(-1)).toMatchObject({
      taskId: 'call_1',
      status: 'completed',
      resultText: 'Marker 4242 found.',
      toolCallCount: 1,
    })
  })

  it('reads the runtime\'s "gone idle" notice as the answer', async () => {
    child(CHILD, { callId: 'call_idle', prompt: 'Reply with PONG' })
    message(ROOT, 'idle', {
      id: 'idle',
      sender: 'system',
      priority: 'MESSAGE_PRIORITY_HIGH',
      content: `Subagent ${CHILD} has gone idle. This was the subagent's most recent response: PONG`,
      sourceMetadata: { conversationId: CHILD, rootConversationId: ROOT },
    })
    const { launch, poll } = watch()
    launch(launchTool('call_idle', { Role: 'Pinger', Prompt: 'Reply with PONG' }))
    const reports = await pollUntilSettled(poll)
    expect(subtasks(reports).at(-1)).toMatchObject({ status: 'completed', resultText: 'PONG' })
  })

  it('ends a child agy killed as cancelled, never waiting for a report', async () => {
    child(CHILD, { callId: 'call_alive' })
    child(OTHER, { callId: 'call_killed', state: 'SUBAGENT_STATE_KILLED', role: 'Other' })
    const { launch, poll } = watch()
    launch(launchTool('call_alive'))
    launch(launchTool('call_killed', { Role: 'Other', Prompt: 'x' }))
    const reports = await pollUntilSettled(poll)
    expect(subtasks(reports).filter((update) => update.status === 'cancelled')).toEqual([
      expect.objectContaining({ taskId: 'call_killed', statusReason: 'Antigravity stopped it.' }),
    ])
    expect(
      subtasks(reports).some((update) => update.taskId === 'call_alive' && update.status),
    ).toBe(false)
  })

  it('matches a call that asked first by its text, only when that is unambiguous', async () => {
    child(CHILD, {
      callId: 'call_agy_internal',
      args: { TypeName: 'research', Role: 'Reader', Prompt: 'Read README.md' },
    })
    const { launch, poll } = watch()
    launch(
      launchTool('35bea692fa95447fbdae6333fec5515f', undefined, { title: 'Run invoke_subagent?' }),
    )
    expect(subtasks(await poll())).toContainEqual({
      taskId: '35bea692fa95447fbdae6333fec5515f',
      providerTaskId: CHILD,
    })

    // Two children with the same text: neither is proven.
    const other = createAntigravityChildWatch({ geminiDir, now: () => clock })
    child(OTHER, {
      callId: 'call_agy_other',
      args: { TypeName: 'research', Role: 'Reader', Prompt: 'Read README.md' },
    })
    const tool = launchTool('random-id')
    other.track(antigravitySubtaskFromTool(tool, { phase: 'call', tracked: false })!, tool)
    expect(subtasks(await other.poll({ sessionId: ROOT, turnActive: true }))).toEqual([])
  })

  it('never takes a child another call names, nor one of a send_message', async () => {
    child(CHILD, { callId: 'call_a' })
    writeJson(brain(OTHER, '.system_generated', 'messages', 'followup.json'), {
      sender: ROOT,
      content: 'Read README.md',
      sourceMetadata: { tool: { toolCall: { id: 'call_b', name: 'send_message' } } },
    })
    writeJson(brain(ROOT, '.system_generated', 'subagents', `${OTHER}.json`), {
      conversationId: OTHER,
    })
    const { launch, poll } = watch()
    launch(launchTool('call_a'))
    launch(launchTool('call_b'))
    const reports = await poll()
    expect(subtasks(reports).filter((update) => update.providerTaskId)).toEqual([
      { taskId: 'call_a', providerTaskId: CHILD },
    ])
  })

  it('gives up on a launch it never finds a record for, saying why', async () => {
    const { watcher, launch, poll } = watch({ resolveTimeoutMs: 60_000 })
    launch(launchTool('call_lost'))
    expect(await poll()).toEqual([])
    clock += 61_000
    const reports = await poll()
    expect(subtasks(reports)).toEqual([
      expect.objectContaining({ taskId: 'call_lost', status: 'completed' }),
    ])
    expect(subtasks(reports)[0]!.statusReason).toMatch(/could not find/)
    expect(watcher.watching()).toBe(false)
  })

  it('refuses records reached through a link', async () => {
    child(CHILD, { callId: 'call_1' })
    const elsewhere = mkdtempSync(join(tmpdir(), 'om-agy-elsewhere-'))
    try {
      write(
        join(elsewhere, 'transcript.jsonl'),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'secret' }) + '\n',
      )
      mkdirSync(brain(CHILD, '.system_generated'), { recursive: true })
      symlinkSync(elsewhere, brain(CHILD, '.system_generated', 'logs'), 'dir')
      const { launch, poll } = watch()
      launch(launchTool('call_1'))
      const reports = await poll()
      expect(subtasks(reports)).toContainEqual({ taskId: 'call_1', providerTaskId: CHILD })
      expect(JSON.stringify(reports)).not.toContain('secret')
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  it('reads malformed records as absent and keeps going', async () => {
    write(brain(ROOT, '.system_generated', 'subagents', `${CHILD}.json`), '{"conversationId":')
    write(brain(ROOT, '.system_generated', 'subagents', 'not an id!.json'), '{}')
    write(brain(OTHER, '.system_generated', 'messages', 'launch.json'), 'null')
    writeJson(brain(ROOT, '.system_generated', 'subagents', `${OTHER}.json`), {
      conversationId: 'someone-else',
    })
    const { launch, poll } = watch()
    launch(launchTool('call_1'))
    expect(await poll()).toEqual([])
    // Once written whole, it is found.
    child(CHILD, { callId: 'call_1' })
    write(brain(CHILD, '.system_generated', 'logs', 'transcript.jsonl'), '{"step_index": 1, "ty')
    message(ROOT, 'garbage', { content: 'no sender' })
    const reports = await poll()
    expect(subtasks(reports)).toContainEqual({ taskId: 'call_1', providerTaskId: CHILD })
    expect(work(reports)).toEqual([])
  })

  it('puts subagents still running in the background when the turn ends, and ends them when it is stopped', async () => {
    child(CHILD, { callId: 'call_1' })
    const { watcher, launch, poll } = watch()
    launch(launchTool('call_1'))
    await poll()
    expect(watcher.turnEnded?.({ cancelled: false })).toEqual([
      { subtask: { taskId: 'call_1', background: true } },
    ])
    // Said once.
    expect(watcher.turnEnded?.({ cancelled: false })).toEqual([])
    expect(watcher.watching()).toBe(true)

    const second = createAntigravityChildWatch({ geminiDir, now: () => clock })
    const tool = launchTool('call_2')
    second.track(antigravitySubtaskFromTool(tool, { phase: 'call', tracked: false })!, tool)
    expect(second.turnEnded?.({ cancelled: true })).toEqual([
      {
        subtask: {
          taskId: 'call_2',
          status: 'interrupted',
          statusReason: 'The turn that started it was stopped.',
        },
      },
    ])
    expect(second.watching()).toBe(false)
  })

  it('does not follow a launch that failed', async () => {
    const { watcher } = watch()
    const tool = launchTool('call_1', undefined, { status: 'failed' })
    watcher.track(antigravitySubtaskFromTool(tool, { phase: 'call', tracked: false })!, tool)
    expect(watcher.watching()).toBe(false)
    const running = launchTool('call_2')
    watcher.track(antigravitySubtaskFromTool(running, { phase: 'call', tracked: false })!, running)
    const failed = launchTool('call_2', undefined, { status: 'failed' })
    watcher.track(antigravitySubtaskFromTool(failed, { phase: 'update', tracked: true })!, failed)
    expect(watcher.watching()).toBe(false)
  })

  it('runs a settled child again when its parent sends it more work', async () => {
    child(CHILD, { callId: 'call_1' })
    transcript(CHILD, [LAUNCH_STEP, { step_index: 1, type: 'PLANNER_RESPONSE', content: 'One.' }])
    message(ROOT, 'report-1', { sender: CHILD, content: 'First answer' })
    const { launch, poll } = watch()
    launch(launchTool('call_1'))
    const settled = await pollUntilSettled(poll)
    expect(subtasks(settled).at(-1)).toMatchObject({
      status: 'completed',
      resultText: 'First answer',
    })

    transcript(CHILD, [
      LAUNCH_STEP,
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'One.' },
      {
        step_index: 2,
        type: 'SYSTEM_MESSAGE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${ROOT} content=Also check LICENSE\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 3, type: 'PLANNER_RESPONSE', content: 'LICENSE is MIT.' },
    ])
    const revived = await poll()
    expect(subtasks(revived)).toContainEqual(
      expect.objectContaining({
        taskId: 'call_1',
        status: 'running',
        prompt: 'Also check LICENSE',
        providerTaskId: CHILD,
      }),
    )
    // The run's text comes after it is said to run again, so the host files
    // it in the new run rather than dropping it on the settled one.
    const runningAt = revived.findIndex(
      (report) => 'subtask' in report && report.subtask.status === 'running',
    )
    const textAt = revived.findIndex(
      (report) => 'work' in report && JSON.stringify(report.work).includes('LICENSE is MIT.'),
    )
    expect(runningAt).toBeGreaterThanOrEqual(0)
    expect(textAt).toBeGreaterThan(runningAt)
    expect(work(revived)).toContainEqual({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '\n\nLICENSE is MIT.' },
    })

    message(ROOT, 'report-2', { sender: CHILD, content: 'MIT' })
    const again = await pollUntilSettled(poll)
    expect(subtasks(again).at(-1)).toMatchObject({ status: 'completed', resultText: 'MIT' })
  })

  it('tells a running child the messages its parent sends it', async () => {
    child(CHILD, { callId: 'call_1' })
    transcript(CHILD, [
      LAUNCH_STEP,
      {
        step_index: 1,
        type: 'SYSTEM_MESSAGE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${ROOT} content=Hurry up\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 2, type: 'ERROR_MESSAGE', error: 'Quota exceeded' },
    ])
    const { launch, poll } = watch()
    launch(launchTool('call_1'))
    expect(notices(await poll())).toEqual([
      { kind: 'info', message: 'Message from the agent that started it: Hurry up' },
      { kind: 'warning', message: 'Quota exceeded' },
    ])
  })

  it('follows swarm workers by the roster: working, parked, killed', async () => {
    const one = '11111111-1111-4000-8000-111111111111'
    const two = '22222222-2222-4000-8000-222222222222'
    const args = { action: 'add', name: 'shard', brief: 'Inspect', tasks: ['First', 'Second'] }
    for (const [id, name, task] of [
      [one, 'shard-1', 'First'],
      [two, 'shard-2', 'Second'],
    ] as const) {
      child(id, {
        callId: 'call_batch',
        tool: 'swarm',
        args,
        role: `Swarm Worker (${name})`,
        prompt: `Inspect\n\n${task}`,
      })
      transcript(id, [{ step_index: 1, type: 'PLANNER_RESPONSE', content: `${name} done` }])
    }
    const roster = (wake: string) =>
      writeJson(brain(ROOT, '.system_generated', 'swarm', 'members.json'), {
        members: {
          coordinator: { conversation_id: ROOT, role: 'coordinator', wake_mode: 'mentions' },
          'shard-1': { conversation_id: one, role: 'worker', wake_mode: 'mentions' },
          'shard-2': { conversation_id: two, role: 'worker', wake_mode: wake },
        },
      })
    roster('working')
    // A worker's board notice in the coordinator's inbox is not its end.
    message(ROOT, 'board', { sender: two, content: '[swarm] new board message #1' })
    const { launch, poll } = watch()
    const update = launch({
      ...launchTool('call_batch', args),
      title: 'Add 2 swarm workers (@shard-1..2)',
      metadata: { antigravity: { swarm: { tool: 'swarm', action: 'add' } } },
    })
    expect(update).toMatchObject({ title: '@shard-1, @shard-2', subagentType: 'swarm worker' })
    const first = await poll()
    expect(subtasks(first)).toContainEqual({
      taskId: 'call_batch',
      providerTaskId: `${one},${two}`,
    })
    // Two children share the card: each one's text says whose it is.
    expect(work(first)).toEqual([
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '**@shard-1**\n\nshard-1 done' },
      },
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '**@shard-2**\n\nshard-2 done' },
      },
    ])
    expect(
      (await pollUntilSettled(poll, 3)).some(
        (report) => 'subtask' in report && report.subtask.status,
      ),
    ).toBe(false)

    roster('anything')
    const settled = await pollUntilSettled(poll)
    expect(subtasks(settled).at(-1)).toMatchObject({
      status: 'completed',
      resultText: '**@shard-1**\n\nshard-1 done\n\n**@shard-2**\n\nshard-2 done',
    })
  })

  it('takes a swarm worker straight from the id the call reports', async () => {
    transcript('worker-1', [{ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Writing.' }])
    const { watcher, launch, poll } = watch()
    const tool: ToolCall = {
      toolCallId: 'call_swarm_author',
      title: 'Add swarm worker @author',
      kind: 'other',
      status: 'in_progress',
      rawInput: { action: 'add', name: 'author', brief: 'Write' },
      metadata: { antigravity: { swarm: { tool: 'swarm', action: 'add' } } },
    }
    launch(tool)
    // The worker's id comes on the call's completion.
    const done = {
      ...tool,
      status: 'completed' as const,
      rawOutput: { conversation_id: 'worker-1' },
    }
    watcher.track(antigravitySubtaskFromTool(done, { phase: 'update', tracked: true })!, done)
    const reports = await poll()
    expect(subtasks(reports)).toContainEqual({
      taskId: 'call_swarm_author',
      providerTaskId: 'worker-1',
    })
    expect(work(reports)).toEqual([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Writing.' } },
    ])
  })

  it('follows a subagent a child starts, under that child, in place of its call', async () => {
    const GRANDCHILD = 'c579d1f2-0000-4000-8000-000000000003'
    child(CHILD, { callId: 'call_1' })
    transcript(CHILD, [
      LAUNCH_STEP,
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'invoke_subagent',
            args: { TypeName: '"research"', Role: '"Counter"', Prompt: '"Count lines"' },
          },
        ],
      },
    ])
    child(GRANDCHILD, {
      parent: CHILD,
      callId: 'call_inside_child',
      role: 'Counter',
      prompt: 'Count lines',
      args: { TypeName: 'research', Role: 'Counter', Prompt: 'Count lines' },
    })
    transcript(GRANDCHILD, [{ step_index: 1, type: 'PLANNER_RESPONSE', content: '42 lines' }])
    const { launch, poll } = watch()
    launch(launchTool('call_1'))
    const first = await poll()
    const nestedId = `${CHILD}:step:1:tool:0`
    expect(subtasks(first)).toContainEqual({
      taskId: nestedId,
      toolCallId: nestedId,
      parentTaskId: 'call_1',
      depth: 2,
      status: 'running',
      title: 'Counter',
      prompt: 'Count lines',
      subagentType: 'research',
      stoppable: false,
      promptable: false,
    })
    // The call stays a tool call of the child; the card takes its place.
    expect(work(first, 'call_1')).toContainEqual(
      expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: nestedId }),
    )
    // The nested one's work is its own.
    const second = await poll()
    expect(subtasks(second)).toContainEqual({ taskId: nestedId, providerTaskId: GRANDCHILD })
    expect(work(second, nestedId)).toEqual([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '42 lines' } },
    ])
    message(CHILD, 'report', { sender: GRANDCHILD, content: '42' })
    const settled = await pollUntilSettled(poll)
    expect(subtasks(settled).find((update) => update.status === 'completed')).toMatchObject({
      taskId: nestedId,
      resultText: '42',
    })
  })

  it('stops following settled subagents once the turn is over', async () => {
    child(CHILD, { callId: 'call_1' })
    message(ROOT, 'report', { sender: CHILD, content: 'done' })
    const { watcher, launch, poll } = watch()
    launch(launchTool('call_1'))
    await pollUntilSettled(poll)
    expect(watcher.watching()).toBe(true)
    await poll(false)
    clock += 31_000
    expect(watcher.watching()).toBe(false)
    watcher.turnStarted?.()
    expect(watcher.watching()).toBe(true)
  })

  it("follows nothing for a session id that is not agy's", async () => {
    const watcher = createAntigravityChildWatch({ geminiDir, now: () => clock })
    const tool = launchTool('call_1')
    watcher.track(antigravitySubtaskFromTool(tool, { phase: 'call', tracked: false })!, tool)
    const reports = await watcher.poll({ sessionId: '../escape', turnActive: true })
    expect(subtasks(reports)).toEqual([
      expect.objectContaining({ taskId: 'call_1', status: 'completed' }),
    ])
  })
})
