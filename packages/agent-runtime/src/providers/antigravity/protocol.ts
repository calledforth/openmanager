// Ported from T3 Code (MIT): apps/server/src/provider/acp/AntigravityProtocol.ts,
// AntigravityAcpSupport.ts and the Antigravity parts of provider-acp's runtimeModel.ts.
import { readFileSync } from 'node:fs'
import type * as acp from '@agentclientprotocol/sdk'
import type { PermissionOption, Question, TokenUsage } from '@agentpack/contract'
import {
  parseAcpFormElicitation,
  type AcpFormQuestionAdapter,
} from '../../backends/acp/elicitation.js'
import { presentAntigravitySwarmTool } from './subagents.js'
import type { AcpPermissionQuestion } from '../index.js'

type RecordValue = Record<string, unknown>
const object = (value: unknown): RecordValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : {}
const isRecord = (value: unknown): value is RecordValue =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const trimmed = (value: unknown): string | undefined => {
  const value_ = text(value)?.trim()
  return value_ ? value_ : undefined
}

// ------------------------------------------------------------------ bounding

/** Longest text kept in any one field of a tool call. */
export const TOOL_TEXT_LIMIT = 8_000
export const TOOL_TEXT_TRUNCATED = '[Earlier output truncated]\n\n'
const COMMAND_LINE_TRUNCATED = '\n\n[Command truncated]'

/** Copy a cut string, so V8 does not keep the original alive behind it. */
const detached = (value: string): string => Buffer.from(value, 'utf8').toString('utf8')

/** The tail of long text: output says what happened last. Never splits a
 * surrogate pair. */
export function boundText(value: string, limit = TOOL_TEXT_LIMIT): string {
  if (value.length <= limit) return value
  if (value.length <= limit + TOOL_TEXT_TRUNCATED.length && value.startsWith(TOOL_TEXT_TRUNCATED))
    return value
  const tail = value.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, '')
  return detached(`${TOOL_TEXT_TRUNCATED}${tail}`)
}

/** Whether `kept` is `full` as a tool payload carries it: whole, or cut to
 * its tail by `boundText` (marked). For matching what a call asked for
 * against what its tool was given, when only the cut copy was seen. */
export function sameToolText(kept: string, full: string): boolean {
  if (kept === full) return true
  if (!kept.startsWith(TOOL_TEXT_TRUNCATED)) return false
  const tail = kept.slice(TOOL_TEXT_TRUNCATED.length)
  return tail.length > 0 && full.length > tail.length && full.endsWith(tail)
}

/** The head of a long command line: its program and target come first. */
export function boundCommandLine(value: string, limit = TOOL_TEXT_LIMIT): string {
  if (value.length <= limit) return value
  if (
    value.length <= limit + COMMAND_LINE_TRUNCATED.length &&
    value.endsWith(COMMAND_LINE_TRUNCATED)
  )
    return value
  const head = value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '')
  return detached(`${head}${COMMAND_LINE_TRUNCATED}`)
}

const COMMAND_LINE_FIELDS = new Set(['CommandLine', 'command_line', 'commandLine', 'command'])

type Budget = { nodes: number; text: number; images: number }

/** Images a tool's content may carry (a screenshot tool's result), each at
 * most this much base64: the environment moves them into the reply. */
const MAX_TOOL_IMAGES = 4
const MAX_TOOL_IMAGE_BASE64 = 8 * 1024 * 1024
const keptImage = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_TOOL_IMAGE_BASE64 &&
  value.length % 4 === 0 &&
  /^[A-Za-z0-9+/]+={0,2}$/.test(value)

