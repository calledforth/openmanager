// Ported from T3 Code (MIT): apps/server/src/provider/acp/AntigravityChildWork.ts
// (transcriptToSubagentEntries and the tool mapping beside it).
import { boundCommandLine, boundText, sanitizeAntigravityPayload } from './protocol.js'

type RecordValue = Record<string, unknown>
const isRecord = (value: unknown): value is RecordValue =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * One line of a child conversation's `transcript.jsonl`, as agy 1.5 writes
 * it under `<geminiDir>/<app data dir>/brain/<conversation>/.system_generated/logs/`.
 * A planner step carries the model's thinking, its text and the tool calls it
 * made (each argument value JSON text); the steps after it are those calls'
 * results, in order.
 */
export type TranscriptStep = {
  index: number
  type: string
  status?: string
  thinking?: string
  content?: string
  error?: string
  calls: { name: string; args: unknown }[]
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

/** What one step keeps of what agy wrote, so a step held in memory stays
 * small whatever its line was: text cut to what a chat shows of it. */
const KEPT = { thinking: 16_000, content: 32_000, error: 4_000, arg: 8_000, args: 32, calls: 32 }
const kept = (value: string | undefined, limit: number) =>
  value === undefined || value.length <= limit ? value : value.slice(0, limit)

function keptArgs(args: unknown): unknown {
  if (!isRecord(args)) return args
  return Object.fromEntries(
    Object.entries(args)
      .slice(0, KEPT.args)
      .map(([key, value]) => [key, typeof value === 'string' ? kept(value, KEPT.arg) : value]),
  )
}

/** A line agy wrote, or undefined for anything else (a torn last line, a
 * line of another shape). Never throws. What it keeps is bounded (`KEPT`). */
export function parseTranscriptLine(line: string): TranscriptStep | undefined {
  if (!line.trim()) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isRecord(raw)) return undefined
  const index = raw.step_index
  const type = text(raw.type)
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || !type)
    return undefined
  const calls = Array.isArray(raw.tool_calls)
    ? raw.tool_calls
        .slice(0, KEPT.calls)
        .flatMap((call) =>
          isRecord(call) && typeof call.name === 'string' && call.name.trim()
            ? [{ name: call.name.trim().slice(0, 200), args: keptArgs(call.args) }]
            : [],
        )
    : []
  const status = kept(text(raw.status), 64)
  const thinking = kept(text(raw.thinking), KEPT.thinking)
  const content = kept(text(raw.content), KEPT.content)
  const error = kept(text(raw.error), KEPT.error)
  return {
    index,
    type: type.slice(0, 64),
    ...(status !== undefined ? { status } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(error !== undefined ? { error } : {}),
    calls,
  }
}

/** agy records each tool argument's value as JSON text; read it back where
 * it is, keep it as written where it is not. */
export function toolArguments(args: unknown): RecordValue {
  if (!isRecord(args)) return {}
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => {
      if (typeof value !== 'string') return [key, value]
      try {
        return [key, JSON.parse(value) as unknown]
      } catch {
        return [key, value]
      }
    }),
  )
}

// ------------------------------------------------------------- tool calls

const READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
])
const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
])
const EXECUTE_TOOLS = new Set(['run_command', 'bash', 'shell'])
const FILE_SEARCH_TOOLS = new Set(['grep_search', 'find_by_name', 'glob', 'ripgrep'])
const WEB_SEARCH_TOOLS = new Set(['search_web', 'web_search'])
const FETCH_TOOLS = new Set(['read_url_content', 'fetch_url'])
/** What an edit writes: never shown in chat, as no provider's edit body is. */
const EDIT_BODIES = new Set([
  'CodeContent',
  'TargetContent',
  'ReplacementContent',
  'ReplacementChunks',
  'Replacement',
  'Target',
  'Content',
  'new_str',
  'old_str',
  'newText',
  'oldText',
])

