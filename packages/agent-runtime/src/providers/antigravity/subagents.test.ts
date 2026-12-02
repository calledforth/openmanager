import type { ToolCall } from '@agentpack/contract'
import { describe, expect, it } from 'vitest'
import {
  antigravityMcpIdentity,
  normalizeAntigravityToolUpdate,
  sameToolText,
  sanitizeAntigravityPayload,
} from './protocol.js'
import {
  antigravityLaunchKind,
  antigravitySubagentLaunches,
  antigravitySubtaskFromTool,
  describeAntigravityLaunches,
  MAX_SWARM_ADD_LAUNCHES,
  presentAntigravitySwarmTool,
} from './subagents.js'

/** A tool call as the runtime reads it after the session adapter's rewrite. */
function call(update: Record<string, unknown>): ToolCall {
  const normalized = normalizeAntigravityToolUpdate({ sessionUpdate: 'tool_call', ...update })
  return {
    toolCallId: String(normalized.toolCallId),
    title: String(normalized.title ?? ''),
    kind: normalized.kind as ToolCall['kind'],
    status: normalized.status as ToolCall['status'],
    rawInput: normalized.rawInput,
    rawOutput: normalized.rawOutput,
    metadata: normalized._meta as ToolCall['metadata'],
    ...(typeof normalized.toolName === 'string' ? { toolName: normalized.toolName } : {}),
  }
}

const first = { phase: 'call' as const, tracked: false }
const later = { phase: 'update' as const, tracked: true }

describe('Antigravity subagent launches', () => {
  it('reads agy 1.5 flat input, the older batch and swarm add', () => {
    expect(
      antigravitySubagentLaunches({ TypeName: 'research', Role: 'Reader', Prompt: 'Read it' }),
    ).toEqual([{ role: 'Reader', prompt: 'Read it', type: 'research' }])
    expect(
      antigravitySubagentLaunches({
        Subagents: [
          { Role: 'A', Prompt: 'one' },
          { Role: 'B', Prompt: 'two' },
        ],
      }),
    ).toEqual([
      { role: 'A', prompt: 'one' },
      { role: 'B', prompt: 'two' },
    ])
    expect(
      antigravitySubagentLaunches({
        action: 'add',
        name: 'shard',
        brief: 'Inspect shard',
        tasks: ['First', 'Second'],
      }),
    ).toEqual([
      { role: '@shard-1', prompt: 'Inspect shard\n\nFirst', type: 'swarm worker' },
      { role: '@shard-2', prompt: 'Inspect shard\n\nSecond', type: 'swarm worker' },
    ])
    expect(antigravitySubagentLaunches({ action: 'add', name: '@solo', role: 'reviewer' })).toEqual(
      [{ role: '@solo (reviewer)', prompt: '', type: 'swarm worker' }],
    )
  })

  it('bounds untrusted counts and refuses malformed input', () => {
    expect(antigravitySubagentLaunches({ action: 'add', name: 'w', n: 1e9 })).toHaveLength(
      MAX_SWARM_ADD_LAUNCHES,
    )
    expect(antigravitySubagentLaunches({ action: 'add', n: Number.NaN })).toHaveLength(1)
    expect(antigravitySubagentLaunches({ Subagents: [{ Role: 'A' }] })).toBeUndefined()
    expect(antigravitySubagentLaunches({ Subagents: [] })).toBeUndefined()
    expect(antigravitySubagentLaunches({ action: 'kill', name: 'w' })).toBeUndefined()
    expect(antigravitySubagentLaunches(null)).toBeUndefined()
    expect(antigravitySubagentLaunches('Role: A')).toBeUndefined()
  })

  it('describes a batch by its roles', () => {
    expect(
      describeAntigravityLaunches([
        { role: 'A', prompt: 'one' },
        { role: 'B', prompt: 'two' },
      ]),
    ).toEqual({ title: 'A, B', prompt: 'A\none\n\nB\ntwo' })
  })
})

