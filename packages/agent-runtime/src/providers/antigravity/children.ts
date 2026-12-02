// Ported from T3 Code (MIT): apps/server/src/provider/acp/AntigravityChildWork.ts
// and AntigravityProfilePaths.ts (reading agy's records of its subagents).
import { constants } from 'node:fs'
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { SubtaskStatus, SubtaskUpdate, ToolCall, ToolCallUpdate } from '@agentpack/contract'
import type { AcpSubtaskReport, AcpSubtaskWatch } from '../index.js'
import { ANTIGRAVITY_APP_DATA_DIR } from './profile.js'
import {
  antigravityLaunchKind,
  antigravitySubagentLaunches,
  antigravitySwarmWorkerId,
  describeAntigravityLaunches,
  type AntigravityLaunch,
} from './subagents.js'
import {
  parseTranscriptLine,
  transcriptEntries,
  type TranscriptEntry,
  type TranscriptStep,
} from './transcript.js'

/*
 * How agy 1.5 keeps its subagents, as T3 Code read it (and its fixtures
 * record): nothing of a child's work goes over ACP. The parent's stream
 * carries only the call that started it (`invoke_subagent`, or `swarm` with
 * `action: "add"`), which completes at once; the child runs on as a
 * conversation of its own, written under the profile:
 *
 *   <geminiDir>/antigravity-acp/brain/<conversation>/.system_generated/
 *     logs/transcript.jsonl     what the conversation did, one step a line
 *     messages/<id>.json        its inbox: {sender, content, sourceMetadata}
 *     subagents/<child>.json    a child it started: {conversationId, state,
 *                               subagentDescriptor: {typeName, role}}
 *     swarm/members.json        its swarm's roster, when it runs one
 *
 * A child's inbox holds the message that launched it, whose
 * `sourceMetadata.tool.toolCall.id` is the launching call's id. A child ends
 * by writing to its parent's inbox (or the runtime writes "Subagent <id> has
 * gone idle. This was the subagent's most recent response: ..." for it); a
 * killed one only has its record's `state` set to `SUBAGENT_STATE_KILLED`; a
 * swarm worker's roster entry says whether it works, is parked or was killed.
 *
 * So this follows them by reading those files, read-only and bounded, never
 * through a link (a link could point at another child's records).
 */

const NATIVE_ID = /^[A-Za-z0-9-]{1,64}$/
const MAX_RECORD_BYTES = 1024 * 1024
const TRANSCRIPT_TAIL_BYTES = 256 * 1024
const MAX_MESSAGE_FILES = 256
const MAX_CHILD_RECORDS = 64
/** Subagents followed at once, nested ones included. */
const MAX_TASKS = 64
/** Settled subagents kept, in case their parent sends them more work. */
const MAX_SETTLED = 32
/** How deep nested subagents are followed (1 is the session's own). */
export const ANTIGRAVITY_MAX_DEPTH = 3
const RESULT_LIMIT = 16_000

const IDLE_NOTICE = /has gone idle\.\s*This was the subagent's most recent response:\s*/u

type RecordValue = Record<string, unknown>
const isRecord = (value: unknown): value is RecordValue =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const trimmed = (value: unknown): string | undefined => text(value)?.trim() || undefined

// ------------------------------------------------------------------- files

/**
 * A path below the profile that is exactly where it says: every component
 * exists, none is a link, and the whole resolves to itself. Undefined
 * otherwise, never an error.
 */
async function managed(
  root: string,
  segments: readonly string[],
  kind: 'file' | 'directory',
): Promise<{ path: string; size: number; mtimeMs: number } | undefined> {
  let current = root
  let info: Awaited<ReturnType<typeof lstat>> | undefined
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment)
    info = await lstat(current).catch(() => undefined)
    const last = index === segments.length - 1
    if (
      !info ||
      info.isSymbolicLink() ||
      (last && kind === 'file' ? !info.isFile() : !info.isDirectory())
    )
      return undefined
  }
  if (!info) return undefined
  if ((await realpath(current).catch(() => undefined)) !== current) return undefined
  return { path: current, size: Number(info.size), mtimeMs: Number(info.mtimeMs) }
}