function sanitize(value: unknown, budget: Budget, depth: number, field?: string): unknown {
  if (depth > 12 || budget.nodes-- <= 0) return undefined
  if (typeof value === 'string') {
    // Image bytes inlined as data URLs are never tool text.
    if (/^data:image\//i.test(value) || budget.text <= 0) return undefined
    const limit = Math.min(TOOL_TEXT_LIMIT, budget.text)
    const bounded =
      field !== undefined && COMMAND_LINE_FIELDS.has(field)
        ? boundCommandLine(value, limit)
        : boundText(value, limit)
    budget.text -= bounded.length
    return bounded
  }
  if (Array.isArray(value)) {
    const result: unknown[] = []
    for (const entry of value) {
      if (budget.nodes <= 0) break
      const kept = sanitize(entry, budget, depth + 1)
      if (kept !== undefined) result.push(kept)
    }
    return result
  }
  if (!isRecord(value)) return value
  const result: RecordValue = {}
  for (const [key, entry] of Object.entries(value)) {
    if (budget.nodes <= 0) break
    // An image's bytes are kept only where the budget allows them (a tool's
    // content, a few at a time); everywhere else they are left out, like the
    // CLI's preformatted copy of output it also sends raw.
    if (value.type === 'image' && key === 'data' && budget.images > 0 && keptImage(entry)) {
      budget.images -= 1
      result[key] = entry
      continue
    }
    if ((value.type === 'image' && (key === 'data' || key === 'blob')) || key === 'blob') continue
    if (
      (key === 'formatted_output' || key === 'formattedOutput') &&
      (entry === value.combinedOutput || entry === value.combined_output)
    )
      continue
    const kept = sanitize(entry, budget, depth + 1, key)
    if (kept !== undefined) result[key] = kept
  }
  return result
}

/** A tool payload cut down to what a chat can carry: bounded text, a node
 * budget, no inline image bytes. */
export function sanitizeAntigravityPayload(payload: unknown): unknown {
  return sanitize(payload, { nodes: 512, text: 64_000, images: 0 }, 0)
}

// ------------------------------------------------------------------ MCP calls

/** `Run <tool>` / `Running <tool>`, and `Run mcp_<server>_<tool>` from agy
 * 1.5.8; a permission prompt's title ends in "?". */
const RUN_TITLE = /^Run(?:ning)? (?<name>[^\s?]+)\??$/
/** `call_mcp_tool`, which reaches a tool the context budget left out: titled
 * "MCP Tool <tool>", and the one call whose input names server and tool. */
const PROXIED_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_.-]+)\??$/

export type McpIdentity = { server: string; tool: string; input?: unknown }

/** Keys agy writes on a `call_mcp_tool` proxy call; anything else is not one. */
const PROXY_INPUT_KEYS = new Set(['ServerName', 'ToolName', 'Arguments', 'toolSummary'])
/** Kinds agy gives MCP calls: the proxy is `execute` (agy 1.5.12, as T3 Code
 * captured it), a direct call `other`. Anything else is a native tool. */
const MCP_KINDS = new Set(['execute', 'other'])

const mcpKind = (update: RecordValue): boolean =>
  update.kind === undefined || update.kind === null || MCP_KINDS.has(String(update.kind))

/**
 * A `call_mcp_tool` proxy call exactly as agy sends it (T3 Code's capture
 * from agy 1.5.12): titled `MCP Tool <tool>`, kind `execute` (or none), and
 * input of only `ServerName`, `ToolName` and `Arguments` (plus agy's
 * `toolSummary`), with `ToolName` the title's tool. agy routes the call by
 * `ServerName`, so one that names a server does reach it.
 */
function proxyIdentity(update: RecordValue): McpIdentity | undefined {
  const tool = PROXIED_TITLE.exec(text(update.title) ?? '')?.groups?.tool
  if (tool === undefined || !mcpKind(update) || !isRecord(update.rawInput)) return undefined
  const input = update.rawInput
  if (!Object.keys(input).every((key) => PROXY_INPUT_KEYS.has(key))) return undefined
  const server = text(input.ServerName)
  if (!server || input.ToolName !== tool) return undefined
  return { server, tool, input: input.Arguments }
}

