import type {
  ModelListing,
  PlanDocument,
  PlanReviewOutcome,
  PlanTodo,
  PlanTodoStatus,
  Question,
  SubtaskUpdate,
} from '@agentpack/contract'
import { subtaskStatusFromTool } from '../backends/acp/extensions.js'
import { catalogConfigOptions } from './catalog-options.js'
import type { AcpProviderConfig } from './index.js'

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

const TODO_STATUSES: readonly PlanTodoStatus[] = [
  'pending',
  'in_progress',
  'completed',
  'cancelled',
]
const todoStatus = (value: unknown): PlanTodoStatus =>
  TODO_STATUSES.includes(value as PlanTodoStatus) ? (value as PlanTodoStatus) : 'pending'
const parseTodos = (value: unknown): PlanTodo[] =>
  (Array.isArray(value) ? value : []).map((raw, index) => {
    const todo = (raw ?? {}) as Record<string, unknown>
    return {
      id: str(todo.id) || `todo-${index}`,
      content: str(todo.content),
      status: todoStatus(todo.status),
    }
  })

/** Wire shape (cursor-agent 2026.07.01): {toolCallId, name?, overview?, plan:string,
 * todos:[{id,content,status}], isProject?, phases?:[{name, todos:[...]}]}. Params
 * carry no sessionId. An empty plan string is still a valid document. */
function parseCreatePlan(
  params: unknown,
): Omit<PlanDocument, 'requestId' | 'sessionId'> | undefined {
  if (!params || typeof params !== 'object') return undefined
  const p = params as Record<string, unknown>
  const phases = Array.isArray(p.phases)
    ? p.phases.map((raw) => {
        const phase = (raw ?? {}) as Record<string, unknown>
        return { name: str(phase.name), todos: parseTodos(phase.todos) }
      })
    : undefined
  return {
    ...(str(p.name) ? { name: str(p.name) } : {}),
    ...(str(p.overview) ? { overview: str(p.overview) } : {}),
    markdown: str(p.plan),
    todos: parseTodos(p.todos),
    ...(phases ? { phases } : {}),
    // `cursor/create_plan` is a blocking side-channel request: answering it
    // ends the turn that proposed the plan, so implementation only happens if
    // the host dispatches a fresh prompt afterwards.
    continuation: 'follow_up_turn',
  }
}

function respondCreatePlan(outcome: PlanReviewOutcome): unknown {
  if (outcome.outcome === 'accepted') return { outcome: { outcome: 'accepted' } }
  if (outcome.outcome === 'rejected')
    return { outcome: { outcome: 'rejected', reason: outcome.reason ?? 'User rejected plan' } }
  return { outcome: { outcome: 'cancelled' } }
}

/** Wire shape: {toolCallId, todos:[{id,content,status}], merge:boolean}. The
 * bridge discards the response. */
function parseUpdateTodos(params: unknown): { todos: PlanTodo[]; merge: boolean } | undefined {
  const p = (params ?? {}) as Record<string, unknown>
  if (!Array.isArray(p.todos)) return undefined
  return { todos: parseTodos(p.todos), merge: p.merge === true }
}

/** Wire shape (cursor-agent 2026.07.01): {toolCallId, title, questions:[{id, prompt,
 * options:[{id,label}], allowMultiple}]}. Params carry no sessionId. */
function parseAskQuestion(
  params: unknown,
): { title?: string; questions: Question[]; toolCallId?: string } | undefined {
  const p = (params ?? {}) as Record<string, unknown>
  if (!Array.isArray(p.questions)) return undefined
  const questions: Question[] = p.questions.map((raw, index) => {
    const q = (raw ?? {}) as Record<string, unknown>
    return {
      questionId: str(q.id) || `q${index}`,
      prompt: str(q.prompt),
      options: (Array.isArray(q.options) ? q.options : []).map((rawOption, optionIndex) => {
        const option = (rawOption ?? {}) as Record<string, unknown>
        return { optionId: str(option.id) || `o${optionIndex}`, label: str(option.label) }
      }),
      allowMultiple: q.allowMultiple === true,
      allowFreeText: true,
    }
  })
  if (questions.length === 0) return undefined
  const toolCallId = str(p.toolCallId)
  return { title: str(p.title) || undefined, questions, ...(toolCallId ? { toolCallId } : {}) }
}