async function readJson(root: string, segments: readonly string[]): Promise<unknown> {
  const file = await managed(root, segments, 'file')
  if (!file || file.size > MAX_RECORD_BYTES) return undefined
  const raw = await readFile(file.path, 'utf8').catch(() => undefined)
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

/** The last `bytes` of a file, from a line boundary. */
async function readTail(path: string, bytes: number): Promise<string | undefined> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(
    () => undefined,
  )
  if (!handle) return undefined
  try {
    const info = await handle.stat()
    if (!info.isFile()) return undefined
    const tailStart = Math.max(0, info.size - bytes)
    // One byte more says whether the tail starts on a line.
    const readStart = Math.max(0, tailStart - 1)
    const buffer = Buffer.alloc(info.size - readStart)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readStart)
    const read = buffer.subarray(0, bytesRead)
    let from = 0
    if (tailStart > 0) {
      const newline = read.indexOf(0x0a)
      if (newline === -1) return ''
      from = newline + 1
    }
    return read.toString('utf8', from)
  } finally {
    await handle.close()
  }
}

const brain = (conversationId: string, ...rest: string[]) => [
  ANTIGRAVITY_APP_DATA_DIR,
  'brain',
  conversationId,
  '.system_generated',
  ...rest,
]

type InboxMessage = {
  file: string
  sender: string
  content?: string
  /** `sourceMetadata.conversationId`: whom a `system` notice is about. */
  about?: string
  launch?: { id: string; name: string; conversationId?: string; args?: unknown }
}

function inboxMessage(file: string, raw: unknown): InboxMessage | undefined {
  if (!isRecord(raw) || typeof raw.sender !== 'string') return undefined
  const source = isRecord(raw.sourceMetadata) ? raw.sourceMetadata : {}
  const tool = isRecord(source.tool) ? source.tool : {}
  const call = isRecord(tool.toolCall) ? tool.toolCall : undefined
  let args: unknown
  if (call && typeof call.argumentsJson === 'string') {
    try {
      args = JSON.parse(call.argumentsJson) as unknown
    } catch {
      args = undefined
    }
  }
  return {
    file,
    sender: raw.sender,
    ...(text(raw.content) !== undefined ? { content: text(raw.content) } : {}),
    ...(trimmed(source.conversationId) ? { about: trimmed(source.conversationId) } : {}),
    ...(call && typeof call.id === 'string' && typeof call.name === 'string'
      ? {
          launch: {
            id: call.id,
            name: call.name,
            ...(trimmed(tool.conversationId)
              ? { conversationId: trimmed(tool.conversationId) }
              : {}),
            ...(args !== undefined ? { args } : {}),
          },
        }
      : {}),
  }
}

/** A conversation's inbox, the messages named in `skip` left out. */
async function readInbox(
  root: string,
  conversationId: string,
  skip?: ReadonlySet<string>,
): Promise<InboxMessage[]> {
  const directory = brain(conversationId, 'messages')
  const inbox = await managed(root, directory, 'directory')
  if (!inbox) return []
  const names = (await readdir(inbox.path).catch(() => [] as string[]))
    .filter((name) => name.endsWith('.json') && name !== 'read.json' && !skip?.has(name))
    .sort()
    .slice(0, MAX_MESSAGE_FILES)
  const messages: { message: InboxMessage; at: number }[] = []
  for (const name of names) {
    const file = await managed(root, [...directory, name], 'file')
    if (!file || file.size > MAX_RECORD_BYTES) continue
    const raw = await readFile(file.path, 'utf8').catch(() => undefined)
    if (raw === undefined) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      // Half written: read again next time.
      continue
    }
    const message = inboxMessage(name, parsed)
    if (message) messages.push({ message, at: file.mtimeMs })
  }
  return messages.sort((left, right) => left.at - right.at).map((entry) => entry.message)
}

type ChildRecord = { conversationId: string; role?: string; type?: string; killed: boolean }

