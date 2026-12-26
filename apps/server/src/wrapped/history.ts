import type { DatabaseSync } from 'node:sqlite'
import {
  familyOf,
  isAlias,
  modelAt,
  nameModel,
  wasOut,
  type NamedModel,
  type WrappedFamily,
} from './models.ts'
import type { Transcripts } from './transcripts.ts'

/** The year Wrapped covers, in UTC, as T3 Code's does: its comparisons were taken on the last day. */
export const WRAPPED_FROM_MS = Date.parse('2026-01-01T00:00:00.000Z')
export const WRAPPED_UNTIL_MS = Date.parse('2026-12-22T00:00:00.000Z')
const COMPARED_FROM_MS = Date.parse('2026-11-22T00:00:00.000Z')
const DAY_MS = 86_400_000

/** What the web page reads: apps/web/src/wrapped/types.ts has the same shape. */
export type WrappedHistory = {
  threads: string[]
  models: NamedModel[]
  /** `g` marks a model worked out from an alias such as "opus" rather than read. */
  prompts: Array<{ t: number; at: number; f: WrappedFamily; m?: number; g?: 1; untyped?: 1 }>
  settled: Array<[number, number]>
  /** Thread, start, end, and 1 for a subagent the provider runs inside its own session. */
  turns: Array<[number, number, number, 0 | 1]>
  /** `own` is a task handed over through OpenManager, not by the provider itself. */
  tasks: Array<{ t: number; at: number; from?: number; to?: number; own?: 1 }>
  spend: {
    since: number
    items: Array<{ t: number; m?: number; d: string; usd: number }>
    byDay: Array<[number, number, number]>
  }
}

export type WrappedMachineUsage = {
  /** API-price USD of what ran in OpenManager, and in every tool with a history on disk. */
  ownUsd: number
  usd: number
  /** False when agents ran here that keep no token counts, so more was spent than this. */
  isComplete: boolean
}

export type WrappedExtras = {
  pullRequests: Array<{ repository: string; number: number; state: string; at: number }>
  /** Tool calls by kind: execute, read, edit, search, fetch, other. */
  tools: Record<string, number>
}

export type WrappedAnswer = {
  history: WrappedHistory
  usage: WrappedMachineUsage
  extras: WrappedExtras
  /** Session titles by thread id, for the slides that name one on hover. */
  titles: Record<string, string>
}

type SessionRow = {
  thread_id: string
  session_id: string
  provider_id: string
  provider_session_id: string | null
  subagent_origin: string | null
  title: string | null
  model_id: string | null
  resolved_model: string | null
  settled_at: number | null
}

type TurnRow = {
  turn_id: string
  thread_id: string
  started_at: number
  finished_at: number | null
  interrupted_by: string | null
}

const cents = (usd: number) => Math.round(usd * 100) / 100

/** Lets the server answer everyone else between two reads. */
const breath = () => new Promise<void>((resolve) => setImmediate(resolve))

