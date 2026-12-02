import { describe, expect, it } from 'vitest'
import {
  deliveredMessage,
  parseTranscriptLine,
  transcriptEntries,
  type TranscriptStep,
} from './transcript.js'

/** Lines as agy 1.5 writes a child's transcript (from T3 Code's fixtures). */
const LINES = [
  {
    step_index: 0,
    source: 'SYSTEM',
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    content:
      'The following is a <SYSTEM_MESSAGE>...\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T01:33:44Z sender=root priority=MESSAGE_PRIORITY_HIGH content=Read README.md and fix the typo\n</SYSTEM_MESSAGE>',
  },
  {
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    thinking: 'Inspect README.md first.',
    tool_calls: [
      { name: 'read_file', args: { Path: '"/project/README.md"' } },
      {
        name: 'edit_file',
        args: { Path: '"/project/README.md"', Target: '"teh"', Replacement: '"the"' },
      },
      {
        name: 'run_command',
        args: { CommandLine: '"npm test"', Cwd: '"/project"', toolSummary: '"Run tests"' },
      },
      { name: 'grep_search', args: { Query: '"marker"', SearchPath: '"/project/src"' } },
      { name: 'search_web', args: { query: '"antigravity acp"' } },
      { name: 'read_url_content', args: { Url: '"https://example.com/docs"' } },
    ],
  },
  {
    step_index: 2,
    type: 'GENERIC',
    status: 'DONE',
    content:
      'Created At: 2026-11-26T02:33:46+01:00\nCompleted At: 2026-11-26T02:33:47+01:00\n1: teh readme',
  },
  { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'Edited README.md' },
  {
    step_index: 4,
    type: 'GENERIC',
    status: 'ERROR',
    error: 'Command exited with code 1',
    content: 'Created At: 2026-11-26T02:33:48+01:00\nEncountered error',
  },
  { step_index: 5, type: 'GENERIC', status: 'DONE', content: 'src/index.ts:10:marker' },
  { step_index: 6, type: 'GENERIC', status: 'DONE', content: 'See https://example.com/acp' },
  // No result for read_url_content yet.
  {
    step_index: 8,
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    content: '<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>',
  },
  {
    step_index: 9,
    type: 'SYSTEM_MESSAGE',
    status: 'DONE',
    content:
      '<SYSTEM_MESSAGE>\n[Message] sender=root priority=MESSAGE_PRIORITY_HIGH content=Also check CHANGELOG.md\n</SYSTEM_MESSAGE>',
  },
  { step_index: 10, type: 'CHECKPOINT', status: 'DONE' },
  {
    step_index: 11,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    content: 'Fixed the typo in README.md and checked CHANGELOG.md.',
  },
  { step_index: 12, type: 'ERROR_MESSAGE', status: 'ERROR', error: 'Transient warning' },
]

const steps = (lines: readonly unknown[]): TranscriptStep[] =>
  lines.flatMap((line) => {
    const step = parseTranscriptLine(JSON.stringify(line))
    return step ? [step] : []
  })