/**
 * A direct MCP call to `server`, as agy sends one (T3 Code's agy fixtures):
 * `_meta.is_mcp_tool_call` set, and agy's own title `Run mcp_<server>_<tool>`
 * (from agy 1.5.8; the binary formats it as `mcp_%s_%s`), kind `other` (or
 * none). The input is the tool's own arguments and names nothing.
 *
 * The title cannot be split by itself (`openmanager_share` + `file` reads like
 * `openmanager` + `share_file`), so it is split only at `server`, and only
 * when no other server the CLI was configured with could produce the same
 * title (`otherServers`; `null` means they could not be read, which
 * refuses).
 */
function directIdentity(
  update: RecordValue,
  server: string,
  otherServers: readonly string[] | null,
): McpIdentity | undefined {
  if (object(update._meta).is_mcp_tool_call !== true || !mcpKind(update)) return undefined
  const name = RUN_TITLE.exec(text(update.title) ?? '')?.groups?.name
  const prefix = `mcp_${server}_`
  if (!name?.startsWith(prefix) || name.length === prefix.length) return undefined
  if (otherServers === null) return undefined
  if (otherServers.some((other) => other !== server && name.startsWith(`mcp_${other}_`)))
    return undefined
  return { server, tool: name.slice(prefix.length) }
}

/**
 * Which MCP server and tool a call is, from what agy itself writes in the
 * shapes it really uses (`proxyIdentity`, `directIdentity`), never from the
 * call's input alone: `rawInput` is the model's own arguments, and a prompt
 * injection can fill it with anything. A direct call is named only at a
 * server the caller vouches for (`known`).
 */
export function antigravityMcpIdentity(
  update: RecordValue,
  known?: { server: string; otherServers: readonly string[] | null },
): McpIdentity | undefined {
  return (
    proxyIdentity(update) ??
    (known ? directIdentity(update, known.server, known.otherServers) : undefined)
  )
}

/** agy adds a `toolSummary` of its own to MCP call arguments; the tool
 * never sent it and it is not the user's input. */
function withoutToolSummary(value: unknown): unknown {
  if (!isRecord(value)) return value
  const { toolSummary: _summary, ...rest } = value
  for (const key of ['arguments', 'Arguments'] as const) {
    if (isRecord(rest[key])) rest[key] = withoutToolSummary(rest[key])
  }
  return rest
}

// ------------------------------------------------------------- tool updates

const NATIVE_COMMAND_INPUT = ['CommandLine', 'command_line', 'commandLine', 'command'] as const
const NATIVE_COMMAND_OUTPUT = ['commandLine', 'command_line'] as const
const NATIVE_CWD_INPUT = ['Cwd', 'WorkingDirectory', 'working_dir', 'workingDir', 'cwd'] as const
const NATIVE_CWD_OUTPUT = ['workingDir', 'working_dir'] as const
const NATIVE_EDIT_PATH = ['TargetFile', 'AbsolutePath', 'target_file', 'file_path', 'path'] as const

const first = (record: RecordValue, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const value = trimmed(record[key])
    if (value) return value
  }
  return undefined
}
const integer = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined

/** The first line an edit names, when agy said (0 or absent means it did not). */
function editLine(input: RecordValue): number | undefined {
  const chunks = Array.isArray(input.ReplacementChunks)
    ? input.ReplacementChunks
    : Array.isArray(input.replacement_chunks)
      ? input.replacement_chunks
      : [input]
  for (const chunk of chunks) {
    const line = integer(object(chunk).StartLine) ?? integer(object(chunk).start_line)
    if (line !== undefined && line > 0) return line
  }
  return undefined
}

/**
 * One tool call or tool call update as OpenManager reads tool calls:
 *
 * - every payload bounded (`sanitizeAntigravityPayload`), the title too;
 * - a shell command's line, folder, output and exit code lifted from agy's
 *   native fields into `rawInput.command`/`cwd` and `rawOutput.output`/
 *   `exitCode`, which is where the chat reads them;
 * - an MCP call named `mcp__<server>__<tool>` with its own arguments as its
 *   input (unwrapping `call_mcp_tool`), less agy's `toolSummary`;
 * - an edit located at its file (and first line) when it names no location.
 */