/** Wire shape (cursor-agent 2026.07.01): subagentType is a nested tagged enum,
 * e.g. `{"custom":{"unspecified":{}}}` or `{"explore":{}}` — not the flat string
 * the tool docs suggest. Unwrap single-key objects to the innermost tag. */
function parseSubagentType(value: unknown, depth = 0): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (!value || typeof value !== 'object' || depth > 4) return undefined
  const keys = Object.keys(value as Record<string, unknown>)
  if (keys.length !== 1) return undefined
  const inner = (value as Record<string, unknown>)[keys[0]]
  return parseSubagentType(inner, depth + 1) ?? keys[0]
}

/** `cursor/task` fires as a BLOCKING request ~ms after the Task tool call
 * completes, carrying the metadata the fast-path tool_call never had:
 * {toolCallId, description, prompt, subagentType, model, agentId, durationMs}.
 * agentId is opaque — not loadable via session/load (verified live). */
function parseCursorTask(params: unknown): SubtaskUpdate | undefined {
  const p = (params ?? {}) as Record<string, unknown>
  const taskId = str(p.toolCallId)
  if (!taskId) return undefined
  return {
    taskId,
    ...(str(p.description) ? { description: str(p.description) } : {}),
    ...(str(p.prompt) ? { prompt: str(p.prompt) } : {}),
    ...(str(p.model) ? { modelId: str(p.model) } : {}),
    ...(typeof p.durationMs === 'number' ? { durationMs: p.durationMs } : {}),
    ...(parseSubagentType(p.subagentType)
      ? { subagentType: parseSubagentType(p.subagentType) }
      : {}),
  }
}

/** Cursor has already generated and written the image when this request
 * arrives. The response only acknowledges the interaction so the CLI can
 * finish the turn; the host separately projects the file into durable chat
 * state from the emitted extension_request event. */
function acknowledgeGeneratedImage(params: unknown): unknown {
  const p = (params ?? {}) as Record<string, unknown>
  return {
    outcome: {
      outcome: 'approved',
      ...(str(p.description) ? { description: str(p.description) } : {}),
    },
  }
}

/** `cursor/list_available_models` answers `{ models: [{ value, name,
 * configOptions? }] }`. `value` is the id the session's own model control
 * accepts, which is what makes a row read here safe to offer before any
 * session exists.
 *
 * Each model's `configOptions` are the same settings a session on it lists
 * (measured 2026-09-28, cursor-agent with `parameterizedModelPicker`): the
 * ids, values and defaults match what `session/set_config_option` accepts,
 * e.g. `context` 300k/1m, `effort` or `reasoning` or `reasoning_effort`,
 * `fast` and `thinking` as "false"/"true" selects. They are kept so a draft can
 * offer them; a live session's own list replaces them. */
export function cursorModelListing(response: unknown): ModelListing {
  const models = (response as { models?: unknown } | null | undefined)?.models
  if (!Array.isArray(models)) return {}
  const seen = new Set<string>()
  const availableModels = models.flatMap((value) => {
    const model = (value ?? {}) as Record<string, unknown>
    const id = str(model.value).trim()
    const displayName = str(model.name).trim()
    if (!id || !displayName || seen.has(id)) return []
    seen.add(id)
    // Kept even when empty: `[]` is Cursor saying this model has no settings
    // (Auto, Gemini 3.1 Pro), which a draft must not fill from another model.
    const configOptions = Array.isArray(model.configOptions)
      ? catalogConfigOptions(model.configOptions)
      : undefined
    return [{ id, displayName, ...(configOptions ? { configOptions } : {}) }]
  })
  return availableModels.length > 0 ? { availableModels } : {}
}