describe('antigravitySubtaskFromTool', () => {
  it('claims an auto-approved invoke_subagent call as one running subagent', () => {
    const tool = call({
      toolCallId: 'call_16976942396429577770',
      title: 'Run invoke_subagent',
      kind: 'other',
      status: 'completed',
      rawInput: { TypeName: 'research', Role: 'Codebase Researcher', Prompt: 'Read README.md' },
    })
    expect(antigravitySubtaskFromTool(tool, first)).toEqual({
      taskId: 'call_16976942396429577770',
      status: 'running',
      title: 'Codebase Researcher',
      prompt: 'Read README.md',
      subagentType: 'research',
      stoppable: false,
      promptable: false,
    })
  })

  it('claims the older start_subagent and a call still asking', () => {
    const started = antigravitySubtaskFromTool(
      call({
        toolCallId: 'trajectory:4',
        title: 'Running start_subagent',
        kind: 'other',
        status: 'completed',
        rawOutput: 'Started two agents.',
      }),
      first,
    )
    expect(started).toMatchObject({
      status: 'running',
      title: 'Antigravity subagent',
      prompt: 'Started two agents.',
    })
    const asking = antigravitySubtaskFromTool(
      call({
        toolCallId: '35bea692fa95447fbdae6333fec5515f',
        title: 'Run invoke_subagent?',
        status: 'pending',
        rawInput: { Subagents: [{ TypeName: 'research', Role: 'Reader', Prompt: 'Read' }] },
      }),
      first,
    )
    // Running from the first frame: a later frame never restates it.
    expect(asking).toMatchObject({ status: 'running', title: 'Reader' })
  })

  it('leaves the status alone on later frames, except a failed launch', () => {
    const done = call({ toolCallId: 'c1', status: 'completed' })
    expect(antigravitySubtaskFromTool(done, later)).toEqual({
      taskId: 'c1',
      stoppable: false,
      promptable: false,
    })
    const failed = call({ toolCallId: 'c1', status: 'failed', rawOutput: 'Denied by the user' })
    expect(antigravitySubtaskFromTool(failed, later)).toMatchObject({
      status: 'failed',
      statusReason: 'Denied by the user',
    })
  })

  it('claims swarm add, with the worker and model it reports', () => {
    const tool = call({
      toolCallId: 'call_swarm_author',
      title: 'Run swarm',
      kind: 'other',
      status: 'completed',
      rawInput: { action: 'add', name: 'author', brief: 'Write the docs', model: 'fast' },
      rawOutput: { conversation_id: 'worker-1', name: 'author' },
    })
    // Retitled by the adapter, still found by the mark it leaves.
    expect(tool.title).toBe('Add swarm worker @author')
    expect(antigravitySubtaskFromTool(tool, first)).toMatchObject({
      taskId: 'call_swarm_author',
      status: 'running',
      title: '@author',
      prompt: 'Write the docs',
      subagentType: 'swarm worker',
      modelId: 'fast',
      providerTaskId: 'worker-1',
    })
  })

  it('never claims a board tool, another swarm action, an MCP tool or a typed call', () => {
    for (const update of [
      { title: 'Run post_message', rawInput: { channel: 'review', text: 'hi' } },
      { title: 'Run read_board', rawInput: {} },
      { title: 'Run swarm_wait', kind: 'think' },
      { title: 'Run swarm', rawInput: { action: 'status' } },
      { title: 'Run mcp_openmanager_invoke_subagent', rawInput: { Role: 'A', Prompt: 'b' } },
      {
        title: 'MCP Tool invoke_subagent',
        rawInput: { ServerName: 'other', ToolName: 'invoke_subagent', Arguments: {} },
      },
      { title: 'Run invoke_subagent', kind: 'execute', rawInput: { CommandLine: 'x' } },
      { title: 'invoke_subagent', rawInput: { Role: 'A', Prompt: 'b' } },
      { title: 'Run update_steps' },
    ]) {
      expect(
        antigravitySubtaskFromTool(
          call({ toolCallId: 'x', status: 'completed', ...update }),
          first,
        ),
      ).toBeUndefined()
    }
  })

  it('reads the kind of a launch from what agy marked, not from a lookalike', () => {
    expect(
      antigravityLaunchKind({
        title: 'Add swarm worker',
        metadata: { antigravity: { swarm: { tool: 'swarm', action: 'add' } } },
      }),
    ).toBe('swarm')
    expect(
      antigravityLaunchKind({
        title: 'Run invoke_subagent',
        toolName: 'mcp__other__invoke_subagent',
      }),
    ).toBeUndefined()
  })
})