export function normalizeAntigravityToolUpdate(
  update: RecordValue,
  known?: { server: string; otherServers: readonly string[] | null },
): RecordValue {
  const input = object(update.rawInput)
  const output = object(update.rawOutput)
  const identity = antigravityMcpIdentity(update, known)
  const next: RecordValue = { ...update }
  if (typeof update.title === 'string') next.title = boundText(update.title)

  if (identity) {
    next.toolName = `mcp__${identity.server}__${identity.tool}`
    next.title = boundText(`${identity.tool} (${identity.server})`)
    const own = identity.input !== undefined ? identity.input : update.rawInput
    if (own !== undefined) next.rawInput = sanitizeAntigravityPayload(withoutToolSummary(own))
  } else if (update.rawInput !== undefined) {
    next.rawInput = sanitizeAntigravityPayload(update.rawInput)
  }
  if (update.rawOutput !== undefined) next.rawOutput = sanitizeAntigravityPayload(update.rawOutput)
  if (update._meta !== undefined) {
    const meta = sanitizeAntigravityPayload(update._meta)
    next._meta = isRecord(meta) ? meta : undefined
  }
  if (Array.isArray(update.content)) {
    const budget = { nodes: 512, text: 32_000, images: MAX_TOOL_IMAGES }
    const omitted: string[] = []
    next.content = update.content.flatMap((entry) => {
      const diff = object(entry)
      if (diff.type === 'diff') {
        // A diff cut to its tail, or emptied by the budget, would read as
        // the file's content: an empty `newText` as a deletion. Its texts go
        // whole, or the diff is replaced by a note that it was too large,
        // never in between; its other fields are bounded like any payload.
        const size = (text(diff.oldText)?.length ?? 0) + (text(diff.newText)?.length ?? 0)
        const path = text(diff.path)
        if (size <= Math.min(budget.text, TOOL_TEXT_LIMIT * 4) && budget.nodes > 0) {
          budget.text -= size
          const { oldText, newText, ...rest } = diff
          return [
            {
              ...object(sanitize(rest, budget, 0)),
              ...(oldText !== undefined ? { oldText } : {}),
              ...(newText !== undefined ? { newText } : {}),
            },
          ]
        }
        if (path && path.length <= TOOL_TEXT_LIMIT) omitted.push(path)
        return [
          {
            type: 'content',
            content: {
              type: 'text',
              text: path ? `[Diff of ${path} omitted: too large]` : '[Diff omitted: too large]',
            },
          },
        ]
      }
      const kept = sanitize(entry, budget, 0)
      return kept === undefined ? [] : [kept]
    })
    // The omitted diffs' files stay named, as their locations.
    if (omitted.length > 0) {
      const named = Array.isArray(update.locations) ? update.locations : []
      next.locations = [
        ...named,
        ...omitted
          .filter((path) => !named.some((location) => object(location).path === path))
          .map((path) => ({ path })),
      ]
    }
  }

  // A shell command, from wherever agy put it.
  const command = identity
    ? undefined
    : (first(input, NATIVE_COMMAND_INPUT) ?? first(output, NATIVE_COMMAND_OUTPUT))
  if (command !== undefined) {
    const cwd = first(input, NATIVE_CWD_INPUT) ?? first(output, NATIVE_CWD_OUTPUT)
    if (next.kind === undefined || next.kind === null) next.kind = 'execute'
    next.rawInput = {
      ...object(next.rawInput),
      command: boundCommandLine(command),
      ...(cwd ? { cwd: boundText(cwd) } : {}),
    }
    const combined = text(output.combinedOutput) ?? text(output.combined_output)
    const exitCode = integer(output.exitCode) ?? integer(output.exit_code)
    if (combined !== undefined || exitCode !== undefined) {
      // The output once, under the name the chat reads.
      const {
        combinedOutput: _combined,
        combined_output: _combinedSnake,
        exit_code: _exitCodeSnake,
        ...rest
      } = object(next.rawOutput)
      next.rawOutput = {
        ...rest,
        ...(combined !== undefined ? { output: boundText(combined) } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      }
    }
  }

  if (next.kind === 'edit' && !(Array.isArray(update.locations) && update.locations.length > 0)) {
    const path = first(input, NATIVE_EDIT_PATH)
    if (path && path.length <= TOOL_TEXT_LIMIT) {
      const line = editLine(input)
      next.locations = [{ path, ...(line !== undefined ? { line } : {}) }]
    }
  }
  // agy's swarm and board tools, titled for what they do (an MCP server's
  // tool of the same name keeps its own).
  return identity ? next : presentAntigravitySwarmTool(next)
}

/** agy reports its checklist (`update_steps`) only as tool calls, never as
 * ACP `plan` updates. Each call carrying steps becomes a plan; its other
 * updates name it by id alone and are dropped. One per session process. */
export function createUpdateStepsPlans(): (update: RecordValue) => RecordValue | undefined | null {
  const calls = new Set<string>()
  /** `null`: not an update_steps call, carry on. */
  return (update) => {
    const id = text(update.toolCallId)
    if (!id) return null
    if (
      update.title === 'Run update_steps' &&
      (update.kind === undefined || update.kind === null || update.kind === 'other')
    )
      calls.add(id)
    if (!calls.has(id)) return null
    if (update.status === 'completed' || update.status === 'failed') calls.delete(id)
    const steps = object(update.rawInput).steps
    if (!Array.isArray(steps)) return undefined
    const entries = steps.flatMap((step) => {
      const entry = object(step)
      const content = text(entry.title)
      if (content === undefined) return []
      const status =
        entry.status === 'done' || entry.status === 'completed'
          ? 'completed'
          : entry.status === 'in_progress'
            ? 'in_progress'
            : 'pending'
      return [{ content: boundText(content, 512), priority: 'medium', status }]
    })
    return { sessionUpdate: 'plan', entries }
  }
}

// --------------------------------------------------------------------- usage

const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined

/**
 * agy's `PromptResponse.usage` in the contract's terms. Since 1.5 its
 * `inputTokens` leaves cache reads out, and its `outputTokens` already
 * counts thought tokens; the contract counts cache reads in input and thought
 * within output, so input gains the cache reads and thought is clamped to
 * output.
 */
export function antigravityUsage(raw: unknown): TokenUsage | undefined {
  const usage = object(raw)
  const input = count(usage.inputTokens)
  const output = count(usage.outputTokens)
  if (input === undefined && output === undefined) return undefined
  const cachedRead = count(usage.cachedReadTokens)
  const cachedWrite = count(usage.cachedWriteTokens)
  const thought = count(usage.thoughtTokens)
  const inputTokens = (input ?? 0) + (cachedRead ?? 0)
  const outputTokens = output ?? 0
  return {
    totalTokens: inputTokens + outputTokens,
    inputTokens,
    outputTokens,
    ...(thought !== undefined ? { thoughtTokens: Math.min(thought, outputTokens) } : {}),
    ...(cachedRead !== undefined ? { cachedReadTokens: cachedRead } : {}),
    ...(cachedWrite !== undefined
      ? { cachedWriteTokens: Math.min(cachedWrite, inputTokens - (cachedRead ?? 0)) }
      : {}),
  }
}

// --------------------------------------------------------------- permissions

const QUESTION_LABEL_LIMIT = 512

function boundLabel(value: string, limit: number): string {
  if (value.length <= limit) return value
  return detached(`${value.slice(0, limit - 3).replace(/[\uD800-\uDBFF]$/u, '')}...`)
}

/**
 * agy asks the user to choose through the permission method, with a tool
 * call id of `interaction_<id>`: its options are answers, not approvals, and
 * are put to the user as a question.
 */
export function antigravityPermissionQuestion(
  request: RecordValue,
): AcpPermissionQuestion | undefined {
  const toolCall = object(request.toolCall)
  const toolCallId = text(toolCall.toolCallId)
  if (!toolCallId?.startsWith('interaction_')) return undefined
  const options = Array.isArray(request.options) ? request.options.map(object) : []
  const ids = new Set<string>()
  for (const option of options) {
    const id = text(option.optionId)
    if (!id?.trim() || ids.has(id)) return undefined
    ids.add(id)
  }
  if (options.length === 0) return undefined
  const question: Question = {
    questionId: toolCallId,
    prompt: boundLabel(trimmed(toolCall.title) ?? 'Choose an option.', TOOL_TEXT_LIMIT),
    options: options.map((option) => ({
      optionId: text(option.optionId)!,
      label: boundLabel(trimmed(option.name) ?? text(option.optionId)!, QUESTION_LABEL_LIMIT),
    })),
  }
  return {
    title: 'Antigravity has a question',
    question,
    respond: (selected) => {
      const chosen = selected.find((id) => ids.has(id))
      return chosen === undefined
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId: chosen } }
    },
  }
}