describe('Antigravity child transcripts', () => {
  it('reads thinking, typed tool calls with their results, follow-ups, text and errors', () => {
    const entries = transcriptEntries(steps(LINES), {
      prompt: 'Read README.md and fix the typo',
      prefix: 'child:',
    })
    expect(entries.map((entry) => entry.kind)).toEqual([
      'thought',
      'tool',
      'tool',
      'tool',
      'tool',
      'tool',
      'tool',
      'message',
      'text',
      'error',
    ])
    const tools = entries.flatMap((entry) => (entry.kind === 'tool' ? [entry.update] : []))
    expect(tools[0]).toMatchObject({
      sessionUpdate: 'tool_call',
      toolCallId: 'child:step:1:tool:0',
      kind: 'read',
      title: 'Read /project/README.md',
      status: 'completed',
      rawOutput: '1: teh readme',
      locations: [{ path: '/project/README.md' }],
    })
    // An edit's bodies never reach chat.
    expect(tools[1]).toMatchObject({ kind: 'edit', status: 'completed' })
    expect(JSON.stringify(tools[1])).not.toContain('teh')
    expect(tools[2]).toMatchObject({
      kind: 'execute',
      title: 'Run tests',
      status: 'failed',
      rawInput: { command: 'npm test', cwd: '/project' },
      rawOutput: { output: 'Command exited with code 1' },
    })
    expect(tools[3]).toMatchObject({
      kind: 'search',
      rawInput: { query: 'marker', pattern: 'marker', path: '/project/src' },
    })
    expect(tools[4]).toMatchObject({ kind: 'search', title: 'Web search' })
    expect(tools[5]).toMatchObject({ kind: 'fetch', status: 'in_progress' })
    expect(entries[7]).toMatchObject({ kind: 'message', text: 'Also check CHANGELOG.md' })
    expect(entries[8]).toMatchObject({
      kind: 'text',
      id: 'child:step:11:text',
      text: 'Fixed the typo in README.md and checked CHANGELOG.md.',
    })
  })

  it('pairs a result across a checkpoint, and reads a rewritten step as it is now', () => {
    const entries = transcriptEntries(
      steps([
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'view_file', args: { AbsolutePath: '"/p/a.ts"' } }],
        },
        { step_index: 2, type: 'CHECKPOINT' },
        { step_index: 3, type: 'GENERIC', status: 'RUNNING' },
        { step_index: 3, type: 'GENERIC', status: 'DONE', content: 'export const a = 1' },
      ]),
      { prompt: '', prefix: '' },
    )
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      kind: 'tool',
      status: 'completed',
      update: { rawOutput: 'export const a = 1' },
    })
  })

  it('skips torn and foreign lines without failing', () => {
    for (const line of [
      '',
      '{"step_index": 1, "type": "PLANNER',
      'null',
      '[1,2]',
      '{"step_index": -1, "type": "X"}',
      '{"step_index": 1.5, "type": "X"}',
      '{"step_index": 1}',
      '{"step_index": 1, "type": "PLANNER_RESPONSE", "tool_calls": [null, {"name": 3}]}',
    ]) {
      const step = parseTranscriptLine(line)
      if (step) expect(step.calls).toEqual([])
    }
    expect(parseTranscriptLine('{"step_index": 1}')).toBeUndefined()
  })

  it('keeps an MCP call and an unknown tool as plain calls', () => {
    const entries = transcriptEntries(
      steps([
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'mcp_openmanager_list_agents', args: {} },
            { name: 'invoke_subagent', args: { Role: '"Helper"', Prompt: '"Count"' } },
          ],
        },
      ]),
      { prompt: '', prefix: 'c:' },
    )
    expect(entries.map((entry) => entry.kind === 'tool' && entry.update.title)).toEqual([
      'Run mcp_openmanager_list_agents',
      'invoke_subagent',
    ])
    expect(entries[1]).toMatchObject({ args: { Role: 'Helper', Prompt: 'Count' } })
  })

  it('finds a delivered message, and who sent it, in linear time', () => {
    const started = Date.now()
    expect(
      deliveredMessage(`<SYSTEM_MESSAGE>\n[Message] sender=root content=hi${' '.repeat(200_000)}x`),
    ).toEqual({ text: `hi${' '.repeat(200_000)}x`, sender: 'root' })
    expect(Date.now() - started).toBeLessThan(1000)
    expect(deliveredMessage('<SYSTEM_MESSAGE>\nReminder</SYSTEM_MESSAGE>')).toBeUndefined()
    expect(deliveredMessage('[Message] content=plain')).toEqual({ text: 'plain' })
    // A sender= inside the body is the body's, not the header's.
    expect(
      deliveredMessage('[Message] timestamp=1 sender=abc-1 priority=HIGH content=see sender=x'),
    ).toEqual({ text: 'see sender=x', sender: 'abc-1' })
  })
})

describe('what one step keeps', () => {
  it('bounds its text, its calls and their arguments', () => {
    const step = parseTranscriptLine(
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        thinking: 't'.repeat(100_000),
        content: 'c'.repeat(100_000),
        error: 'e'.repeat(100_000),
        tool_calls: Array.from({ length: 100 }, (_, index) => ({
          name: `tool_${index}`,
          args: Object.fromEntries(
            Array.from({ length: 100 }, (__, key) => [`k${key}`, 'v'.repeat(50_000)]),
          ),
        })),
      }),
    )!
    expect(step.thinking!.length).toBe(16_000)
    expect(step.content!.length).toBe(32_000)
    expect(step.error!.length).toBe(4_000)
    expect(step.calls).toHaveLength(32)
    const args = step.calls[0]!.args as Record<string, string>
    expect(Object.keys(args)).toHaveLength(32)
    expect(args.k0!.length).toBe(8_000)
  })
})
