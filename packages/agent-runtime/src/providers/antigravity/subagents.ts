// Ported from T3 Code (MIT): the subagent and swarm parts of
// apps/server/src/provider/acp/AntigravityProtocol.ts and AntigravityChildWork.ts.
import type { SubtaskUpdate, ToolCall, ToolCallUpdate } from '@agentpack/contract'
import type { SubtaskToolContext } from '../../backends/acp/extensions.js'

type RecordValue = Record<string, unknown>
const object = (value: unknown): RecordValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : {}
const trimmed = (value: unknown): string | undefined => {
  const text = typeof value === 'string' ? value.trim() : undefined
  return text ? text : undefined
}

/** One child a launch asks for: its role (agy's name for it) and its prompt. */
export type AntigravityLaunch = { role: string; prompt: string; type?: string }

/** A huge `n` in untrusted tool input must not allocate a launch per worker. */
export const MAX_SWARM_ADD_LAUNCHES = 64
/** The title a launch whose text was never seen goes by. */
export const ANTIGRAVITY_SUBAGENT_FALLBACK_TITLE = 'Antigravity subagent'

/** `swarm` with `action: "add"`: one worker, or `n`/`tasks` of them sharing a brief. */
function swarmAddLaunches(input: RecordValue): AntigravityLaunch[] | undefined {
  if (typeof input.action !== 'string' || input.action.trim().toLowerCase() !== 'add')
    return undefined
  const baseName = trimmed(input.name)?.replace(/^@/, '') ?? ''
  const brief = trimmed(input.brief) ?? ''
  const tasks = Array.isArray(input.tasks)
    ? input.tasks.map((task) => (typeof task === 'string' ? task.trim() : ''))
    : []
  const requested =
    typeof input.n === 'number' && Number.isFinite(input.n) ? Math.trunc(input.n) : 0
  const count = Math.min(Math.max(tasks.length, requested, 1), MAX_SWARM_ADD_LAUNCHES)
  const role = trimmed(input.role)
  const roleSuffix = role && role !== 'worker' ? ` (${role})` : ''
  const promptOf = (task: string) => (brief && task ? `${brief}\n\n${task}` : brief || task)
  if (count === 1) {
    return [
      {
        role: baseName ? `@${baseName}${roleSuffix}` : `Swarm worker${roleSuffix}`,
        prompt: promptOf(tasks[0] ?? ''),
        type: 'swarm worker',
      },
    ]
  }
  return Array.from({ length: count }, (_, index) => ({
    role: baseName
      ? `@${baseName}-${index + 1}${roleSuffix}`
      : `Swarm worker ${index + 1}${roleSuffix}`,
    prompt: promptOf(tasks[index] ?? ''),
    type: 'swarm worker',
  }))
}

function classicLaunch(value: unknown): AntigravityLaunch | undefined {
  const entry = object(value)
  if (typeof entry.Role !== 'string' || typeof entry.Prompt !== 'string') return undefined
  const type = trimmed(entry.TypeName)
  return { role: entry.Role, prompt: entry.Prompt, ...(type ? { type } : {}) }
}

/**
 * The children a launch call asks for: `invoke_subagent` with a flat
 * `{TypeName, Role, Prompt}` (agy 1.5 launches one per call), the batch
 * `{Subagents: [...]}` earlier releases sent, or `swarm` with `action: "add"`.
 */
export function antigravitySubagentLaunches(input: unknown): AntigravityLaunch[] | undefined {
  const record = object(input)
  if (Array.isArray(record.Subagents)) {
    const launches = record.Subagents.map(classicLaunch)
    if (launches.length > 0 && launches.every((launch) => launch !== undefined))
      return launches as AntigravityLaunch[]
    return undefined
  }
  const single = classicLaunch(record)
  if (single) return [single]
  return swarmAddLaunches(record)
}

/** One title and one prompt for a launch, batch or not. */
export function describeAntigravityLaunches(launches: readonly AntigravityLaunch[]): {
  title: string
  prompt: string
} {
  const [only] = launches
  if (launches.length === 1 && only) return { title: only.role, prompt: only.prompt }
  return {
    title: launches.map((launch) => launch.role).join(', '),
    prompt: launches.map((launch) => `${launch.role}\n${launch.prompt}`).join('\n\n'),
  }
}

// --------------------------------------------------------------- swarm tools

export type AntigravitySwarmTool = 'swarm' | 'post_message' | 'read_board' | 'swarm_wait'
const SWARM_TOOLS = new Set<AntigravitySwarmTool>([
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
])
const isSwarmTool = (value: unknown): value is AntigravitySwarmTool =>
  typeof value === 'string' && SWARM_TOOLS.has(value as AntigravitySwarmTool)

/** agy's own titles for a call of one of its tools: `Run <tool>` once
 * approved, `Running <tool>` on older releases, `Run <tool>?` when asking. */
const RUN_TITLE = /^Run(?:ning)? (?<name>[A-Za-z0-9_]+)\??$/
const titledTool = (title: unknown): string | undefined =>
  typeof title === 'string' ? RUN_TITLE.exec(title.trim())?.groups?.name : undefined

