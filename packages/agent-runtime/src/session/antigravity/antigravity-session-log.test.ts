import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ANTIGRAVITY_ERROR_STEP,
  ANTIGRAVITY_PLANNER_RESPONSE_STEP,
  antigravityLastStepIndex,
  antigravityTurnErrorStep,
  sessionLogFile,
} from './antigravity-session-log.js'
import { ANTIGRAVITY_APP_DATA_DIR } from '../../providers/antigravity/profile.js'
import { antigravityQuotaObservation } from './antigravity-usage-limits.js'

const USER_INPUT_STEP = 14
const SESSION = 'e6aba774-5472-4277-b6ee-27b2e05570a7'

// The error step's payload as Antigravity 1.5 writes it (from T3 Code's
// fixtures): protobuf framing around the harness's text.
const QUOTA_PAYLOAD = Buffer.concat([
  Buffer.from([0x12, 0x6e]),
  Buffer.from(
    'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.',
  ),
])

let profileDir: string
let conversations: string

beforeEach(async () => {
  profileDir = await mkdtemp(join(tmpdir(), 'agy-session-log-'))
  conversations = join(profileDir, ANTIGRAVITY_APP_DATA_DIR, 'conversations')
  await mkdir(conversations, { recursive: true })
})
afterEach(async () => {
  await rm(profileDir, { recursive: true, force: true })
})

function seed(steps: ReadonlyArray<readonly [number, Uint8Array | string]>, file = SESSION) {
  const database = new DatabaseSync(join(conversations, `${file}.db`))
  try {
    database.exec(
      'CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)',
    )
    const next = database.prepare('SELECT coalesce(max(idx), -1) + 1 AS idx FROM steps').get()!
      .idx as number
    const insert = database.prepare('INSERT INTO steps VALUES (?, ?, ?)')
    steps.forEach(([type, payload], offset) =>
      insert.run(next + offset, type, typeof payload === 'string' ? Buffer.from(payload) : payload),
    )
  } finally {
    database.close()
  }
}