const SECURITY_WARNING_META_KEY = 'agy.security.warning'
const WARNING_TEXT_LIMIT = 512

/** The warning agy attaches to a risky "allow always" (a shell command, a
 * web fetch), as one line of text. */
export function antigravitySecurityWarning(option: unknown): string | undefined {
  const warning = object(object(object(option)._meta)[SECURITY_WARNING_META_KEY])
  const value = trimmed(warning.message) ?? trimmed(warning.title)
  return value ? boundLabel(value, WARNING_TEXT_LIMIT) : undefined
}

/** agy's "allow always" lasts as long as its session: named that way. */
export function antigravityPermissionOptions(
  options: PermissionOption[],
  _request: RecordValue,
): PermissionOption[] {
  return options.map((option) =>
    option.kind === 'allow_always' ? { ...option, name: 'Allow for this session' } : option,
  )
}

/** The request's title, with agy's warning about allowing it for the
 * session when it gave one. */
export function antigravityPermissionTitle(title: string, request: RecordValue): string {
  const options = Array.isArray(request.options) ? request.options : []
  const always = options.find((option) => object(option).kind === 'allow_always')
  const warning = always === undefined ? undefined : antigravitySecurityWarning(always)
  return warning ? `${title}\n\nAllowing for this session: ${warning}` : title
}