/** What `normalizeAntigravityToolUpdate` leaves in `_meta` for a swarm call
 * it retitled, so later readers need not parse the new title. */
export function antigravitySwarmMeta(
  meta: unknown,
): { tool: AntigravitySwarmTool; action?: string } | undefined {
  const swarm = object(object(object(meta).antigravity).swarm)
  if (!isSwarmTool(swarm.tool)) return undefined
  const action = trimmed(swarm.action)
  return { tool: swarm.tool, ...(action ? { action } : {}) }
}

/** The swarm tool a call is, by agy's title for it or the mark left on it,
 * and only for agy's own kinds of call: never one of an MCP server's tools. */
function identifySwarmTool(update: RecordValue): AntigravitySwarmTool | undefined {
  const marked = antigravitySwarmMeta(update._meta)?.tool
  const named = titledTool(update.title)
  const tool = marked ?? (isSwarmTool(named) ? named : undefined)
  if (!tool) return undefined
  const kind = update.kind
  if (kind === undefined || kind === null || kind === 'other') return tool
  if (tool === 'read_board' && kind === 'read') return tool
  if (tool === 'swarm_wait' && kind === 'think') return tool
  return undefined
}

const handle = (value: unknown) => trimmed(value)?.replace(/^@/, '') ?? ''
const channel = (value: unknown) => trimmed(value)?.replace(/^#/, '') ?? ''

function swarmPresentation(
  tool: AntigravitySwarmTool,
  action: string | undefined,
  input: RecordValue,
): { kind: string; title: string } {
  switch (tool) {
    case 'swarm': {
      const name = handle(input.name)
      switch (action?.toLowerCase()) {
        case 'add': {
          const tasks = Array.isArray(input.tasks) ? input.tasks.length : 0
          const n =
            typeof input.n === 'number' && Number.isFinite(input.n) ? Math.trunc(input.n) : 0
          const count = Math.min(Math.max(tasks, n), MAX_SWARM_ADD_LAUNCHES)
          if (count > 1 && name)
            return { kind: 'other', title: `Add ${count} swarm workers (@${name}-1..${count})` }
          if (count > 1) return { kind: 'other', title: `Add ${count} swarm workers` }
          return { kind: 'other', title: name ? `Add swarm worker @${name}` : 'Add swarm worker' }
        }
        case 'kill':
          return {
            kind: 'other',
            title: name ? `Stop swarm worker @${name}` : 'Stop swarm worker',
          }
        case 'status':
          return { kind: 'other', title: 'Check swarm status' }
        case 'models':
          return { kind: 'other', title: 'List swarm models' }
        case 'model': {
          const model = trimmed(input.model)
          if (name && model) return { kind: 'other', title: `Switch @${name} model to ${model}` }
          if (name) return { kind: 'other', title: `Switch swarm model for @${name}` }
          if (model) return { kind: 'other', title: `Switch swarm model to ${model}` }
          return { kind: 'other', title: 'Switch swarm model' }
        }
        case 'title': {
          const title = trimmed(input.title)
          return { kind: 'other', title: title ? `Set swarm title "${title}"` : 'Set swarm title' }
        }
        case 'channel': {
          const op = trimmed(input.op)
          const name_ = channel(input.channel)
          if (op && name_) return { kind: 'other', title: `Swarm channel ${op} #${name_}` }
          return { kind: 'other', title: op ? `Swarm channel ${op}` : 'Manage swarm channels' }
        }
        case 'join': {
          const swarm = trimmed(input.swarm)
          return { kind: 'other', title: swarm ? `Join swarm ${swarm}` : 'Join swarm' }
        }
        default:
          return { kind: 'other', title: 'Run swarm' }
      }
    }
    case 'post_message': {
      const name = channel(input.channel)
      return {
        kind: 'other',
        title: name && name !== 'main' ? `Post to #${name}` : 'Post to swarm board',
      }
    }
    case 'read_board': {
      if (input.status === true) return { kind: 'other', title: 'Read swarm status' }
      const name = channel(input.channel)
      return {
        kind: 'other',
        title: name && name !== 'main' && name !== '*' ? `Read #${name}` : 'Read swarm board',
      }
    }
    case 'swarm_wait':
      return { kind: 'think', title: 'Wait for swarm board' }
  }
}

/**
 * agy's swarm and board tools (`swarm`, `post_message`, `read_board`,
 * `swarm_wait`) titled for what they do ("Post to #review", "Add 3 swarm
 * workers"), with a mark in `_meta.antigravity.swarm` naming the tool and
 * action. A call that is not one, or carries no title of agy's to replace, is
 * returned as it was. They stay ordinary tool calls of whoever made them; only
 * `swarm` with `action: "add"` starts a subagent (`antigravitySubtaskFromTool`).
 */
export function presentAntigravitySwarmTool(update: RecordValue): RecordValue {
  const tool = identifySwarmTool(update)
  if (!tool || titledTool(update.title) !== tool) return update
  const input = object(update.rawInput)
  const marked = antigravitySwarmMeta(update._meta)
  const action = marked?.action ?? trimmed(input.action)
  const presentation = swarmPresentation(tool, action, input)
  const meta = object(update._meta)
  return {
    ...update,
    kind: presentation.kind,
    title: presentation.title,
    _meta: {
      ...meta,
      antigravity: {
        ...object(meta.antigravity),
        swarm: { tool, ...(action ? { action } : {}) },
      },
    },
  }
}

// -------------------------------------------------------------- subagents

/** The calls that start a subagent of agy's own, by agy's titles for them.
 * `start_subagent` is what releases before 1.5 called it. */
const LAUNCH_TOOLS = new Set(['invoke_subagent', 'start_subagent'])

/** Whether a call is one of an MCP server's tools, by the name
 * `normalizeAntigravityToolUpdate` gave it. A server's tool of the same name
 * as agy's must never be read as a launch. */
const isMcpCall = (tool: ToolCall | ToolCallUpdate) =>
  typeof tool.toolName === 'string' && tool.toolName.startsWith('mcp__')

/** What a launch call is: a classic subagent, a swarm worker, or neither. */
export function antigravityLaunchKind(
  tool: Pick<ToolCall | ToolCallUpdate, 'title' | 'kind' | 'metadata' | 'rawInput' | 'toolName'>,
): 'subagent' | 'swarm' | undefined {
  if (isMcpCall(tool as ToolCall)) return undefined
  if (tool.kind !== undefined && tool.kind !== null && tool.kind !== 'other') return undefined
  const swarm = antigravitySwarmMeta(tool.metadata)
  if (swarm)
    return swarm.tool === 'swarm' && swarm.action?.toLowerCase() === 'add' ? 'swarm' : undefined
  const named = titledTool(tool.title)
  if (named === 'swarm') {
    const action = object(tool.rawInput).action
    return typeof action === 'string' && action.trim().toLowerCase() === 'add' ? 'swarm' : undefined
  }
  return named !== undefined && LAUNCH_TOOLS.has(named) ? 'subagent' : undefined
}

/** The conversation a `swarm add` call says it started, when it says. */
export function antigravitySwarmWorkerId(rawOutput: unknown): string | undefined {
  return trimmed(object(rawOutput).conversation_id)
}

/**
 * `subtasks.fromToolCall` for Antigravity: a call that starts subagents of
 * agy's own (`invoke_subagent`, `start_subagent`, `swarm` with `action:
 * "add"`) becomes one subagent record, keyed by the call's id for its whole
 * life. One call can start several children (a batch, or `swarm add` with
 * `n`); they share the record, as their launch shares the call.
 *
 * agy runs a child detached: the call completes as soon as the child starts,
 * and the child's end never comes back over ACP. So the call's own status
 * says only how the launch went (running, or failed); how the child ends is
 * read from agy's records (`createAntigravityChildWatch`), and a later
 * update of the call never restates it.
 */
export function antigravitySubtaskFromTool(
  tool: ToolCall | ToolCallUpdate,
  { tracked }: SubtaskToolContext,
): SubtaskUpdate | undefined {
  const launchKind = antigravityLaunchKind(tool)
  if (!tracked && !launchKind) return undefined
  const launches = antigravitySubagentLaunches(tool.rawInput)
  const described = launches ? describeAntigravityLaunches(launches) : undefined
  const types = [
    ...new Set((launches ?? []).flatMap((launch) => (launch.type ? [launch.type] : []))),
  ]
  const output = typeof tool.rawOutput === 'string' ? tool.rawOutput.trim() : undefined
  const model = trimmed(object(tool.rawOutput).model) ?? trimmed(object(tool.rawInput).model)
  const worker = antigravitySwarmWorkerId(tool.rawOutput)
  // Running from the first frame, even one still waiting on approval: a
  // later frame of a call already reported never restates its status, so a
  // `pending` here would outlive the approval. A refused or failed launch
  // fails the record.
  const status =
    tool.status === 'failed' ? ('failed' as const) : tracked ? undefined : ('running' as const)
  return {
    taskId: tool.toolCallId,
    ...(status ? { status } : {}),
    ...(status === 'failed' && output ? { statusReason: output.slice(0, 1000) } : {}),
    ...(described?.title
      ? { title: described.title }
      : tracked
        ? {}
        : { title: ANTIGRAVITY_SUBAGENT_FALLBACK_TITLE }),
    ...(described?.prompt
      ? { prompt: described.prompt }
      : !tracked && output
        ? { prompt: output }
        : {}),
    ...(types.length === 1 ? { subagentType: types[0] } : {}),
    ...(model ? { modelId: model } : {}),
    ...(worker ? { providerTaskId: worker } : {}),
    // agy offers no way to stop one child from outside (only the agent's own
    // `manage_subagents`), and no child is a session a person can prompt.
    stoppable: false,
    promptable: false,
  }
}
