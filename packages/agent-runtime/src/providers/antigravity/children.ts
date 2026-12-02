// Ported from T3 Code (MIT): apps/server/src/provider/acp/AntigravityChildWork.ts
// and AntigravityProfilePaths.ts (reading agy's records of its subagents).
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { SubtaskUpdate, ToolCall, ToolCallUpdate } from '@agentpack/contract'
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
 *   <geminiDir>/<app data dir>/brain/<conversation>/.system_generated/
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
 *
 * One rule above the rest: showing one subagent's work on another's card is
 * far worse than showing none. A child is matched to a launch by agy's own
 * call id; by the launch's text only when the launch's id cannot be agy's
 * (one that asked first, or a child's own launch), only when exactly one
 * child fits, none could be misread, no other launch says the same, and the
 * child is no older than the launch. Otherwise nothing is matched, and the
 * launch is ended with a reason.
 */

const NATIVE_ID = /^[A-Za-z0-9-]{1,64}$/
const MAX_RECORD_BYTES = 1024 * 1024
/** The most of a transcript read when a child is first followed. */
const TRANSCRIPT_TAIL_BYTES = 256 * 1024
/** What one poll reads of transcripts, all children together (T3's batch budget). */
const POLL_TRANSCRIPT_BYTES = 512 * 1024
/** Steps kept of one transcript; older ones have been shown already. */
const MAX_STEPS = 4_000
/** What those steps may hold together (each is itself bounded at parse). */
const MAX_STEP_BYTES = 4 * 1024 * 1024
/** The longest line waited for. A longer one is skipped whole, up to its
 * newline, rather than held while it grows. */
const MAX_LINE_BYTES = 2 * 1024 * 1024
const MAX_MESSAGE_FILES = 256
/** Child records parsed per parent per poll; the rest wait for the next. */
const RECORDS_PER_POLL = 64
/** Subagents followed at once, nested ones included. */
const MAX_TASKS = 64
/** Settled subagents kept, in case their parent sends them more work. */
const MAX_SETTLED = 32
/** How deep nested subagents are followed (1 is the session's own). */
export const ANTIGRAVITY_MAX_DEPTH = 3
const RESULT_LIMIT = 16_000
/** A child matched by text may be this much older than its launch was seen
 * to start (agy writes it before the call's frame reaches us). */
const TEXT_MATCH_SLACK_MS = 15_000
/** A child older than this process by more than this was an earlier one's. */
const PROCESS_SLACK_MS = 2_000
/** Polls a launch waits before its text may match, so its own child has
 * had time to appear. */
const TEXT_MATCH_AFTER_POLLS = 2
/** A child whose turn was stopped and that has done nothing since this long
 * is taken to have stopped with it. */
const STOPPED_QUIET_MS = 120_000

const IDLE_NOTICE = /has gone idle\.\s*This was the subagent's most recent response:\s*/u

type RecordValue = Record<string, unknown>
const isRecord = (value: unknown): value is RecordValue =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const trimmed = (value: unknown): string | undefined => text(value)?.trim() || undefined

// ------------------------------------------------------------------- files

type Info = { size: number; mtimeMs: number; bornMs: number; ino: number; dev: number }

const infoOf = (stat: {
  size: number | bigint
  mtimeMs: number | bigint
  birthtimeMs: number | bigint
  ino: number | bigint
  dev: number | bigint
}): Info => {
  const mtimeMs = Number(stat.mtimeMs)
  const birth = Number(stat.birthtimeMs)
  return {
    size: Number(stat.size),
    mtimeMs,
    // Where the file system keeps no birth time, its first write stands in.
    bornMs: birth > 0 ? Math.min(birth, mtimeMs) : mtimeMs,
    ino: Number(stat.ino),
    dev: Number(stat.dev),
  }
}

/**
 * A path below the profile that is exactly where it says: every component
 * exists, none is a link, and the whole resolves to itself. Undefined
 * otherwise, never an error.
 */
async function managed(
  root: string,
  segments: readonly string[],
  kind: 'file' | 'directory',
): Promise<({ path: string } & Info) | undefined> {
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
  return { path: current, ...infoOf(info) }
}

/**
 * Read a managed file: opened without following a link, and only if what was
 * opened is the very file that was checked (a swap between the check and the
 * open reads as absent). `from` is where to start; `max` the most to read.
 */
async function readManaged(
  root: string,
  segments: readonly string[],
  options: { from?: number; max: number },
): Promise<{ bytes: Buffer; info: Info; from: number } | undefined> {
  const checked = await managed(root, segments, 'file')
  if (!checked) return undefined
  const handle = await open(checked.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(
    () => undefined,
  )
  if (!handle) return undefined
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.ino !== checked.ino || stat.dev !== checked.dev) return undefined
    const info = infoOf(stat)
    const from = Math.min(Math.max(0, options.from ?? 0), info.size)
    const length = Math.max(0, Math.min(info.size - from, options.max))
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, from)
    return { bytes: buffer.subarray(0, bytesRead), info, from }
  } catch {
    return undefined
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** A record as JSON: its value, `null` when there is none, `'unreadable'`
 * when there is one that cannot be read (too large, torn, refused). */
async function readJson(
  root: string,
  segments: readonly string[],
): Promise<{ value: unknown; info: Info } | null | 'unreadable'> {
  const exists = await managed(root, segments, 'file')
  if (!exists) return null
  if (exists.size > MAX_RECORD_BYTES) return 'unreadable'
  const read = await readManaged(root, segments, { max: MAX_RECORD_BYTES })
  if (!read) return 'unreadable'
  try {
    return { value: JSON.parse(read.bytes.toString('utf8')) as unknown, info: read.info }
  } catch {
    return 'unreadable'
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
  bornMs: number
}

function inboxMessage(file: string, raw: unknown, bornMs: number): InboxMessage | undefined {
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
    bornMs,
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

/**
 * A conversation's inbox, the files in `skip` left out. `complete` is false
 * when a message could not be read (too large, half written, too many), so
 * nothing read from it proves an absence.
 */
async function readInbox(
  root: string,
  conversationId: string,
  skip?: ReadonlySet<string>,
  budget?: { bytes: number },
): Promise<{ messages: InboxMessage[]; complete: boolean; present: Set<string> }> {
  const directory = brain(conversationId, 'messages')
  const inbox = await managed(root, directory, 'directory')
  if (!inbox) return { messages: [], complete: true, present: new Set() }
  const all = (await readdir(inbox.path).catch(() => undefined)) ?? undefined
  if (!all) return { messages: [], complete: false, present: new Set() }
  const present = new Set(all)
  const names = all
    .filter((name) => name.endsWith('.json') && name !== 'read.json' && !skip?.has(name))
    .sort()
  let complete = names.length <= MAX_MESSAGE_FILES
  const messages: InboxMessage[] = []
  for (const name of names.slice(0, MAX_MESSAGE_FILES)) {
    // Within the poll's read budget; what is left waits for the next one.
    if (budget) {
      const info = await managed(root, [...directory, name], 'file')
      if (!info) continue
      if (budget.bytes < Math.min(info.size, MAX_RECORD_BYTES)) {
        complete = false
        break
      }
      budget.bytes -= Math.min(info.size, MAX_RECORD_BYTES)
    }
    const read = await readJson(root, [...directory, name])
    if (read === null) continue
    if (read === 'unreadable') {
      complete = false
      continue
    }
    const message = inboxMessage(name, read.value, read.info.bornMs)
    if (message) messages.push(message)
  }
  messages.sort((left, right) => left.bornMs - right.bornMs)
  return { messages, complete, present }
}

/** "Swarm Worker (shard-1)" is how agy names worker `@shard-1`. */
function swarmLabel(role: string | undefined): string | undefined {
  const match = /^Swarm Worker \((.+)\)$/u.exec(role?.trim() ?? '')
  return match?.[1] ? `@${match[1].trim()}` : undefined
}

// ------------------------------------------------------------------- state

/** What agy's records say of one child of a conversation, read once. */
type Candidate = {
  conversationId: string
  role?: string
  /** The message that launched it, from its parent. */
  launch?: InboxMessage
  /** When the earliest of its record and launch message was written. */
  bornMs: number
  /** False while a file of it could not be read: it proves nothing yet. */
  complete: boolean
  reads: number
}

type Child = {
  conversationId: string
  role: string
  prompt: string
  /** Where the transcript was read to, and what of it is not a line yet. */
  offset: number
  partial: Buffer
  /** Inside a line too long to keep: everything up to its newline goes. */
  skipping: boolean
  file?: { ino: number; dev: number; size: number; mtimeMs: number }
  steps: Map<number, TranscriptStep>
  /** Roughly what each kept step holds, and all of them together. */
  stepBytes: Map<number, number>
  keptBytes: number
  /** Steps up to here belong to a run that settled: shown, and let go of. */
  floor: number
  /** Entries already emitted, with what was said of each. */
  emitted: Map<string, { status?: string; output?: string; length?: number }>
  lastKind?: 'text' | 'thought' | 'tool'
  lastText?: string
  /** When its transcript last changed (this process's clock). */
  activeAt: number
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
  /** The ACP call's id, when it can be agy's own (it did not ask first). */
  callId?: string
  /** Whether a child may be matched by the launch's text (see above). */
  byText: boolean
  launches: AntigravityLaunch[]
  swarm: boolean
  workerId?: string
  children: Child[]
  /** Every conversation it was ever matched to, kept across revivals. */
  conversationIds: string[]
  state: 'asking' | 'running' | 'settled' | 'ended'
  background: boolean
  /** The turn it was started in (`turnStarted` counts them). */
  turn: number
  /** When its launch went ahead, by this process's clock and by the files'. */
  startedAt: number
  startedWall: number
  polls: number
  /** Polls since every child was seen done; one more read before settling. */
  doneFor: number
  settledAt?: number
  /** Its turn was stopped while it ran: when. */
  stoppedAt?: number
  /** Why it is to be given up at the next poll, when it is. */
  refused?: string
  activity?: string
  toolCalls?: number
}

export type AntigravityChildWatchOptions = {
  geminiDir: string
  intervalMs?: number
  /** How long a launch may go unmatched to agy's records before it is given up. */
  resolveTimeoutMs?: number
  /** This process's clock, for timeouts. */
  now?: () => number
  /** How long a subagent may show no work at all before it is no longer
   * followed (agy says nothing when one dies without a word). */
  staleAfterMs?: number
  /** The files' clock, for comparing with when agy wrote them. */
  wallNow?: () => number
  /** When this process started, by the files' clock: a child older than it
   * belongs to an earlier one. Defaults to when the watch was made. */
  processStartWall?: number
}

/**
 * Follows the subagents an Antigravity session starts (see above), as an
 * `AcpSubtaskWatch`: each one's work goes to its child (`subtaskId`), its
 * record says when it ends and with what answer, a nested one is followed
 * under the child that started it, and one its parent sends more work to
 * runs again. One per session process.
 */
export function createAntigravityChildWatch(
  options: AntigravityChildWatchOptions,
): AcpSubtaskWatch {
  const now = options.now ?? Date.now
  const wallNow = options.wallNow ?? Date.now
  const processStartWall = options.processStartWall ?? wallNow()
  const resolveTimeoutMs = options.resolveTimeoutMs ?? 180_000
  const staleAfterMs = options.staleAfterMs ?? 30 * 60_000
  const tasks = new Map<string, Task>()
  /** Every child conversation any launch was matched to, in this process. */
  const claimedEver = new Set<string>()
  /** What each parent's child records say, by parent and child. */
  const candidates = new Map<string, Map<string, Candidate>>()
  /** Inbox messages taken in, by parent conversation: files read, and the
   * messages not yet used, by sender. */
  const inboxes = new Map<string, { files: Set<string>; bySender: Map<string, InboxMessage[]> }>()
  let turnActive = false
  let turnSeq = 0
  let profile: string | undefined

  const profileRoot = async () =>
    (profile ??= await realpath(options.geminiDir).catch(() => undefined))

  const live = (task: Task) => task.state === 'running' || task.state === 'asking'
  /** Settled ones are looked at while their parent's turn runs (only then can
   * the parent send them more work), and briefly after they settle. */
  const revivable = (task: Task) =>
    task.state === 'settled' &&
    task.children.length > 0 &&
    (turnActive || now() - (task.settledAt ?? 0) < 30_000)
  const textOf = (task: Task) => describeAntigravityLaunches(task.launches)

  const forget = () => {
    const done = [...tasks.values()].filter((task) => !live(task))
    for (const task of done.slice(0, Math.max(0, done.length - MAX_SETTLED)))
      tasks.delete(task.taskId)
    // Inboxes of conversations nobody follows any more.
    const parents = new Set([...tasks.values()].map((task) => task.parentId))
    for (const parent of inboxes.keys()) if (!parents.has(parent)) inboxes.delete(parent)
    for (const parent of candidates.keys()) if (!parents.has(parent)) candidates.delete(parent)
  }

  const childOf = (conversationId: string, launch: AntigravityLaunch | undefined): Child => ({
    conversationId,
    role: launch?.role ?? '',
    prompt: launch?.prompt ?? '',
    offset: 0,
    partial: Buffer.alloc(0),
    skipping: false,
    steps: new Map(),
    stepBytes: new Map(),
    keptBytes: 0,
    floor: -1,
    emitted: new Map(),
    activeAt: now(),
    toolCalls: 0,
    done: false,
    killed: false,
  })

  const adopt = (task: Task, child: Child) => {
    task.children.push(child)
    claimedEver.add(child.conversationId)
    if (!task.conversationIds.includes(child.conversationId))
      task.conversationIds.push(child.conversationId)
  }

  // -------------------------------------------------------------- tracking

  const asking = (tool: ToolCall | ToolCallUpdate) =>
    tool.status === 'pending' || (tool.status === undefined && /\?\s*$/u.test(tool.title ?? ''))

  const track = (update: SubtaskUpdate, tool: ToolCall | ToolCallUpdate) => {
    const known = tasks.get(update.taskId)
    if (known) {
      // A later frame of the call: what it adds (a swarm worker's id), that
      // its approval came (the launch goes ahead now), or that it failed.
      const worker = antigravitySwarmWorkerId(tool.rawOutput)
      if (worker && NATIVE_ID.test(worker) && known.children.length === 0) known.workerId = worker
      if (update.status === 'failed' && live(known)) known.state = 'ended'
      else if (known.state === 'asking' && !asking(tool)) {
        known.state = 'running'
        known.startedAt = now()
        known.startedWall = wallNow()
      }
      return
    }
    if (update.status === 'failed') return
    const launches = antigravitySubagentLaunches(tool.rawInput) ?? []
    const worker = antigravitySwarmWorkerId(tool.rawOutput)
    const waiting = asking(tool)
    tasks.set(update.taskId, {
      taskId: update.taskId,
      parentId: '',
      depth: 1,
      // A call that asked first carries an id of the permission request's,
      // not agy's: its child can only be found by its text.
      ...(waiting || /\?\s*$/u.test(tool.title ?? '') ? {} : { callId: tool.toolCallId }),
      byText: waiting || /\?\s*$/u.test(tool.title ?? ''),
      launches,
      swarm: antigravityLaunchKind(tool) === 'swarm',
      ...(worker && NATIVE_ID.test(worker) ? { workerId: worker } : {}),
      children: [],
      conversationIds: [],
      state: waiting ? 'asking' : 'running',
      background: false,
      turn: turnSeq,
      startedAt: now(),
      startedWall: wallNow(),
      polls: 0,
      doneFor: 0,
      ...(tasks.size >= MAX_TASKS ? { refused: 'too many subagents at once to follow' } : {}),
    })
  }

  // ------------------------------------------------------------ resolving

  /** What a parent's child records say, new ones read (newest first, a
   * bounded number a poll), known ones kept. */
  const readCandidates = async (root: string, parentId: string, budget: { bytes: number }) => {
    let known = candidates.get(parentId)
    if (!known) candidates.set(parentId, (known = new Map()))
    const directory = await managed(root, brain(parentId, 'subagents'), 'directory')
    if (!directory) return known
    const ids = ((await readdir(directory.path).catch(() => [] as string[])) ?? []).flatMap(
      (name) =>
        name.endsWith('.json') && NATIVE_ID.test(name.slice(0, -5)) ? [name.slice(0, -5)] : [],
    )
    const fresh: { id: string; mtimeMs: number; bornMs: number }[] = []
    for (const id of ids) {
      const entry = known.get(id)
      if (entry?.complete || claimedEver.has(id)) continue
      const info = await managed(root, brain(parentId, 'subagents', `${id}.json`), 'file')
      if (info) fresh.push({ id, mtimeMs: info.mtimeMs, bornMs: info.bornMs })
    }
    fresh.sort((left, right) => right.mtimeMs - left.mtimeMs)
    for (const { id, bornMs } of fresh.slice(0, RECORDS_PER_POLL)) {
      if (budget.bytes <= 0) break
      const record = await readJson(root, brain(parentId, 'subagents', `${id}.json`))
      const previous = known.get(id)
      // When its file was written, even if what it says cannot be read: an
      // old torn record is old, and never a candidate (nor blocks one).
      const candidate: Candidate = {
        conversationId: id,
        bornMs,
        complete: false,
        reads: (previous?.reads ?? 0) + 1,
      }
      if (record !== null && record !== 'unreadable' && isRecord(record.value)) {
        const value = record.value
        if (value.conversationId !== undefined && value.conversationId !== id) continue
        const descriptor = isRecord(value.subagentDescriptor) ? value.subagentDescriptor : {}
        if (trimmed(descriptor.role)) candidate.role = trimmed(descriptor.role)
        candidate.bornMs = Math.min(bornMs, record.info.bornMs)
        const inbox = await readInbox(root, id, undefined, budget)
        candidate.launch = inbox.messages.find(
          (message) =>
            message.sender === parentId &&
            message.launch !== undefined &&
            (message.launch.name === 'invoke_subagent' || message.launch.name === 'swarm') &&
            (message.launch.conversationId === undefined ||
              message.launch.conversationId === parentId),
        )
        if (candidate.launch) candidate.bornMs = Math.min(candidate.bornMs, candidate.launch.bornMs)
        // Complete once its launch is read; until then (still being written,
        // or unreadable) it is asked about again.
        candidate.complete = candidate.launch !== undefined && inbox.complete
      }
      known.set(id, candidate)
    }
    return known
  }

  /** Whether a child fits a launch by the text it was sent: role and prompt
   * both, from the call's own arguments when agy recorded them. */
  const sameText = (task: Task, candidate: Candidate) => {
    const launch = candidate.launch
    if (!launch) return false
    const sent = antigravitySubagentLaunches(launch.launch?.args)
    const wanted = textOf(task)
    if (sent) {
      const described = describeAntigravityLaunches(sent)
      return described.title === wanted.title && described.prompt === wanted.prompt
    }
    const only = task.launches[0]
    return (
      task.launches.length === 1 &&
      only !== undefined &&
      candidate.role === only.role &&
      launch.content?.trim() === only.prompt.trim()
    )
  }

  /** Find the conversations a launch started, from agy's records (see the
   * rule above). */
  const resolve = async (root: string, task: Task, budget: { bytes: number }) => {
    if (task.workerId) {
      if (!claimedEver.has(task.workerId)) adopt(task, childOf(task.workerId, task.launches[0]))
      task.workerId = undefined
      return
    }
    const known = await readCandidates(root, task.parentId, budget)
    // Not a child of an earlier process's, nor one already matched.
    const open = [...known.values()].filter(
      (candidate) =>
        !claimedEver.has(candidate.conversationId) &&
        candidate.bornMs >= processStartWall - PROCESS_SLACK_MS,
    )
    const multi = task.launches.length > 1 || task.swarm
    if (task.callId !== undefined) {
      const byId = open.filter((candidate) => candidate.launch?.launch?.id === task.callId)
      if (byId.length > 1 && !multi) {
        task.refused = 'more than one of its records names its call'
        return
      }
      const ordered = byId.sort((left, right) =>
        (swarmLabel(left.role) ?? left.role ?? '').localeCompare(
          swarmLabel(right.role) ?? right.role ?? '',
          undefined,
          { numeric: true },
        ),
      )
      for (const candidate of ordered) {
        if (task.children.length >= Math.max(1, task.launches.length)) break
        const label = swarmLabel(candidate.role)
        const launch = label
          ? task.launches.find((entry) => entry.role.startsWith(label))
          : task.launches[task.children.length]
        const child = childOf(candidate.conversationId, {
          role: launch?.role ?? label ?? candidate.role ?? '',
          prompt: launch?.prompt ?? '',
        })
        if (candidate.launch?.content?.trim()) child.prompt = candidate.launch.content.trim()
        adopt(task, child)
      }
      return
    }
    if (!task.byText || multi || task.children.length > 0) return
    if (task.polls < TEXT_MATCH_AFTER_POLLS) return
    // A child that cannot be read yet might be the one: prove nothing now.
    if (open.some((candidate) => !candidate.complete)) return
    // Another launch saying the same could own the child just as well.
    const wanted = textOf(task)
    const twin = [...tasks.values()].some((other) => {
      if (other === task || other.parentId !== task.parentId) return false
      const described = textOf(other)
      return described.title === wanted.title && described.prompt === wanted.prompt
    })
    if (twin) return
    const since = task.startedWall - TEXT_MATCH_SLACK_MS
    const fits = open.filter((candidate) => candidate.bornMs >= since && sameText(task, candidate))
    if (fits.length !== 1) return
    const candidate = fits[0]!
    const child = childOf(candidate.conversationId, task.launches[0])
    if (candidate.launch?.content?.trim()) child.prompt = candidate.launch.content.trim()
    adopt(task, child)
  }

  // -------------------------------------------------------------- reading

  /** New messages in a conversation's inbox, filed by sender. Once a poll. */
  const refreshInbox = async (root: string, conversationId: string) => {
    let inbox = inboxes.get(conversationId)
    if (!inbox) inboxes.set(conversationId, (inbox = { files: new Set(), bySender: new Map() }))
    const read = await readInbox(root, conversationId, inbox.files)
    // Names of messages gone from the inbox need not be remembered.
    for (const name of inbox.files) if (!read.present.has(name)) inbox.files.delete(name)
    for (const message of read.messages) {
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
    const message = inbox.bySender.get(child.conversationId)?.shift()
    if (!message) return undefined
    const content = message.content?.trim() ?? ''
    if (message.sender === 'system') {
      const idle = IDLE_NOTICE.exec(content)
      return idle ? content.slice(idle.index + idle[0].length).trim() : content
    }
    return content
  }

  /** Read what a child's transcript gained since the last read, within the
   * poll's budget: from where it was read to, or its tail when the file was
   * replaced or shrank. Whether anything changed. */
  const readTranscript = async (root: string, child: Child, budget: { bytes: number }) => {
    const segments = brain(child.conversationId, 'logs', 'transcript.jsonl')
    const checked = await managed(root, segments, 'file')
    if (!checked) return false
    const file = child.file
    if (file && file.size === checked.size && file.mtimeMs === checked.mtimeMs) return false
    const replaced = !file || file.ino !== checked.ino || file.dev !== checked.dev
    let from = child.offset
    let partial = child.partial
    let midLine = false
    if (replaced || checked.size < child.offset) {
      from = Math.max(0, checked.size - TRANSCRIPT_TAIL_BYTES)
      partial = Buffer.alloc(0)
      child.skipping = false
      midLine = from > 0
      if (midLine) from -= 1
    }
    const max = Math.min(TRANSCRIPT_TAIL_BYTES, budget.bytes)
    if (max <= 0) return false
    const read = await readManaged(root, segments, { from, max })
    if (!read) return false
    budget.bytes -= read.bytes.length
    let bytes = partial.length > 0 ? Buffer.concat([partial, read.bytes]) : read.bytes
    if (child.skipping) {
      // The rest of a line too long to keep: up to its newline, it goes.
      const newline = bytes.indexOf(0x0a)
      if (newline === -1) bytes = Buffer.alloc(0)
      else {
        bytes = bytes.subarray(newline + 1)
        child.skipping = false
      }
    }
    if (midLine) {
      // Read from one byte before the tail: a newline there means the tail
      // starts on a line; otherwise its first line is cut and left out.
      const newline = bytes.indexOf(0x0a)
      bytes = newline === -1 ? Buffer.alloc(0) : bytes.subarray(newline + 1)
    }
    const end = bytes.lastIndexOf(0x0a)
    const whole = end === -1 ? Buffer.alloc(0) : bytes.subarray(0, end + 1)
    const rest = end === -1 ? bytes : bytes.subarray(end + 1)
    if (rest.length > MAX_LINE_BYTES) {
      child.partial = Buffer.alloc(0)
      child.skipping = true
    } else child.partial = Buffer.from(rest)
    child.offset = read.from + read.bytes.length
    const caughtUp = child.offset >= read.info.size
    child.file = {
      ino: read.info.ino,
      dev: read.info.dev,
      // Not caught up: read on next time even though the file has not moved.
      size: caughtUp ? read.info.size : -1,
      mtimeMs: read.info.mtimeMs,
    }
    let changed = false
    for (const line of whole.toString('utf8').split('\n')) {
      const step = parseTranscriptLine(line)
      if (!step || step.index <= child.floor) continue
      const size =
        (step.thinking?.length ?? 0) +
        (step.content?.length ?? 0) +
        (step.error?.length ?? 0) +
        JSON.stringify(step.calls).length
      child.keptBytes += size - (child.stepBytes.get(step.index) ?? 0)
      child.stepBytes.set(step.index, size)
      child.steps.set(step.index, step)
      changed = true
    }
    if (child.steps.size > MAX_STEPS || child.keptBytes > MAX_STEP_BYTES) {
      // The oldest go first: they have been shown already.
      const oldest = [...child.steps.keys()].sort((left, right) => left - right)
      for (const index of oldest) {
        if (child.steps.size <= MAX_STEPS && child.keptBytes <= MAX_STEP_BYTES) break
        if (child.steps.size === 1) break
        child.keptBytes -= child.stepBytes.get(index) ?? 0
        child.stepBytes.delete(index)
        child.steps.delete(index)
      }
    }
    if (changed) child.activeAt = now()
    return changed
  }

  /** What a child did since last time, as its subagent's work. */
  const drain = async (
    root: string,
    task: Task,
    child: Child,
    reports: AcpSubtaskReport[],
    budget: { bytes: number },
    finalize: boolean,
  ) => {
    const changed = await readTranscript(root, child, budget)
    if (!changed && !finalize) return
    const entries = transcriptEntries([...child.steps.values()], {
      prompt: child.prompt,
      prefix: `${child.conversationId}:`,
    })
    const labelled = task.children.length > 1 && child.role !== ''
    for (const entry of entries) emit(task, child, entry, labelled, reports, finalize)
  }

  /** Who a message to a child is from, as its page says it. */
  const fromWhom = (task: Task, entry: Extract<TranscriptEntry, { kind: 'message' }>) => {
    if (entry.user) return 'parent'
    if (entry.sender === task.parentId) return 'parent'
    // T3's fixtures write the session's own conversation as `root`.
    if (task.depth === 1 && entry.sender === 'root') return 'parent'
    const own = [...tasks.values()].some(
      (other) =>
        other.parentTaskId === task.taskId &&
        other.conversationIds.includes(entry.sender ?? '\u0000'),
    )
    return own ? 'subagent' : 'other'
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
      case 'message': {
        if (said) return
        child.emitted.set(entry.id, {})
        const from = fromWhom(task, entry)
        // To a settled child, more work from its parent: it runs again, and
        // what follows is that run's. Anything else is a word it reads.
        if (from === 'parent' && task.state === 'settled') {
          revive(task, entry.text, reports)
          return
        }
        reports.push({
          taskId: task.taskId,
          notice: {
            kind: 'info',
            message: `${
              from === 'parent'
                ? 'Message from the agent that started it'
                : from === 'subagent'
                  ? 'Message from its own subagent'
                  : 'Message from another agent'
            }: ${entry.text}`,
          },
        })
        return
      }
      case 'error':
        if (said) return
        child.emitted.set(entry.id, {})
        reports.push({ taskId: task.taskId, notice: { kind: 'warning', message: entry.text } })
        return
      case 'tool': {
        // Settling: a call still open never gets its result now, so it did
        // not finish (T3 reads it as interrupted).
        const status = finalize && entry.status === 'in_progress' ? 'failed' : entry.status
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
        work({ ...entry.update, sessionUpdate: 'tool_call_update', status })
        child.emitted.set(entry.id, { status, output })
        return
      }
    }
  }

  /** A child starting subagents of its own: each launch call is a nested
   * subagent, in place of the call, followed under the child. It has no id
   * of agy's to match by, so only by its text (see the rule above). */
  const nested = (
    task: Task,
    child: Child,
    entry: Extract<TranscriptEntry, { kind: 'tool' }>,
    reports: AcpSubtaskReport[],
  ) => {
    if (task.depth >= ANTIGRAVITY_MAX_DEPTH) return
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
      byText: true,
      launches,
      swarm: kind === 'swarm',
      children: [],
      conversationIds: [],
      state: 'running',
      background: task.background,
      turn: task.turn,
      startedAt: now(),
      // Its child can be no older than the subagent that started it.
      startedWall: Math.max(processStartWall, task.startedWall),
      polls: 0,
      doneFor: 0,
      ...(tasks.size >= MAX_TASKS ? { refused: 'too many subagents at once to follow' } : {}),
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
    task.stoppedAt = undefined
    // Anything more a child wrote before it settled was this run's; what it
    // did is shown, and only what comes after is read from here on.
    for (const child of task.children) {
      inboxes.get(task.parentId)?.bySender.delete(child.conversationId)
      child.floor = Math.max(child.floor, ...child.steps.keys())
      child.steps.clear()
      child.stepBytes.clear()
      child.keptBytes = 0
      child.emitted.clear()
    }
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
        durationMs: Math.max(0, now() - task.startedAt),
      },
    })
  }

  const revive = (task: Task, prompt: string | undefined, reports: AcpSubtaskReport[]) => {
    task.state = 'running'
    task.settledAt = undefined
    task.startedAt = now()
    task.background = !turnActive
    task.turn = turnSeq
    for (const child of task.children) {
      child.done = false
      child.report = undefined
      child.killed = false
      // Whatever it wrote before this run is not this run's answer.
      inboxes.get(task.parentId)?.bySender.delete(child.conversationId)
    }
    reports.push({
      subtask: {
        taskId: task.taskId,
        status: 'running',
        ...(prompt ? { prompt } : {}),
        ...(task.background ? { background: true } : {}),
        // Names the run as a new one (the host starts its message over).
        providerTaskId: task.conversationIds.join(',') || task.taskId,
      },
    })
  }

  const end = (
    task: Task,
    reports: AcpSubtaskReport[],
    status: 'completed' | 'interrupted',
    statusReason: string,
  ) => {
    task.state = 'ended'
    reports.push({ subtask: { taskId: task.taskId, status, statusReason } })
  }

  const giveUp = (task: Task, reports: AcpSubtaskReport[], why?: string) =>
    end(
      task,
      reports,
      'completed',
      `OpenManager cannot show this subagent's work: ${
        why ?? "it could not find Antigravity's record of it"
      }. Its answer goes to the agent that started it.`,
    )

  // ---------------------------------------------------------------- watch

  const poll = async (context: { sessionId: string; turnActive: boolean }) => {
    const reports: AcpSubtaskReport[] = []
    if (!NATIVE_ID.test(context.sessionId)) {
      for (const task of tasks.values())
        if (live(task) && task.children.length === 0)
          giveUp(task, reports, 'its session is not one of Antigravity')
      return reports
    }
    const root = await profileRoot()
    for (const task of tasks.values()) if (task.depth === 1) task.parentId = context.sessionId
    // Read once a poll, whoever asks.
    const rosters = new Map<string, Map<string, SwarmMember>>()
    const roster = async (parentId: string) => {
      let found = rosters.get(parentId)
      if (!found && root) rosters.set(parentId, (found = await readSwarmRoster(root, parentId)))
      return found ?? new Map<string, SwarmMember>()
    }
    const refreshed = new Map<string, Awaited<ReturnType<typeof refreshInbox>>>()
    const inboxOf = async (rootDir: string, parentId: string) => {
      let inbox = refreshed.get(parentId)
      if (!inbox) refreshed.set(parentId, (inbox = await refreshInbox(rootDir, parentId)))
      return inbox
    }
    const budget = { bytes: POLL_TRANSCRIPT_BYTES }
    // Insertion order: a nested subagent is followed after the one above it.
    for (const task of [...tasks.values()]) {
      if (task.refused && live(task)) {
        giveUp(task, reports, task.refused)
        continue
      }
      if (!live(task) && !revivable(task)) continue
      // Nothing is matched while the launch waits on its approval.
      if (task.state === 'asking') continue
      task.polls += 1
      const wanted = Math.max(1, task.launches.length)
      if (task.state === 'running' && task.children.length < wanted && root) {
        const before = task.children.length
        await resolve(root, task, budget)
        if (task.refused) {
          giveUp(task, reports, task.refused)
          continue
        }
        if (task.children.length > before)
          reports.push({
            subtask: { taskId: task.taskId, providerTaskId: task.conversationIds.join(',') },
          })
      }
      if (task.children.length === 0) {
        if (now() - task.startedAt > resolveTimeoutMs) giveUp(task, reports)
        continue
      }
      if (!root) continue
      const inbox = await inboxOf(root, task.parentId)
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
        await drain(root, task, child, reports, budget, false)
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
        const record = await readJson(
          root,
          brain(task.parentId, 'subagents', `${child.conversationId}.json`),
        )
        if (
          record !== null &&
          record !== 'unreadable' &&
          isRecord(record.value) &&
          record.value.state === 'SUBAGENT_STATE_KILLED'
        ) {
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
          subtask: { taskId: task.taskId, currentActivity: activity, toolCallCount: toolCalls },
        })
      }
      // Every launch accounted for, or the rest given up waiting for.
      const accounted = task.children.length >= wanted || now() - task.startedAt > resolveTimeoutMs
      if (accounted && task.children.every((child) => child.done)) {
        // Seen done: read once more next time (agy may write its last step
        // after the report) and settle then.
        task.doneFor += 1
        if (task.doneFor >= 2) {
          for (const child of task.children) await drain(root, task, child, reports, budget, true)
          settle(task, reports)
        }
        continue
      }
      task.doneFor = 0
      // Nothing from it at all for a long while: no longer followed.
      const lastActive = Math.max(task.startedAt, ...task.children.map((child) => child.activeAt))
      if (now() - lastActive > staleAfterMs) {
        end(
          task,
          reports,
          'interrupted',
          `Antigravity's records showed no work from it for ${Math.round(staleAfterMs / 60_000)} minutes, so it is no longer followed.`,
        )
        continue
      }
      // Its turn was stopped, and since then it has done nothing at all.
      if (
        task.stoppedAt !== undefined &&
        now() - task.stoppedAt > STOPPED_QUIET_MS &&
        task.children.every((child) => child.activeAt <= (task.stoppedAt ?? 0))
      )
        end(task, reports, 'interrupted', 'Its turn was stopped, and it has done nothing since.')
    }
    forget()
    return reports
  }

  return {
    intervalMs: options.intervalMs ?? 1_500,
    track,
    watching: () => [...tasks.values()].some((task) => live(task) || revivable(task)),
    background: () =>
      [...tasks.values()]
        .filter((task) => task.state === 'running' && task.background)
        .map((task) => task.taskId),
    poll,
    turnStarted: () => {
      turnActive = true
      turnSeq += 1
    },
    turnEnded: ({ cancelled }) => {
      turnActive = false
      const reports: AcpSubtaskReport[] = []
      for (const task of tasks.values()) {
        if (!live(task)) continue
        // A stopped turn may or may not take agy's subagents with it (that is
        // not known): the ones it started are followed on, in the
        // background, and their records say how they end. One waiting on its
        // approval never started.
        if (cancelled && task.turn === turnSeq) {
          if (task.state === 'asking') {
            end(task, reports, 'interrupted', 'The turn that started it was stopped.')
            continue
          }
          task.stoppedAt = now()
        }
        if (!task.background) {
          task.background = true
          reports.push({ subtask: { taskId: task.taskId, background: true } })
        }
      }
      return reports
    },
  }
}

// ------------------------------------------------------------------ swarm

type SwarmMember = { name: string; killed: boolean; stopped: boolean; parked: boolean }

async function readSwarmRoster(root: string, parentId: string): Promise<Map<string, SwarmMember>> {
  const read = await readJson(root, brain(parentId, 'swarm', 'members.json'))
  const roster = new Map<string, SwarmMember>()
  const raw = read !== null && read !== 'unreadable' ? read.value : undefined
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