/**
 * Whether a permission request is certainly for one of the host's own MCP
 * tools, by agy's real shapes (`antigravityMcpIdentity`) on the request or on
 * the tool call it names. Every source that has a title or a mark must read
 * as the same host tool, at least one must, and none may carry a command.
 * Anything else is asked: a spurious prompt costs a click, a silent approval
 * does not come back.
 */
export function isAntigravityHostToolRequest(
  request: RecordValue,
  host: { serverName: string; toolNames: readonly string[] },
  tracked?: RecordValue,
  otherServers: readonly string[] | null = [],
): boolean {
  const toolCall = object(request.toolCall)
  const sources = tracked ? [toolCall, tracked] : [toolCall]
  for (const source of sources) {
    if (!mcpKind(source)) return false
    const input = object(source.rawInput)
    if (NATIVE_COMMAND_INPUT.some((key) => key in input)) return false
  }
  const known = { server: host.serverName, otherServers }
  const identities = sources.map((source) => antigravityMcpIdentity(source, known))
  const tool = identities.find((identity) => identity !== undefined)?.tool
  if (tool === undefined || !host.toolNames.includes(tool)) return false
  return sources.every((source, index) => {
    const identity = identities[index]
    if (identity) return identity.server === host.serverName && identity.tool === tool
    // Not readable as a call by itself (a permission request carries no
    // `_meta`): it may still say nothing, or name the same tool, and nothing
    // else. An MCP mark that did not read as ours is a refusal.
    if (object(source._meta).is_mcp_tool_call !== undefined) return false
    const title = text(source.title)
    if (title === undefined) return true
    const proxied = PROXIED_TITLE.exec(title)?.groups?.tool
    const named = RUN_TITLE.exec(title)?.groups?.name
    return proxied === tool || named === `mcp_${host.serverName}_${tool}`
  })
}