async function readChildRecords(root: string, parentId: string): Promise<ChildRecord[]> {
  const directory = await managed(root, brain(parentId, 'subagents'), 'directory')
  if (!directory) return []
  const ids = (await readdir(directory.path).catch(() => [] as string[]))
    .flatMap((name) =>
      name.endsWith('.json') && NATIVE_ID.test(name.slice(0, -5)) ? [name.slice(0, -5)] : [],
    )
    .sort()
    .slice(0, MAX_CHILD_RECORDS)
  const records: ChildRecord[] = []
  for (const id of ids) {
    const raw = await readJson(root, brain(parentId, 'subagents', `${id}.json`))
    if (!isRecord(raw)) continue
    if (raw.conversationId !== undefined && raw.conversationId !== id) continue
    const descriptor = isRecord(raw.subagentDescriptor) ? raw.subagentDescriptor : {}
    records.push({
      conversationId: id,
      ...(trimmed(descriptor.role) ? { role: trimmed(descriptor.role) } : {}),
      ...(trimmed(descriptor.typeName) ? { type: trimmed(descriptor.typeName) } : {}),
      killed: raw.state === 'SUBAGENT_STATE_KILLED',
    })
  }
  return records
}

type SwarmMember = { name: string; killed: boolean; stopped: boolean; parked: boolean }

async function readSwarmRoster(root: string, parentId: string): Promise<Map<string, SwarmMember>> {
  const raw = await readJson(root, brain(parentId, 'swarm', 'members.json'))
  const roster = new Map<string, SwarmMember>()
  const members = isRecord(raw) && isRecord(raw.members) ? raw.members : {}
  for (const [name, value] of Object.entries(members)) {
    if (!isRecord(value)) continue
    const conversationId = trimmed(value.conversation_id)
    if (!conversationId || !NATIVE_ID.test(conversationId) || value.role === 'coordinator') continue
    roster.set(conversationId, {
      name,
      killed: value.killed === true || value.desired_state === 'KILLED' || value.phase === 'KILLED',
      stopped: value.desired_state === 'STOPPED' || value.phase === 'STOPPED',
      parked: value.wake_mode === 'mentions' || value.wake_mode === 'anything',
    })
  }
  return roster
}

/** "Swarm Worker (shard-1)" is how agy names worker `@shard-1`. */
function swarmLabel(role: string | undefined): string | undefined {
  const match = /^Swarm Worker \((.+)\)$/u.exec(role?.trim() ?? '')
  return match?.[1] ? `@${match[1].trim()}` : undefined
}

// ------------------------------------------------------------------- state

type Child = {
  conversationId: string
  role: string
  prompt: string
  /** The transcript as last read, to skip an unchanged file. */
  seen?: { size: number; mtimeMs: number }
  /** Entries already emitted, with what was said of each. */
  emitted: Map<string, { status?: string; output?: string; length?: number }>
  lastKind?: 'text' | 'thought' | 'tool'
  lastText?: string
  toolCalls: number
  activity?: string
  /** What it reported to its parent, once it did. */
  report?: string
  done: boolean
  killed: boolean
}

type Task = {
  taskId: string
  /** The conversation whose agent started it: the session's, or a child's. */
  parentId: string
  parentTaskId?: string
  depth: number
  /** agy's id for the launching call, when it is the ACP call's own. */
  callId?: string
  launches: AntigravityLaunch[]
  swarm: boolean
  workerId?: string
  children: Child[]
  resolved: boolean
  state: 'running' | 'settled' | 'ended'
  background: boolean
  trackedAt: number
  /** Polls since every child was seen done; one more read before settling. */
  doneFor: number
  settledAt?: number
  /** What it was last said to be doing, said again only when it changes. */
  activity?: string
  toolCalls?: number
}

export type AntigravityChildWatchOptions = {
  geminiDir: string
  intervalMs?: number
  /** How long a launch may go unmatched to agy's records before it is given up. */
  resolveTimeoutMs?: number
  now?: () => number
}

