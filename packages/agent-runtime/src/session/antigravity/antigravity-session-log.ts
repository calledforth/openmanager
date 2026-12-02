import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { ANTIGRAVITY_APP_DATA_DIR } from '../../providers/antigravity/profile.js'

/**
 * Read-only access to an Antigravity session's own log: the SQLite file the
 * CLI keeps per conversation at
 * `<profile>/<app data dir>/conversations/<sessionId>.db` (`--gemini-dir
 * <profile> --app-data-dir <ANTIGRAVITY_APP_DATA_DIR>`; a fresh 1.5.21 profile has the
 * `conversations` folder, empty, from its first `session/new`).
 *
 * Antigravity reports an upstream failure, a used-up quota among them, as an
 * ordinary chat message and `end_turn`; only the log's last step says it was
 * an error, and its text carries the reset. So a turn's quota is read here,
 * from steps the turn itself added, and nowhere else.
 *
 * Everything is best effort and never throws: a missing, locked, corrupt or
 * reshaped database (another CLI version), a link where a file should be, or
 * a runtime without `node:sqlite` all read as "nothing to say".
 */
// Ported from T3 Code (MIT): apps/server/src/provider/acp/AntigravityTurnOutcome.ts,
// AntigravityProfilePaths.ts.

/** CORTEX_STEP_TYPE_ERROR_MESSAGE in the CLI's trajectory. */
export const ANTIGRAVITY_ERROR_STEP = 17
/** CORTEX_STEP_TYPE_USER_INPUT: a turn's prompt. */
export const ANTIGRAVITY_USER_INPUT_STEP = 14
/** CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered. */
export const ANTIGRAVITY_PLANNER_RESPONSE_STEP = 15
/** The harness's error text leads the payload; a Go stack trace follows. */
const MAX_PAYLOAD_BYTES = 16_384
/** A session id names a file: nothing that could leave the folder. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
/** Where the CLI keeps a session's log under the profile: wherever the
 * provider points `--app-data-dir`, so the two cannot drift apart. */
const SEGMENTS = [ANTIGRAVITY_APP_DATA_DIR, 'conversations'] as const

/** The slice of `node:sqlite`'s `DatabaseSync` this needs, so a host without
 * it (or a test) can hand in its own. */
export type SessionLogDatabase = {
  prepare(sql: string): { get(...params: unknown[]): unknown }
  exec(sql: string): void
  close(): void
}
export type OpenSessionLog = (file: string) => SessionLogDatabase | Promise<SessionLogDatabase>

export type SessionLogOptions = {
  /** The profile the CLI runs with (`--gemini-dir`). */
  profileDir: string
  sessionId: string
  /** Defaults to `node:sqlite`, read-only. */
  open?: OpenSessionLog
}

/** The last step's index before a prompt, so the check after it reads only
 * that prompt's own steps. `-1` when the session has no log yet (its first
 * prompt creates it); undefined when there is one that cannot be read. */
export async function antigravityLastStepIndex(
  options: SessionLogOptions,
): Promise<number | undefined> {
  const file = await sessionLogFile(options)
  if (file === null) return -1
  if (file === undefined) return undefined
  return withDatabase(file, options.open, (database) => {
    if (!hasStepsTable(database)) return -1
    const row = record(database.prepare('SELECT max(idx) AS idx FROM steps').get())
    return typeof row?.idx === 'number' && Number.isFinite(row.idx) ? row.idx : -1
  })
}

export type AntigravityTurnErrorStep = {
  /** The error's text, decoded leniently from the step's payload. */
  text: string
  /** Whether the model answered earlier in the turn. */
  reachedModel: boolean
}

/** The error a turn ended on: the session log's last step after `afterIndex`
 * when that step is an error. Undefined when the turn ended any other way,
 * or the log cannot be read. */