/** The MCP servers the CLI could know besides the host's, from the
 * `mcp_config.json` files it reads (the profile's, the user's `~/.gemini`,
 * the project's), for `directIdentity`. `null` when one exists but
 * cannot be read: the title is then not trusted. Plugin and extension
 * servers the CLI adds itself are not listed anywhere it can be asked; a
 * server named `<host>_<something>` there would still need the user to have
 * installed it. */
export function configuredMcpServers(files: readonly string[]): string[] | null {
  const names: string[] = []
  for (const file of files) {
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      return null
    }
    try {
      const servers = object(object(JSON.parse(raw)).mcpServers)
      names.push(...Object.keys(servers))
    } catch {
      return null
    }
  }
  return names
}

/** agy asks questions through the permission method with a tool call id of
 * `interaction_<id>`, whether or not its options can be read. */
export function isAntigravityQuestionRequest(request: RecordValue): boolean {
  return text(object(request.toolCall).toolCallId)?.startsWith('interaction_') === true
}

// -------------------------------------------------------------- elicitation

const ASK_QUESTION_ID = /^q(\d+)$/

/**
 * agy's `ask_question` form: each question is a choice `qN` with a free-text
 * "Other" field `qN_other`, the question in the choice field's title, keys in
 * lexical order (q1, q10, q2). Read as one question per `qN` that also takes
 * typed text, in numeric order; typed text goes back in `qN_other`. Any other
 * form is left to the generic reading.
 */
export function antigravityElicitation(
  params: acp.CreateElicitationRequest,
): AcpFormQuestionAdapter | undefined {
  const request = object(params)
  if (request.mode !== 'form') return undefined
  const schema = object(request.requestedSchema)
  const properties = object(schema.properties)
  const keys = Object.keys(properties)
  if (keys.length === 0 || !keys.every((key) => /^q\d+(_other)?$/.test(key))) return undefined
  const others = new Set(
    keys.filter((key) => key.endsWith('_other') && key.slice(0, -'_other'.length) in properties),
  )
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : []
  const withOther = new Set([...others].map((key) => key.slice(0, -'_other'.length)))
  // The choices alone, with a choice that has an "Other" not required here:
  // typed text answers it instead.
  const base = parseAcpFormElicitation({
    ...params,
    requestedSchema: {
      ...schema,
      properties: Object.fromEntries(
        Object.entries(properties).filter(([key]) => !others.has(key)),
      ),
      required: required.filter((key) => !others.has(key) && !withOther.has(key)),
    },
  } as acp.CreateElicitationRequest)
  if (!base) return undefined
  const order = (id: string) => Number(ASK_QUESTION_ID.exec(id)?.[1] ?? Number.MAX_SAFE_INTEGER)
  const questions = base.questions
    .map((question) =>
      withOther.has(question.questionId) ? { ...question, allowFreeText: true } : question,
    )
    .sort((left, right) => order(left.questionId) - order(right.questionId))
  return {
    title: base.title,
    questions,
    respond: (outcome) => {
      if (outcome.outcome !== 'answered') return base.respond(outcome)
      const typed = new Map<string, string>()
      const answers = outcome.answers.flatMap((answer) => {
        const typedText = answer.text?.trim()
        if (typedText && withOther.has(answer.questionId)) typed.set(answer.questionId, typedText)
        if (!answer.selectedOptionIds?.length) return []
        return [{ questionId: answer.questionId, selectedOptionIds: answer.selectedOptionIds }]
      })
      for (const id of withOther) {
        if (required.includes(id) && !typed.has(id) && !answers.some((a) => a.questionId === id))
          throw new Error(`Missing answer for required question: ${id}`)
      }
      const response = base.respond({ outcome: 'answered', answers })
      if (response.action !== 'accept') return response
      const content: Record<string, acp.ElicitationContentValue> = { ...(response.content ?? {}) }
      for (const [id, value] of typed) content[`${id}_other`] = value
      return { action: 'accept', content }
    },
  }
}