describe('antigravity session log', () => {
  it('reads the error a turn ended on, and only that turn', async () => {
    const options = { profileDir, sessionId: SESSION }
    // The first prompt creates the log.
    expect(await antigravityLastStepIndex(options)).toBe(-1)
    seed([
      [USER_INPUT_STEP, 'hello'],
      [ANTIGRAVITY_PLANNER_RESPONSE_STEP, 'hi'],
    ])
    const before = await antigravityLastStepIndex(options)
    expect(before).toBe(1)
    expect(await antigravityTurnErrorStep({ ...options, afterIndex: -1 })).toBeUndefined()

    seed([
      [USER_INPUT_STEP, 'again'],
      [ANTIGRAVITY_ERROR_STEP, QUOTA_PAYLOAD],
    ])
    const step = await antigravityTurnErrorStep({ ...options, afterIndex: before! })
    expect(step?.reachedModel).toBe(false)
    expect(step?.text).toContain('Individual quota reached')
    expect(
      antigravityQuotaObservation({
        stopReason: 'end_turn',
        errorText: step!.text,
        nowMs: Date.parse('2026-12-02T10:00:00Z'),
      })?.resetsAt,
    ).toBe('2026-12-02T10:04:42.000Z')

    // A later clean turn is not the error's.
    const after = await antigravityLastStepIndex(options)
    seed([[ANTIGRAVITY_PLANNER_RESPONSE_STEP, 'done']])
    expect(await antigravityTurnErrorStep({ ...options, afterIndex: after! })).toBeUndefined()
  })

  it('bounds what it reads of a payload', async () => {
    seed([[ANTIGRAVITY_ERROR_STEP, Buffer.alloc(200_000, 0x41)]])
    const step = await antigravityTurnErrorStep({ profileDir, sessionId: SESSION, afterIndex: -1 })
    expect(step?.text.length).toBe(16_384)
  })

  it('refuses a session id that is not a file name', async () => {
    for (const sessionId of ['../escape', 'a/b', '', 'x'.repeat(200), 'a b']) {
      expect(await sessionLogFile({ profileDir, sessionId })).toBeUndefined()
      expect(await antigravityLastStepIndex({ profileDir, sessionId })).toBeUndefined()
    }
  })

  it('refuses a link where the log or a folder should be', async () => {
    seed([[ANTIGRAVITY_ERROR_STEP, QUOTA_PAYLOAD]], 'other')
    await symlink(join(conversations, 'other.db'), join(conversations, `${SESSION}.db`))
    expect(await sessionLogFile({ profileDir, sessionId: SESSION })).toBeUndefined()
    expect(
      await antigravityTurnErrorStep({ profileDir, sessionId: SESSION, afterIndex: -1 }),
    ).toBeUndefined()

    const elsewhere = await mkdtemp(join(tmpdir(), 'agy-elsewhere-'))
    try {
      const linked = join(elsewhere, 'profile')
      await mkdir(linked)
      await symlink(
        join(profileDir, ANTIGRAVITY_APP_DATA_DIR),
        join(linked, ANTIGRAVITY_APP_DATA_DIR),
      )
      expect(await sessionLogFile({ profileDir: linked, sessionId: 'other' })).toBeUndefined()
    } finally {
      await rm(elsewhere, { recursive: true, force: true })
    }
  })

  it('says nothing for a corrupt, foreign or reshaped database', async () => {
    const options = { profileDir, sessionId: SESSION, afterIndex: -1 }
    await writeFile(join(conversations, `${SESSION}.db`), 'not a sqlite database')
    expect(await antigravityLastStepIndex(options)).toBeUndefined()
    expect(await antigravityTurnErrorStep(options)).toBeUndefined()

    await rm(join(conversations, `${SESSION}.db`))
    const foreign = new DatabaseSync(join(conversations, `${SESSION}.db`))
    foreign.exec('CREATE TABLE summaries (id TEXT)')
    foreign.close()
    expect(await antigravityLastStepIndex(options)).toBe(-1)
    expect(await antigravityTurnErrorStep(options)).toBeUndefined()

    await rm(join(conversations, `${SESSION}.db`))
    const reshaped = new DatabaseSync(join(conversations, `${SESSION}.db`))
    reshaped.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, kind INTEGER, body BLOB)')
    reshaped.exec("INSERT INTO steps VALUES (0, 17, x'00')")
    reshaped.close()
    expect(await antigravityLastStepIndex(options)).toBe(0)
    expect(await antigravityTurnErrorStep(options)).toBeUndefined()
  })

  it('says nothing when the profile or its folders are missing', async () => {
    const missing = join(profileDir, 'nope')
    expect(await antigravityLastStepIndex({ profileDir: missing, sessionId: SESSION })).toBe(
      undefined,
    )
    await rm(join(profileDir, ANTIGRAVITY_APP_DATA_DIR), { recursive: true })
    expect(await antigravityLastStepIndex({ profileDir, sessionId: SESSION })).toBe(-1)
    expect(
      await antigravityTurnErrorStep({ profileDir, sessionId: SESSION, afterIndex: -1 }),
    ).toBeUndefined()
  })

  it('never throws when the database cannot be opened or read', async () => {
    seed([[ANTIGRAVITY_ERROR_STEP, QUOTA_PAYLOAD]])
    const options = { profileDir, sessionId: SESSION, afterIndex: -1 }
    const locked = () => {
      throw new Error('database is locked')
    }
    expect(await antigravityTurnErrorStep({ ...options, open: locked })).toBeUndefined()
    let closed = false
    const broken = () => ({
      exec() {},
      prepare(): never {
        throw new Error('SQLITE_CORRUPT')
      },
      close() {
        closed = true
      },
    })
    expect(await antigravityLastStepIndex({ ...options, open: broken })).toBeUndefined()
    expect(closed).toBe(true)
    expect(await antigravityTurnErrorStep({ ...options, afterIndex: Number.NaN })).toBeUndefined()
  })

  it('opens the log read-only', async () => {
    seed([[USER_INPUT_STEP, 'hello']])
    // A write through the default opener would fail; the reader only reads,
    // so the file is byte-for-byte what the CLI left.
    const file = (await sessionLogFile({ profileDir, sessionId: SESSION }))!
    const { readFile } = await import('node:fs/promises')
    const before = await readFile(file)
    await antigravityLastStepIndex({ profileDir, sessionId: SESSION })
    await antigravityTurnErrorStep({ profileDir, sessionId: SESSION, afterIndex: -1 })
    expect(Buffer.compare(before, await readFile(file))).toBe(0)
  })
})