export const cursor: AcpProviderConfig = {
  kind: 'acp',
  id: 'cursor',
  displayName: 'Cursor',
  command: {
    bin: 'agent',
    args: ['acp'],
    envOverride: 'ACP_CURSOR_BIN',
    fallbackEnvOverride: 'ACP_AGENT_BIN',
  },
  auth: {
    methodHints: ['cursor_login', 'cursor'],
    tolerateAuthenticateFailure: false,
    loginInstruction: 'Sign in to Cursor and retry.',
  },
  // Cursor sends `cursor/ask_question` and `cursor/create_plan` with a
  // toolCallId but no sessionId. One process owns one session, so the
  // correlation target is unambiguous and no quirk is needed.
  quirks: { hostToolMark: 'providerIdentifier', autoAllowAlways: true },
  // Cursor's own modes are agent (asks before commands), ask (read-only
  // answers) and plan. The levels all run in agent, with the host answering
  // what it asks as far as the level goes; ask is not offered. It has no
  // reviewer of its own, so there is no Auto.
  access: {
    'full-access': { agentMode: 'agent', approve: 'all' },
    'accept-edits': { agentMode: 'agent', approve: 'edits' },
    supervised: { agentMode: 'agent', approve: 'none' },
  },
  capabilities: {
    canSetModel: true,
    canSetMode: true,
    canSetConfigOption: true,
    canDeleteSession: false,
    canLoadSession: true,
    canListSessions: true,
    canCancelPrompt: true,
    // ACP has no way to add to a running prompt; a message sent mid-turn queues.
    canSteer: false,
    supportsPlans: true,
    supportsAvailableCommands: true,
    // Probed 2026-07-24 (cursor-agent 2026.07.23): cursor emits no `usage_update`
    // and its PromptResponse carries no `usage`, so there is nothing to meter.
    supportsUsage: false,
    supportsPermissionRequests: true,
    supportsAuthentication: true,
    supportsThoughtStreaming: true,
    supportsSubtasks: true,
    supportsExtensions: true,
    supportsQuestions: true,
    // ACP has no background work that outlives a turn.
    supportsBackgroundTasks: false,
  },
  extensions: {
    // Unlisted methods fall back to ExtensionRegistry defaults (requests →
    // cancelled outcome, notifications → no-op).
    requests: {
      // Fallback when the question wait is cancelled or times out.
      'cursor/ask_question': () => ({
        outcome: { outcome: 'skipped', reason: 'User skipped questions' },
      }),
      'cursor/generate_image': acknowledgeGeneratedImage,
    },
    questions: {
      'cursor/ask_question': {
        parse: parseAskQuestion,
        respond: (outcome) => {
          if (outcome.outcome !== 'answered')
            return { outcome: { outcome: 'skipped', reason: 'User skipped questions' } }
          return {
            outcome: {
              outcome: 'answered',
              answers: outcome.answers.map((answer) => ({
                questionId: answer.questionId,
                // The ACP bridge drops freeform_text, so ship typed answers as an
                // option id — ids are semantic strings the model reads directly.
                selectedOptionIds: [
                  ...(answer.selectedOptionIds ?? []),
                  ...(answer.text?.trim() ? [answer.text.trim()] : []),
                ],
              })),
            },
          }
        },
      },
    },
    plans: {
      'cursor/create_plan': { parse: parseCreatePlan, respond: respondCreatePlan },
    },
    planSnapshots: {
      'cursor/update_todos': parseUpdateTodos,
    },
  },
  subtasks: {
    // Live: one opaque `Task` tool_call (fast path: title "Task: Subagent task",
    // rawInput only {_toolName:"task"}); the subagent's own activity never
    // streams. Completion rawOutput is {durationMs, isBackground}.
    fromToolCall: (tool, { tracked }) => {
      const input = (tool.rawInput ?? {}) as Record<string, unknown>
      if (!tracked && input._toolName !== 'task') return undefined
      const output = (tool.rawOutput ?? {}) as Record<string, unknown>
      const title = str(tool.title)
        .replace(/^Task:\s*/, '')
        .trim()
      return {
        taskId: tool.toolCallId,
        status: subtaskStatusFromTool(tool.status),
        ...(title ? { title } : {}),
        ...(str(input.description) ? { description: str(input.description) } : {}),
        ...(str(input.prompt) ? { prompt: str(input.prompt) } : {}),
        ...(parseSubagentType(input.subagentType)
          ? { subagentType: parseSubagentType(input.subagentType) }
          : {}),
        ...(typeof output.durationMs === 'number' ? { durationMs: output.durationMs } : {}),
      }
    },
    fromExtension: {
      'cursor/task': parseCursorTask,
    },
  },
  models: {
    catalog: {
      via: 'extension',
      method: 'cursor/list_available_models',
      read: cursorModelListing,
      // Cursor keeps no record of a session that was never prompted:
      // `session/load` on one answers "Session not found". So a session
      // opened only to ask leaves nothing in the user's history.
      sessionFallback: true,
      // Agent, Plan and Ask are only listed by `session/new`; for the same
      // reason, asking costs nothing the user can see.
      modesFromSession: true,
    },
  },
}