/** Steps that are never a tool's result. */
const NOT_RESULTS = new Set([
  'PLANNER_RESPONSE',
  'SYSTEM_MESSAGE',
  'USER_INPUT',
  'CHECKPOINT',
  'ERROR_MESSAGE',
])

const first = (record: RecordValue, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

/** agy prefixes some results with when they ran; that is not output. */
function cleanResult(content: string | undefined): string | undefined {
  if (content === undefined) return undefined
  const lines = content.split(/\r?\n/u)
  let start = 0
  while (start < lines.length && /^(?:Created At|Completed At):\s+/u.test(lines[start] ?? ''))
    start++
  const cleaned = lines.slice(start).join('\n').trim()
  return cleaned || undefined
}

export type TranscriptToolStatus = 'in_progress' | 'completed' | 'failed'

function resultStatus(result: TranscriptStep | undefined): TranscriptToolStatus {
  if (!result) return 'in_progress'
  const status = result.status?.trim().toUpperCase()
  if (status === 'ERROR' || status === 'FAILED' || status === 'CANCELED' || status === 'CANCELLED')
    return 'failed'
  if (status === 'RUNNING' || status === 'PENDING' || status === 'IN_PROGRESS') return 'in_progress'
  return 'completed'
}

/** The ACP `tool_call` fields of one call a child made, with its result
 * when the transcript has it. */
export function transcriptToolCall(
  id: string,
  call: { name: string; args: unknown },
  result: TranscriptStep | undefined,
): RecordValue {
  const input = toolArguments(call.args)
  const status = resultStatus(result)
  const errorText = result?.error?.trim()
  const contentText = cleanResult(result?.content)
  const outputText =
    status === 'failed' ? errorText || contentText : (contentText ?? (errorText || undefined))
  const output = outputText === undefined ? undefined : boundText(outputText)
  const summary = first(input, ['toolSummary'])
  const name = call.name
  const lower = name.toLowerCase()
  const { toolSummary: _summary, ...own } = input
  const base = { sessionUpdate: 'tool_call', toolCallId: id, status }

  if (READ_TOOLS.has(lower)) {
    const path = first(input, [
      'Path',
      'AbsolutePath',
      'File',
      'DirectoryPath',
      'path',
      'file_path',
      'filePath',
    ])
    return {
      ...base,
      kind: 'read',
      title: summary ?? (path ? `Read ${path}` : name),
      rawInput: sanitizeAntigravityPayload(own),
      ...(output !== undefined ? { rawOutput: output } : {}),
      ...(path ? { locations: [{ path }] } : {}),
    }
  }
  if (EDIT_TOOLS.has(lower)) {
    const path = first(input, [
      'Path',
      'TargetFile',
      'AbsolutePath',
      'path',
      'file_path',
      'filePath',
    ])
    const kept = Object.fromEntries(Object.entries(own).filter(([key]) => !EDIT_BODIES.has(key)))
    return {
      ...base,
      kind: 'edit',
      title: summary ?? (path ? `Edit ${path}` : name),
      rawInput: sanitizeAntigravityPayload(kept),
      ...(output !== undefined ? { rawOutput: output } : {}),
      ...(path ? { locations: [{ path }] } : {}),
    }
  }
  if (EXECUTE_TOOLS.has(lower)) {
    const command = first(input, ['CommandLine', 'command_line', 'commandLine', 'command'])
    const cwd = first(input, ['Cwd', 'WorkingDirectory', 'working_dir', 'workingDir', 'cwd'])
    return {
      ...base,
      kind: 'execute',
      title: summary ?? (command ? boundCommandLine(command, 500) : name),
      rawInput: {
        ...(command ? { command: boundCommandLine(command) } : {}),
        ...(cwd ? { cwd: boundText(cwd) } : {}),
      },
      ...(output !== undefined ? { rawOutput: { output } } : {}),
    }
  }
  if (FILE_SEARCH_TOOLS.has(lower)) {
    const query = first(input, ['Query', 'Pattern', 'query', 'pattern'])
    const path = first(input, ['SearchPath', 'SearchDirectory', 'DirectoryPath', 'path', 'Path'])
    return {
      ...base,
      kind: 'search',
      title: summary ?? (query ? `Search ${query}` : name),
      rawInput: {
        ...(query ? { query: boundText(query, 1000), pattern: boundText(query, 1000) } : {}),
        ...(path ? { path: boundText(path) } : {}),
      },
      ...(output !== undefined ? { rawOutput: output } : {}),
      ...(path ? { locations: [{ path }] } : {}),
    }
  }
  if (WEB_SEARCH_TOOLS.has(lower)) {
    const query = first(input, ['query', 'Query', 'search_query', 'q'])
    return {
      ...base,
      kind: 'search',
      title: 'Web search',
      rawInput: query ? { query: boundText(query, 1000) } : {},
      ...(output !== undefined ? { rawOutput: output } : {}),
    }
  }
  if (FETCH_TOOLS.has(lower)) {
    const url = first(input, ['Url', 'url', 'URL'])
    return {
      ...base,
      kind: 'fetch',
      title: summary ?? (url ? `Fetch ${boundText(url, 500)}` : name),
      rawInput: url ? { url: boundText(url) } : {},
      ...(output !== undefined ? { rawOutput: output } : {}),
    }
  }
  return {
    ...base,
    kind: 'other',
    title: name.startsWith('mcp_') ? `Run ${name}` : (summary ?? name),
    rawInput: sanitizeAntigravityPayload(own),
    ...(output !== undefined ? { rawOutput: output } : {}),
  }
}

// ---------------------------------------------------------------- entries

/** One thing a child did, keyed by an id that holds across reads. */
export type TranscriptEntry =
  | { kind: 'thought'; id: string; text: string }
  | { kind: 'text'; id: string; text: string }
  /** A message delivered to the child after its first: a follow-up from
   * the agent that started it, or a word from another (a subagent of its
   * own reporting, a peer). `sender` is the conversation agy names; a typed
   * `USER_INPUT` names none and is `user`. */
  | { kind: 'message'; id: string; text: string; sender?: string; user?: boolean }
  | { kind: 'error'; id: string; text: string }
  | {
      kind: 'tool'
      id: string
      name: string
      args: RecordValue
      update: RecordValue
      status: TranscriptToolStatus
    }

const THOUGHT_LIMIT = 16_000
const TEXT_LIMIT = 32_000
const NOTICE_LIMIT = 4_000
const cap = (value: string, limit: number) =>
  value.length <= limit ? value : `${value.slice(0, limit)}…`

/** The body of an inter-agent `<SYSTEM_MESSAGE>[Message] ... sender=<id>
 * ... content=...`, and who sent it. A linear scan: the text is the agent's
 * and can be long. */
export function deliveredMessage(
  content: string | undefined,
): { text: string; sender?: string } | undefined {
  if (content === undefined) return undefined
  const open = '<SYSTEM_MESSAGE>'
  let inner: string | undefined
  for (let at = content.indexOf(open); at !== -1; at = content.indexOf(open, at + 1)) {
    let start = at + open.length
    let newline = false
    while (start < content.length && /\s/u.test(content[start]!)) {
      if (content[start] === '\n') newline = true
      start++
    }
    if (!newline || !content.startsWith('[Message]', start)) continue
    const close = content.indexOf('</SYSTEM_MESSAGE>', start)
    inner = content.slice(start, close === -1 ? undefined : close).trim()
    break
  }
  if (inner === undefined && content.trimStart().startsWith('[Message]')) inner = content.trim()
  if (inner === undefined) return undefined
  const marker = ' content='
  const at = inner.indexOf(marker)
  if (at === -1) return undefined
  const body = inner.slice(at + marker.length).trim()
  if (!body) return undefined
  // The header's fields, up to the body: `sender=` among them.
  const header = inner.slice(0, at)
  const sender = /(?:^|\s)sender=(\S+)/u.exec(header)?.[1]
  return { text: body, ...(sender ? { sender } : {}) }
}

/**
 * A child's transcript as what it did: thinking, text, its tool calls each
 * paired with the result step that follows, messages delivered to it after
 * the first, and errors. The step that delivered the launch prompt is left
 * out: the child's page already opens with that prompt. A later line for a
 * step already read replaces it, so a step agy rewrites reads as it is now.
 */
export function transcriptEntries(
  steps: readonly TranscriptStep[],
  options: { prompt: string; prefix: string },
): TranscriptEntry[] {
  const byIndex = new Map<number, TranscriptStep>()
  for (const step of steps) byIndex.set(step.index, step)
  const ordered = [...byIndex.values()].sort((left, right) => left.index - right.index)
  const launch = options.prompt.trim()
  const entries: TranscriptEntry[] = []
  const id = (step: TranscriptStep, suffix: string) =>
    `${options.prefix}step:${step.index}:${suffix}`
  for (let at = 0; at < ordered.length; at++) {
    const step = ordered[at]!
    if (step.type === 'CHECKPOINT') continue
    if (step.type === 'SYSTEM_MESSAGE' || step.type === 'USER_INPUT') {
      const typed = step.type === 'USER_INPUT' ? step.content?.trim() || undefined : undefined
      const delivered = typed ? { text: typed } : deliveredMessage(step.content)
      const isLaunch =
        step.index === 0 ||
        (launch !== '' &&
          delivered !== undefined &&
          delivered.text === launch &&
          entries.length === 0)
      if (delivered && !isLaunch)
        entries.push({
          kind: 'message',
          id: id(step, 'message'),
          text: cap(delivered.text, TEXT_LIMIT),
          ...(delivered.sender ? { sender: delivered.sender } : {}),
          ...(typed ? { user: true } : {}),
        })
      continue
    }
    if (step.type === 'ERROR_MESSAGE') {
      const message = (step.error ?? step.content ?? '').trim()
      if (message)
        entries.push({ kind: 'error', id: id(step, 'error'), text: cap(message, NOTICE_LIMIT) })
      continue
    }
    if (step.type === 'PLANNER_RESPONSE') {
      const thinking = step.thinking?.trim()
      if (thinking)
        entries.push({
          kind: 'thought',
          id: id(step, 'thinking'),
          text: cap(thinking, THOUGHT_LIMIT),
        })
      const content = step.content?.trim()
      if (content)
        entries.push({ kind: 'text', id: id(step, 'text'), text: cap(content, TEXT_LIMIT) })
      if (step.calls.length === 0) continue
      // Each call takes the next result step, up to the next step that is no
      // tool's result.
      const results: TranscriptStep[] = []
      let next = at + 1
      while (next < ordered.length && results.length < step.calls.length) {
        const candidate = ordered[next]!
        if (candidate.type === 'CHECKPOINT') {
          next++
          continue
        }
        if (NOT_RESULTS.has(candidate.type)) break
        results.push(candidate)
        next++
      }
      at = next - 1
      step.calls.forEach((call, index) => {
        const callId = id(step, `tool:${index}`)
        const update = transcriptToolCall(callId, call, results[index])
        entries.push({
          kind: 'tool',
          id: callId,
          name: call.name,
          args: toolArguments(call.args),
          update,
          status: update.status as TranscriptToolStatus,
        })
      })
      continue
    }
    // A failed step outside any planner response still says so.
    if (step.status?.trim().toUpperCase() === 'ERROR') {
      const message = (step.error ?? cleanResult(step.content) ?? '').trim()
      if (message)
        entries.push({ kind: 'error', id: id(step, 'error'), text: cap(message, NOTICE_LIMIT) })
    }
  }
  return entries
}