export async function readHistory(
  database: DatabaseSync,
  transcripts: Transcripts,
): Promise<Omit<WrappedAnswer, 'extras'>> {
  const rows = <Row>(sql: string, ...values: number[]) =>
    database.prepare(sql).all(...values) as unknown as Row[]

  const sessions = new Map(
    rows<SessionRow>(
      `SELECT h.thread_id, s.session_id, s.provider_id, s.provider_session_id, s.subagent_origin,
              s.title, s.settled_at,
              json_extract(s.composer_json, '$.modelId') AS model_id,
              json_extract(s.composer_json, '$.resolvedModel') AS resolved_model
       FROM threads h JOIN sessions s ON s.session_id = h.session_id`,
    ).map((row) => [row.thread_id, row]),
  )
  await breath()
  const threads = new Map<string, number>()
  const thread = (id: string) => {
    const index = threads.get(id) ?? threads.size
    threads.set(id, index)
    return index
  }
  const models: NamedModel[] = []
  const modelIndexes = new Map<string, number>()
  const model = (provider: string, id: string | null | undefined) => {
    const named = id ? nameModel(provider, id) : undefined
    if (!named) return undefined
    const known = modelIndexes.get(named.name)
    if (known !== undefined) return known
    modelIndexes.set(named.name, models.length)
    return models.push(named) - 1
  }

  /** The model a turn ran on: as its transcript has it, else as its session was last set. */
  const ranOn = (
    session: SessionRow,
    from: number,
    to: number,
  ): { id: string; guessed: boolean } | undefined => {
    const read = transcripts.models
      .get(session.provider_session_id ?? '')
      ?.find(({ at }) => at >= from && at <= to)
    if (read) return { id: read.model, guessed: false }
    const { model_id: chosen, resolved_model: resolved } = session
    // A session keeps only its last model. One that came out later is not what ran then.
    if (resolved && !isAlias(resolved) && wasOut(resolved, from)) {
      return { id: resolved, guessed: false }
    }
    if (!chosen || chosen === 'default') return undefined
    return { id: modelAt(chosen, from), guessed: isAlias(chosen) }
  }

  const turnRows = rows<TurnRow>(
    `SELECT turn_id, thread_id, started_at, finished_at, interrupted_by
     FROM turns WHERE started_at >= ? AND started_at < ?`,
    WRAPPED_FROM_MS,
    WRAPPED_UNTIL_MS,
  )
  const turnsById = new Map(turnRows.map((row) => [row.turn_id, row]))

  await breath()

  // Turns with an origin were started by an agent, a background task or the app.
  const prompts = rows<{
    message_id: string
    thread_id: string
    turn_id: string
    created_at: number
    first: string | null
  }>(
    `SELECT m.message_id, m.thread_id, m.turn_id, m.created_at,
            (SELECT substr(ltrim(json_extract(p.content_json, '$.text')), 1, 1)
             FROM message_parts p WHERE p.message_id = m.message_id AND p.part_type = 'text'
             ORDER BY p.ordinal LIMIT 1) AS first
     FROM turns t
     JOIN messages m ON m.turn_id = t.turn_id
     JOIN threads h ON h.thread_id = t.thread_id
     JOIN sessions s ON s.session_id = h.session_id
     WHERE t.origin IS NULL AND s.subagent_origin IS NULL AND m.role = 'user'
       AND m.created_at >= ? AND m.created_at < ?
     ORDER BY m.created_at`,
    WRAPPED_FROM_MS,
    WRAPPED_UNTIL_MS,
  ).map((row): WrappedHistory['prompts'][number] => {
    const session = sessions.get(row.thread_id)!
    // A message sent into a running turn can go to another model than the turn began with.
    const ran = ranOn(session, row.created_at, turnsById.get(row.turn_id)?.finished_at ?? Infinity)
    const m = model(session.provider_id, ran?.id)
    return {
      t: thread(row.thread_id),
      at: row.created_at,
      f: m === undefined ? familyOf(session.provider_id, ran?.id ?? '') : models[m]!.family,
      ...(m === undefined ? {} : { m }),
      ...(ran?.guessed ? { g: 1 as const } : {}),
      ...(row.first === '/' ? { untyped: 1 as const } : {}),
    }
  })

  const turns = turnRows.flatMap((row): WrappedHistory['turns'] =>
    row.finished_at === null ||
    row.finished_at < COMPARED_FROM_MS ||
    row.finished_at >= WRAPPED_UNTIL_MS ||
    // It ended when the server came back, not when its agent stopped.
    row.interrupted_by === 'server_restarted'
      ? []
      : [
          [
            thread(row.thread_id),
            row.started_at,
            row.finished_at,
            sessions.get(row.thread_id)?.subagent_origin === 'native' ? 1 : 0,
          ],
        ],
  )

  await breath()
  const tasks = rows<{
    thread_id: string
    updated_at: number
    turn_id: string | null
    origin: string | null
    provider_id: string | null
    model_id: string | null
  }>(
    `SELECT thread_id, updated_at,
            json_extract(record_json, '$.turnId') AS turn_id,
            json_extract(record_json, '$.origin') AS origin,
            json_extract(record_json, '$.providerId') AS provider_id,
            json_extract(record_json, '$.modelId') AS model_id
     FROM subagents
     WHERE status IN ('completed', 'failed', 'cancelled', 'interrupted')
       AND updated_at >= ? AND updated_at < ?`,
    WRAPPED_FROM_MS,
    WRAPPED_UNTIL_MS,
  ).map((row): WrappedHistory['tasks'][number] => {
    const session = sessions.get(row.thread_id)
    const turn = row.turn_id === null ? undefined : turnsById.get(row.turn_id)
    const ran = session && turn && ranOn(session, turn.started_at, turn.finished_at ?? Infinity)
    const from = session && model(session.provider_id, ran?.id)
    const to = model(
      row.provider_id ?? '',
      row.model_id === null ? null : modelAt(row.model_id, row.updated_at),
    )
    return {
      t: thread(row.thread_id),
      at: row.updated_at,
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
      ...(row.origin === 'openmanager' ? { own: 1 as const } : {}),
    }
  })

  await breath()

  const threadOf = new Map<string, string>()
  for (const { thread_id, provider_session_id } of sessions.values()) {
    if (provider_session_id) threadOf.set(provider_session_id, thread_id)
  }
  const items = new Map<string, WrappedHistory['spend']['items'][number]>()
  const byDay = new Map<string, [number, number, number]>()
  let since = Infinity
  let usd = 0
  let ownUsd = 0
  for (const request of transcripts.spend) {
    usd += request.usd
    const owner =
      threadOf.get(request.sessionId) ??
      (request.byOpenManager ? `codex:${request.sessionId}` : undefined)
    if (owner === undefined) continue
    ownUsd += request.usd
    since = Math.min(since, request.at)
    const t = thread(owner)
    const m = model(request.provider, request.model)
    const key = `${t} ${m ?? ''} ${request.provider}`
    const item = items.get(key)
    if (item) item.usd += request.usd
    else {
      items.set(key, {
        t,
        ...(m === undefined ? {} : { m }),
        d: request.provider,
        usd: request.usd,
      })
    }
    const day = Math.floor(request.at / DAY_MS) * DAY_MS
    const total = byDay.get(`${t} ${day}`)
    if (total) total[2] += request.usd
    else byDay.set(`${t} ${day}`, [t, day, request.usd])
  }

  const settled = Array.from(sessions.values()).flatMap((row): WrappedHistory['settled'] =>
    row.subagent_origin === null &&
    row.settled_at !== null &&
    row.settled_at >= WRAPPED_FROM_MS &&
    row.settled_at < WRAPPED_UNTIL_MS
      ? [[thread(row.thread_id), row.settled_at]]
      : [],
  )
  // Only Claude and Codex write down what a request used.
  const isComplete = !turnRows.some((row) => {
    const provider = sessions.get(row.thread_id)?.provider_id
    const isCovered = !Number.isFinite(since) || row.started_at >= since
    return isCovered && provider !== 'claude' && provider !== 'codex'
  })

  return {
    history: {
      prompts,
      settled,
      turns,
      tasks,
      spend: {
        since: Number.isFinite(since) ? since : 0,
        items: Array.from(items.values(), (item) => ({ ...item, usd: cents(item.usd) })),
        byDay: Array.from(byDay.values(), ([t, day, sum]) => [t, day, cents(sum)]),
      },
      threads: Array.from(threads.keys()),
      models,
    },
    usage: { ownUsd: cents(ownUsd), usd: cents(usd), isComplete },
    titles: Object.fromEntries(
      Array.from(threads.keys()).flatMap((id) => {
        const title = sessions.get(id)?.title
        return title ? [[id, title]] : []
      }),
    ),
  }
}