/**
 * Follows the subagents an Antigravity session starts (see above), as an
 * `AcpSubtaskWatch`: each one's work goes to its child (`subtaskId`), its
 * record says when it ends and with what answer, a nested one is followed
 * under the child that started it, and one its parent sends more work to
 * runs again. One per session process.
 *
 * Fails closed: a record it cannot read, or cannot prove is the one it
 * wants, is left alone, and a launch it never finds a record for is ended
 * with a reason after `resolveTimeoutMs`.
 */
export function createAntigravityChildWatch(
  options: AntigravityChildWatchOptions,
): AcpSubtaskWatch {
  const now = options.now ?? Date.now
  const resolveTimeoutMs = options.resolveTimeoutMs ?? 180_000
  const tasks = new Map<string, Task>()
  /** Which task each child conversation belongs to. */
  const claimed = new Map<string, string>()
  /** Messages read from each parent conversation's inbox, by sender. */
  const inboxes = new Map<string, { files: Set<string>; bySender: Map<string, InboxMessage[]> }>()
  let turnActive = false
  let profile: string | undefined

  const profileRoot = async () =>
    (profile ??= await realpath(options.geminiDir).catch(() => undefined))

  const live = (task: Task) => task.state === 'running'
  /** Settled ones are looked at while their parent's turn runs (only then can
   * the parent send them more work), and briefly after they settle. */
  const revivable = (task: Task) =>
    task.state === 'settled' &&
    task.resolved &&
    (turnActive || now() - (task.settledAt ?? 0) < 30_000)

  const forget = () => {
    const settled = [...tasks.values()].filter((task) => task.state !== 'running')
    for (const task of settled.slice(0, Math.max(0, settled.length - MAX_SETTLED))) {
      tasks.delete(task.taskId)
      for (const child of task.children) claimed.delete(child.conversationId)
    }
  }

  const childOf = (conversationId: string, launch: AntigravityLaunch | undefined): Child => ({
    conversationId,
    role: launch?.role ?? '',
    prompt: launch?.prompt ?? '',
    emitted: new Map(),
    toolCalls: 0,
    done: false,
    killed: false,
  })

  // -------------------------------------------------------------- tracking

  const track = (update: SubtaskUpdate, tool: ToolCall | ToolCallUpdate) => {
    const known = tasks.get(update.taskId)
    if (known) {
      // A later frame of the call: what it adds (a swarm worker's id) or
      // that the launch failed after all.
      const worker = antigravitySwarmWorkerId(tool.rawOutput)
      if (worker && !known.resolved && NATIVE_ID.test(worker)) known.workerId = worker
      if (update.status === 'failed' && known.state === 'running') known.state = 'ended'
      return
    }
    if (update.status === 'failed' || tasks.size >= MAX_TASKS) return
    const launches = antigravitySubagentLaunches(tool.rawInput) ?? []
    const worker = antigravitySwarmWorkerId(tool.rawOutput)
    tasks.set(update.taskId, {
      taskId: update.taskId,
      parentId: '',
      depth: 1,
      callId: tool.toolCallId,
      launches,
      swarm: antigravityLaunchKind(tool) === 'swarm',
      ...(worker && NATIVE_ID.test(worker) ? { workerId: worker } : {}),
      children: [],
      resolved: false,
      state: 'running',
      background: false,
      trackedAt: now(),
      doneFor: 0,
    })
  }

  // ------------------------------------------------------------ resolving

  /** Find the conversations a launch started, from agy's records. */
  const resolve = async (root: string, task: Task) => {
    if (task.workerId) {
      if (!claimed.has(task.workerId)) {
        task.children = [childOf(task.workerId, task.launches[0])]
        task.resolved = true
        claimed.set(task.workerId, task.taskId)
      }
      return
    }
    const records = await readChildRecords(root, task.parentId)
    const otherCalls = new Set(
      [...tasks.values()].flatMap((other) =>
        other !== task && other.parentId === task.parentId && other.callId ? [other.callId] : [],
      ),
    )
    const byId: { record: ChildRecord; message: InboxMessage }[] = []
    const byText: { record: ChildRecord; message: InboxMessage }[] = []
    const described = describeAntigravityLaunches(task.launches)
    for (const record of records) {
      if (claimed.has(record.conversationId)) continue
      const messages = await readInbox(root, record.conversationId)
      const launch = messages.find(
        (message) =>
          message.sender === task.parentId &&
          message.launch !== undefined &&
          (message.launch.name === 'invoke_subagent' || message.launch.name === 'swarm') &&
          (message.launch.conversationId === undefined ||
            message.launch.conversationId === task.parentId),
      )
      if (!launch?.launch) continue
      if (task.callId !== undefined && launch.launch.id === task.callId) {
        byId.push({ record, message: launch })
        continue
      }
      // A launch whose ACP id is not agy's own (a call that asked first, or
      // one a child made) is matched by its text, and only to a child no
      // other call of this conversation names as its own.
      if (otherCalls.has(launch.launch.id)) continue
      const sent = antigravitySubagentLaunches(launch.launch.args)
      const sentText = sent ? describeAntigravityLaunches(sent) : undefined
      const prompt = launch.content?.trim()
      const sameText =
        (sentText !== undefined &&
          sentText.title === described.title &&
          sentText.prompt === described.prompt) ||
        (task.launches.length === 1 &&
          prompt !== undefined &&
          prompt === task.launches[0]!.prompt.trim())
      if (sameText) byText.push({ record, message: launch })
    }
    let matched = byId
    if (matched.length === 0) {
      // Text proves only a single match, and only for a single launch.
      if (byText.length !== 1 || task.launches.length > 1) return
      matched = byText
    }
    const ordered = [...matched].sort((left, right) =>
      (swarmLabel(left.record.role) ?? left.record.role ?? '').localeCompare(
        swarmLabel(right.record.role) ?? right.record.role ?? '',
        undefined,
        { numeric: true },
      ),
    )
    task.children = ordered.map(({ record, message }, index) => {
      const label = swarmLabel(record.role)
      const launch = label
        ? (task.launches.find((entry) => entry.role.startsWith(label)) ?? {
            role: label,
            prompt: message.content ?? '',
          })
        : (task.launches[index] ?? { role: record.role ?? '', prompt: message.content ?? '' })
      const child = childOf(record.conversationId, launch)
      if (message.content?.trim()) child.prompt = message.content.trim()
      return child
    })
    for (const child of task.children) claimed.set(child.conversationId, task.taskId)
    task.resolved = true
  }

  // -------------------------------------------------------------- reading

  /** New messages in a conversation's inbox, filed by sender. */
  const refreshInbox = async (root: string, conversationId: string) => {
    let inbox = inboxes.get(conversationId)
    if (!inbox) inboxes.set(conversationId, (inbox = { files: new Set(), bySender: new Map() }))
    for (const message of await readInbox(root, conversationId, inbox.files)) {
      inbox.files.add(message.file)
      // A runtime notice about a child is filed under that child.
      const sender = message.sender === 'system' && message.about ? message.about : message.sender
      const list = inbox.bySender.get(sender) ?? []
      list.push(message)
      inbox.bySender.set(sender, list.slice(-16))
    }
    return inbox
  }

  /** The report a child left its parent, taken once. */
  const takeReport = (
    inbox: { bySender: Map<string, InboxMessage[]> },
    child: Child,
  ): string | undefined => {
    const messages = inbox.bySender.get(child.conversationId)
    const message = messages?.shift()
    if (!message) return undefined
    const content = message.content?.trim() ?? ''
    if (message.sender === 'system') {
      const idle = IDLE_NOTICE.exec(content)
      return idle ? content.slice(idle.index + idle[0].length).trim() : content
    }
    return content
  }

  /** What a child did since last time, as its subagent's work. */
  const drain = async (
    root: string,
    task: Task,
    child: Child,
    reports: AcpSubtaskReport[],
    finalize: boolean,
  ): Promise<void> => {
    const transcript = await managed(
      root,
      brain(child.conversationId, 'logs', 'transcript.jsonl'),
      'file',
    )
    if (!transcript) return
    if (
      !finalize &&
      child.seen?.size === transcript.size &&
      child.seen.mtimeMs === transcript.mtimeMs
    )
      return
    const contents = await readTail(transcript.path, TRANSCRIPT_TAIL_BYTES).catch(() => undefined)
    if (contents === undefined) return
    child.seen = { size: transcript.size, mtimeMs: transcript.mtimeMs }
    const steps = contents.split('\n').flatMap((line): TranscriptStep[] => {
      const step = parseTranscriptLine(line)
      return step ? [step] : []
    })
    const entries = transcriptEntries(steps, {
      prompt: child.prompt,
      prefix: `${child.conversationId}:`,
    })
    const labelled = task.children.length > 1 && child.role !== ''
    for (const entry of entries) emit(task, child, entry, labelled, reports, finalize)
  }

  const emit = (
    task: Task,
    child: Child,
    entry: TranscriptEntry,
    labelled: boolean,
    reports: AcpSubtaskReport[],
    finalize: boolean,
  ) => {
    const said = child.emitted.get(entry.id)
    const work = (update: RecordValue) => reports.push({ taskId: task.taskId, work: update })
    switch (entry.kind) {
      case 'thought':
      case 'text': {
        const previous = said?.length ?? 0
        if (entry.text.length <= previous) return
        const fresh = entry.text.slice(previous)
        const separate = previous === 0 && child.lastKind === entry.kind
        const label =
          previous === 0 && labelled && entry.kind === 'text' ? `**${child.role}**\n\n` : ''
        work({
          sessionUpdate: entry.kind === 'text' ? 'agent_message_chunk' : 'agent_thought_chunk',
          content: { type: 'text', text: `${separate ? '\n\n' : ''}${label}${fresh}` },
        })
        child.emitted.set(entry.id, { length: entry.text.length })
        child.lastKind = entry.kind
        if (entry.kind === 'text') child.lastText = entry.text
        return
      }
      case 'message':
        if (said) return
        child.emitted.set(entry.id, {})
        // To a settled child, more work: it runs again, and what follows is
        // that run's. To a running one, a message it reads as it works.
        if (task.state === 'settled') revive(task, entry.text, reports)
        else
          reports.push({
            taskId: task.taskId,
            notice: {
              kind: 'info',
              message: `Message from the agent that started it: ${entry.text}`,
            },
          })
        return
      case 'error':
        if (said) return
        child.emitted.set(entry.id, {})
        reports.push({ taskId: task.taskId, notice: { kind: 'warning', message: entry.text } })
        return
      case 'tool': {
        // Settling: a call still open never gets its result now.
        const status =
          finalize && entry.status === 'in_progress'
            ? child.killed
              ? 'failed'
              : 'completed'
            : entry.status
        const output = JSON.stringify(entry.update.rawOutput ?? null)
        if (!said) {
          work({ ...entry.update, status })
          child.emitted.set(entry.id, { status, output })
          child.toolCalls += 1
          child.activity = typeof entry.update.title === 'string' ? entry.update.title : entry.name
          child.lastKind = 'tool'
          nested(task, child, entry, reports)
          return
        }
        if (said.status === status && said.output === output) return
        work({
          ...entry.update,
          sessionUpdate: 'tool_call_update',
          status,
        })
        child.emitted.set(entry.id, { status, output })
        return
      }
    }
  }

  /** A child starting subagents of its own: each launch call is a nested
   * subagent, in place of the call, followed under the child. */
  const nested = (
    task: Task,
    child: Child,
    entry: Extract<TranscriptEntry, { kind: 'tool' }>,
    reports: AcpSubtaskReport[],
  ) => {
    if (task.depth >= ANTIGRAVITY_MAX_DEPTH || tasks.size >= MAX_TASKS) return
    const kind = antigravityLaunchKind({
      title: `Run ${entry.name}`,
      kind: 'other',
      rawInput: entry.args,
    })
    if (!kind || tasks.has(entry.id)) return
    const launches = antigravitySubagentLaunches(entry.args)
    if (!launches) return
    const described = describeAntigravityLaunches(launches)
    const types = [...new Set(launches.flatMap((launch) => (launch.type ? [launch.type] : [])))]
    tasks.set(entry.id, {
      taskId: entry.id,
      parentId: child.conversationId,
      parentTaskId: task.taskId,
      depth: task.depth + 1,
      launches,
      swarm: kind === 'swarm',
      children: [],
      resolved: false,
      state: 'running',
      background: task.background,
      trackedAt: now(),
      doneFor: 0,
    })
    reports.push({
      subtask: {
        taskId: entry.id,
        toolCallId: entry.id,
        parentTaskId: task.taskId,
        depth: task.depth + 1,
        status: 'running',
        title: described.title || 'Antigravity subagent',
        prompt: described.prompt,
        ...(types.length === 1 ? { subagentType: types[0] } : {}),
        ...(task.background ? { background: true } : {}),
        stoppable: false,
        promptable: false,
      },
    })
  }

  // ------------------------------------------------------------- settling

  const resultOf = (task: Task): string | undefined => {
    const parts = task.children.flatMap((child) => {
      const answer = (child.report ?? child.lastText)?.trim()
      if (!answer) return []
      return [
        task.children.length > 1
          ? `**${child.role || child.conversationId}**\n\n${answer}`
          : answer,
      ]
    })
    const joined = parts.join('\n\n')
    return joined ? joined.slice(0, RESULT_LIMIT) : undefined
  }

  const settle = (task: Task, reports: AcpSubtaskReport[]) => {
    task.state = 'settled'
    task.settledAt = now()
    task.doneFor = 0
    // Anything more a child wrote before it settled was this run's.
    for (const child of task.children)
      inboxes.get(task.parentId)?.bySender.delete(child.conversationId)
    const cancelled = task.children.length > 0 && task.children.every((child) => child.killed)
    const result = resultOf(task)
    const toolCalls = task.children.reduce((sum, child) => sum + child.toolCalls, 0)
    reports.push({
      subtask: {
        taskId: task.taskId,
        status: cancelled ? 'cancelled' : 'completed',
        ...(cancelled ? { statusReason: 'Antigravity stopped it.' } : {}),
        ...(result ? { resultText: result } : {}),
        toolCallCount: toolCalls,
        durationMs: Math.max(0, now() - task.trackedAt),
      },
    })
  }

  const revive = (task: Task, prompt: string | undefined, reports: AcpSubtaskReport[]) => {
    task.state = 'running'
    task.settledAt = undefined
    task.trackedAt = now()
    task.background = !turnActive
    for (const child of task.children) {
      child.done = false
      child.report = undefined
      child.killed = false
    }
    reports.push({
      subtask: {
        taskId: task.taskId,
        status: 'running',
        ...(prompt ? { prompt } : {}),
        ...(task.background ? { background: true } : {}),
        // Names the run as a new one (the host starts its message over).
        providerTaskId: task.children[0]?.conversationId ?? task.taskId,
      },
    })
  }

  const giveUp = (task: Task, reports: AcpSubtaskReport[]) => {
    task.state = 'ended'
    reports.push({
      subtask: {
        taskId: task.taskId,
        status: 'completed',
        statusReason:
          "OpenManager could not find Antigravity's record of this subagent, so its work is not shown here. Its answer goes to the agent that started it.",
      },
    })
  }

  // ---------------------------------------------------------------- watch

  const poll = async (context: { sessionId: string; turnActive: boolean }) => {
    turnActive = context.turnActive
    const reports: AcpSubtaskReport[] = []
    if (!NATIVE_ID.test(context.sessionId)) {
      for (const task of tasks.values()) if (live(task) && !task.resolved) giveUp(task, reports)
      return reports
    }
    const root = await profileRoot()
    for (const task of tasks.values()) if (task.depth === 1) task.parentId = context.sessionId
    const rosters = new Map<string, Map<string, SwarmMember>>()
    const roster = async (parentId: string) => {
      let found = rosters.get(parentId)
      if (!found && root) rosters.set(parentId, (found = await readSwarmRoster(root, parentId)))
      return found ?? new Map<string, SwarmMember>()
    }
    // Insertion order: a nested subagent is followed after the one above it.
    for (const task of [...tasks.values()]) {
      if (!live(task) && !revivable(task)) continue
      if (!task.resolved) {
        if (root) await resolve(root, task)
        if (!task.resolved) {
          if (now() - task.trackedAt > resolveTimeoutMs) giveUp(task, reports)
          continue
        }
        reports.push({
          subtask: {
            taskId: task.taskId,
            providerTaskId: task.children.map((child) => child.conversationId).join(','),
          },
        })
      }
      if (!root) continue
      const inbox = await refreshInbox(root, task.parentId)
      const records = live(task) && !task.swarm ? await readChildRecords(root, task.parentId) : []
      const members = task.swarm ? await roster(task.parentId) : undefined
      // A swarm worker woken again (the roster says it works) runs again
      // before what it does next is read, so that work is the new run's.
      if (members && task.state === 'settled') {
        const woken = task.children.some((child) => {
          const member = members.get(child.conversationId)
          return member && !(member.killed || member.stopped || member.parked)
        })
        if (woken) revive(task, undefined, reports)
      }
      for (const child of task.children) {
        await drain(root, task, child, reports, false)
        if (members) {
          const member = members.get(child.conversationId)
          if (member) {
            child.killed = member.killed
            child.done = member.killed || member.stopped || member.parked
          }
          continue
        }
        // A settled one's next report belongs to the run a follow-up starts.
        if (task.state === 'settled') continue
        if (records.find((record) => record.conversationId === child.conversationId)?.killed) {
          child.killed = true
          child.done = true
        }
        const report = takeReport(inbox, child)
        if (report !== undefined) {
          child.report = report || child.report
          child.done = true
        }
      }
      if (task.state === 'settled') continue
      const activity = task.children
        .map((child) => child.activity)
        .filter((value): value is string => !!value)
        .at(-1)
      const toolCalls = task.children.reduce((sum, child) => sum + child.toolCalls, 0)
      if (activity && (activity !== task.activity || toolCalls !== task.toolCalls)) {
        task.activity = activity
        task.toolCalls = toolCalls
        reports.push({
          subtask: {
            taskId: task.taskId,
            currentActivity: activity,
            toolCallCount: toolCalls,
          },
        })
      }
      if (task.children.length > 0 && task.children.every((child) => child.done)) {
        // Seen done: read once more next time (agy may write its last step
        // after the report) and settle then.
        task.doneFor += 1
        if (task.doneFor >= 2) {
          for (const child of task.children) await drain(root, task, child, reports, true)
          settle(task, reports)
        }
      } else task.doneFor = 0
    }
    forget()
    return dedupeActivity(reports)
  }

  return {
    intervalMs: options.intervalMs ?? 1_500,
    track,
    watching: () => [...tasks.values()].some((task) => live(task) || revivable(task)),
    poll,
    turnStarted: () => {
      turnActive = true
    },
    turnEnded: ({ cancelled }) => {
      turnActive = false
      const reports: AcpSubtaskReport[] = []
      for (const task of tasks.values()) {
        if (!live(task)) continue
        if (cancelled) {
          // agy stops its subagents with the turn (a cancel ends them).
          task.state = 'ended'
          reports.push({
            subtask: {
              taskId: task.taskId,
              status: 'interrupted' satisfies SubtaskStatus,
              statusReason: 'The turn that started it was stopped.',
            },
          })
        } else if (!task.background) {
          task.background = true
          reports.push({ subtask: { taskId: task.taskId, background: true } })
        }
      }
      return reports
    },
  }
}

/** One activity report per subagent per poll: the latest. */
function dedupeActivity(reports: AcpSubtaskReport[]): AcpSubtaskReport[] {
  const last = new Map<string, number>()
  reports.forEach((report, index) => {
    if (
      'subtask' in report &&
      report.subtask.currentActivity !== undefined &&
      report.subtask.status === undefined
    )
      last.set(report.subtask.taskId, index)
  })
  return reports.filter(
    (report, index) =>
      !('subtask' in report) ||
      report.subtask.currentActivity === undefined ||
      report.subtask.status !== undefined ||
      last.get(report.subtask.taskId) === index,
  )
}