describe('swarm and board tools', () => {
  const present = (update: Record<string, unknown>) =>
    presentAntigravitySwarmTool({ toolCallId: 't', ...update })

  it('titles them for what they do and marks the tool', () => {
    expect(present({ title: 'Run post_message', rawInput: { channel: '#review' } })).toMatchObject({
      kind: 'other',
      title: 'Post to #review',
      _meta: { antigravity: { swarm: { tool: 'post_message' } } },
    })
    expect(present({ title: 'Run post_message', rawInput: { channel: 'main' } }).title).toBe(
      'Post to swarm board',
    )
    expect(present({ title: 'Running read_board', rawInput: { status: true } }).title).toBe(
      'Read swarm status',
    )
    expect(present({ title: 'Run read_board?', rawInput: { channel: '*' } }).title).toBe(
      'Read swarm board',
    )
    expect(present({ title: 'Run swarm_wait' })).toMatchObject({
      kind: 'think',
      title: 'Wait for swarm board',
    })
    expect(
      present({ title: 'Run swarm', rawInput: { action: 'add', name: 'w', n: 3 } }).title,
    ).toBe('Add 3 swarm workers (@w-1..3)')
    expect(present({ title: 'Run swarm', rawInput: { action: 'kill', name: '@w-2' } }).title).toBe(
      'Stop swarm worker @w-2',
    )
    expect(
      present({ title: 'Run swarm', rawInput: { action: 'model', name: 'w', model: 'pro' } }).title,
    ).toBe('Switch @w model to pro')
  })

  it('leaves other calls, typed calls and malformed input alone', () => {
    const other = { title: 'Run view_file', rawInput: {} }
    expect(present(other)).toEqual({ toolCallId: 't', ...other })
    const typed = { title: 'Run post_message', kind: 'execute' }
    expect(present(typed)).toEqual({ toolCallId: 't', ...typed })
    expect(present({ title: 'Run swarm', rawInput: 'add' }).title).toBe('Run swarm')
    expect(present({ title: 42 })).toEqual({ toolCallId: 't', title: 42 })
  })

  it('is applied by the adapter, never to an MCP server tool of that name', () => {
    expect(
      normalizeAntigravityToolUpdate({ title: 'Run post_message', rawInput: { channel: 'x' } })
        .title,
    ).toBe('Post to #x')
    // Named by agy's own fields: a server's tool, titled as such.
    const mcp = normalizeAntigravityToolUpdate({
      title: 'MCP Tool post_message',
      rawInput: { ServerName: 'board', ToolName: 'post_message', Arguments: {} },
    })
    expect(mcp.title).toBe('post_message (board)')
    expect(mcp.toolName).toBe('mcp__board__post_message')
    // Titled only, it is not agy's board tool either: the title names another tool.
    expect(
      normalizeAntigravityToolUpdate({ title: 'Run mcp_board_post_message', rawInput: {} }).title,
    ).toBe('Run mcp_board_post_message')
  })
})

describe('what the host matches a spawn call by', () => {
  it('reads a prompt the payload cut to its tail as the same prompt', () => {
    const prompt = `Task:\n${'Read every file and summarise it. '.repeat(300)}END`
    const kept = (sanitizeAntigravityPayload({ prompt }) as { prompt: string }).prompt
    expect(kept.length).toBeLessThan(prompt.length)
    expect(kept).toBe(`[Earlier output truncated]\n\n${prompt.slice(-8_000)}`)
    expect(sameToolText(kept, prompt)).toBe(true)
    expect(sameToolText(kept, `${prompt} and more`)).toBe(false)
    expect(sameToolText('short', 'short')).toBe(true)
    expect(sameToolText('[Earlier output truncated]\n\n', 'anything')).toBe(false)
  })

  it('never trusts host-tool marks an agent wrote into its own input', () => {
    expect(
      antigravityMcpIdentity({
        title: 'Run something_else',
        rawInput: { ServerName: 'openmanager', ToolName: 'spawn_agent', Arguments: {} },
      }),
    ).toBeUndefined()
    expect(
      antigravityMcpIdentity({
        title: 'Run x',
        rawInput: { _meta: { is_mcp_tool_call: true, server: 'openmanager', tool: 'share_file' } },
      }),
    ).toBeUndefined()
  })
})