export async function antigravityTurnErrorStep(
  options: SessionLogOptions & { afterIndex: number },
): Promise<AntigravityTurnErrorStep | undefined> {
  if (!Number.isSafeInteger(options.afterIndex)) return undefined
  const file = await sessionLogFile(options)
  if (!file) return undefined
  return withDatabase(file, options.open, (database) => {
    if (!hasStepsTable(database) || !hasColumns(database, ['idx', 'step_type', 'step_payload']))
      return undefined
    const row = record(
      database
        .prepare(
          `SELECT step_type AS type, substr(step_payload, 1, ?) AS payload
           FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
        )
        .get(MAX_PAYLOAD_BYTES, options.afterIndex),
    )
    if (row?.type !== ANTIGRAVITY_ERROR_STEP) return undefined
    const text = payloadText(row.payload)
    const reachedModel =
      database
        .prepare('SELECT 1 AS hit FROM steps WHERE idx > ? AND step_type = ? LIMIT 1')
        .get(options.afterIndex, ANTIGRAVITY_PLANNER_RESPONSE_STEP) !== undefined
    return { text, reachedModel }
  })
}

/** The session's last step, read after a turn with no baseline taken
 * before it: its index, and when it is an error past `afterIndex` (the last
 * step an earlier turn of this process already looked at), the error.
 * Undefined when the log cannot be read; `{ index: -1 }` when there is none. */
export async function antigravityLastStep(
  options: SessionLogOptions & { afterIndex: number },
): Promise<{ index: number; error?: AntigravityTurnErrorStep } | undefined> {
  if (!Number.isSafeInteger(options.afterIndex)) return undefined
  const file = await sessionLogFile(options)
  if (file === null) return { index: -1 }
  if (!file) return undefined
  return withDatabase(file, options.open, (database) => {
    if (!hasStepsTable(database)) return { index: -1 }
    if (!hasColumns(database, ['idx', 'step_type', 'step_payload'])) return undefined
    const row = record(
      database
        .prepare(
          `SELECT idx, step_type AS type, substr(step_payload, 1, ?) AS payload
           FROM steps ORDER BY idx DESC LIMIT 1`,
        )
        .get(MAX_PAYLOAD_BYTES),
    )
    if (!row) return { index: -1 }
    const index = typeof row.idx === 'number' && Number.isSafeInteger(row.idx) ? row.idx : undefined
    if (index === undefined) return undefined
    if (row.type !== ANTIGRAVITY_ERROR_STEP || index <= options.afterIndex) return { index }
    // The turn began at its user's input; whether the model answered is
    // asked of the steps since.
    const input = record(
      database
        .prepare('SELECT max(idx) AS idx FROM steps WHERE step_type = ? AND idx < ?')
        .get(ANTIGRAVITY_USER_INPUT_STEP, index),
    )
    const start = typeof input?.idx === 'number' ? input.idx : -1
    const reachedModel =
      database
        .prepare('SELECT 1 AS hit FROM steps WHERE idx > ? AND idx < ? AND step_type = ? LIMIT 1')
        .get(start, index, ANTIGRAVITY_PLANNER_RESPONSE_STEP) !== undefined
    return { index, error: { text: payloadText(row.payload), reachedModel } }
  })
}

const payloadText = (payload: unknown): string =>
  payload instanceof Uint8Array
    ? new TextDecoder('utf-8', { fatal: false }).decode(payload)
    : typeof payload === 'string'
      ? payload.slice(0, MAX_PAYLOAD_BYTES)
      : ''

/** The session's log file, proven to be a plain file at its literal path
 * under the canonical profile: no component a link (one could point at
 * another session's log), nothing resolved elsewhere. `null` when it does not
 * exist yet; undefined when something else is in its place or the id is not
 * a file name. */
export async function sessionLogFile(
  options: Pick<SessionLogOptions, 'profileDir' | 'sessionId'>,
): Promise<string | null | undefined> {
  if (!SESSION_ID.test(options.sessionId)) return undefined
  const root = await realpath(options.profileDir).catch(() => undefined)
  if (!root) return undefined
  let current = root
  const segments = [...SEGMENTS, `${options.sessionId}.db`]
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment)
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) =>
      error?.code === 'ENOENT' ? null : undefined,
    )
    if (info === null) return null
    const last = index === segments.length - 1
    if (!info || info.isSymbolicLink() || (last ? !info.isFile() : !info.isDirectory()))
      return undefined
  }
  return (await realpath(current).catch(() => undefined)) === current ? current : undefined
}

async function withDatabase<T>(
  file: string,
  open: OpenSessionLog | undefined,
  read: (database: SessionLogDatabase) => T,
): Promise<T | undefined> {
  let database: SessionLogDatabase | undefined
  try {
    database = await (open ?? openReadOnly)(file)
    // The CLI may be writing; wait a moment for its lock, never longer.
    database.exec('PRAGMA busy_timeout = 100')
    return read(database)
  } catch {
    return undefined
  } finally {
    try {
      database?.close()
    } catch {
      // Closing a handle that failed to open is not news.
    }
  }
}

/** `node:sqlite`, loaded on first use: a host without it (an older Node, an
 * Electron build) fails one read, not the import of this module. */
const openReadOnly: OpenSessionLog = async (file) => {
  const sqlite = await import('node:sqlite')
  return new sqlite.DatabaseSync(file, { readOnly: true }) as unknown as SessionLogDatabase
}

function hasStepsTable(database: SessionLogDatabase): boolean {
  return (
    database
      .prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
      .get() !== undefined
  )
}

function hasColumns(database: SessionLogDatabase, columns: readonly string[]): boolean {
  const statement = database.prepare('SELECT 1 AS hit FROM pragma_table_info(?) WHERE name = ?')
  return columns.every((column) => statement.get('steps', column) !== undefined)
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