/** Few enough rows that one step stays short even when nothing is in memory yet. */
const TOOL_ROWS = 500

export async function readExtras(database: DatabaseSync): Promise<WrappedExtras> {
  const pullRequests = database
    .prepare(
      `SELECT s.repository, s.number, MIN(s.linked_at) AS at,
              COALESCE(p.state, json_extract(s.summary_json, '$.state'), 'open') AS state
       FROM session_pull_requests s
       LEFT JOIN pull_requests p ON p.repository = s.repository AND p.number = s.number
       WHERE s.linked_at >= ? AND s.linked_at < ?
       GROUP BY s.repository, s.number ORDER BY at`,
    )
    .all(WRAPPED_FROM_MS, WRAPPED_UNTIL_MS) as unknown as WrappedExtras['pullRequests']

  const tools: Record<string, number> = {}
  const { last } = database
    .prepare('SELECT COALESCE(MAX(rowid), 0) AS last FROM turn_activity')
    .get() as { last: number }
  const count = database.prepare(
    `SELECT COALESCE(json_extract(state_json, '$.kind'), 'other') AS kind, COUNT(*) AS calls
     FROM turn_activity
     WHERE rowid > ? AND rowid <= ? AND kind = 'tool' AND created_at >= ? AND created_at < ?
     GROUP BY 1`,
  )
  for (let from = 0; from < last; from += TOOL_ROWS) {
    const found = count.all(
      from,
      from + TOOL_ROWS,
      WRAPPED_FROM_MS,
      WRAPPED_UNTIL_MS,
    ) as unknown as Array<{ kind: string; calls: number }>
    for (const { kind, calls } of found) tools[kind] = (tools[kind] ?? 0) + calls
    await breath()
  }
  return { pullRequests, tools }
}
