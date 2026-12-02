import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ANTIGRAVITY_APP_DATA_DIR } from '../../providers/antigravity/profile.js'
import {
  ANTIGRAVITY_ERROR_STEP,
  antigravityLastStep,
  sessionLogFile,
} from './antigravity-session-log.js'

const USER_INPUT_STEP = 14
const PLANNER_RESPONSE_STEP = 15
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

function seed(
  steps: ReadonlyArray<readonly [number, Uint8Array | string]>,
  options: { file?: string; wal?: boolean } = {},
) {
  const database = new DatabaseSync(join(conversations, `${options.file ?? SESSION}.db`))
  try {
    if (options.wal) database.exec('PRAGMA journal_mode = WAL')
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

const read = (afterIndex?: number) =>
  antigravityLastStep({
    profileDir,
    sessionId: SESSION,
    ...(afterIndex !== undefined ? { afterIndex } : {}),
  })

describe('antigravityLastStep', () => {
  it('takes a baseline, then reads only an error the turn itself ended on', async () => {
    // The first prompt creates the log.
    expect(await read()).toEqual({ index: -1, isError: false })
    seed([
      [USER_INPUT_STEP, 'hello'],
      [PLANNER_RESPONSE_STEP, 'hi'],
    ])
    const baseline = (await read())!.index
    expect(baseline).toBe(1)
    seed([
      [USER_INPUT_STEP, 'again'],
      [ANTIGRAVITY_ERROR_STEP, QUOTA_PAYLOAD],
    ])
    const step = await read(baseline)
    expect(step).toMatchObject({ index: 3, isError: true })
    expect(step?.errorText).toContain('Individual quota reached')
    // As a baseline, the error is only an index: its text is not read.
    expect(await read()).toEqual({ index: 3, isError: true })
    // A turn that added nothing after it does not see it as its own.
    expect(await read(3)).toEqual({ index: 3, isError: true })
  })

  it('bounds what it reads of a payload', async () => {
    seed([[ANTIGRAVITY_ERROR_STEP, Buffer.alloc(200_000, 0x41)]])
    expect((await read(-1))?.errorText?.length).toBe(16_384)
  })

  it('reads a WAL log, which may leave -wal/-shm files behind', async () => {
    seed(
      [
        [USER_INPUT_STEP, 'hi'],
        [ANTIGRAVITY_ERROR_STEP, QUOTA_PAYLOAD],
      ],
      { wal: true },
    )
    expect(await read(-1)).toMatchObject({ index: 1, isError: true })
    // The CLI's own writer keeps going: a reader never blocks it in WAL mode.
    const writer = new DatabaseSync(join(conversations, `${SESSION}.db`))
    writer.exec('BEGIN IMMEDIATE')
    writer.prepare('INSERT INTO steps VALUES (2, 15, ?)').run(Buffer.from('x'))
    const started = performance.now()
    expect(await read(-1)).toMatchObject({ index: 1 })
    expect(performance.now() - started).toBeLessThan(90)
    writer.exec('COMMIT')
    writer.close()
    expect((await readdir(conversations)).sort()).toEqual(expect.arrayContaining([`${SESSION}.db`]))
  })

  it('gives up within its busy timeout on a log locked for writing', async () => {
    seed([[ANTIGRAVITY_ERROR_STEP, QUOTA_PAYLOAD]])
    const writer = new DatabaseSync(join(conversations, `${SESSION}.db`))
    writer.exec('BEGIN EXCLUSIVE')
    writer.prepare('INSERT INTO steps VALUES (1, 15, ?)').run(Buffer.from('x'))
    const started = performance.now()
    expect(await read(-1)).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(1_000)
    writer.exec('ROLLBACK')
    writer.close()
  })

  it('refuses a session id that is not a file name', async () => {
    for (const sessionId of ['../escape', 'a/b', '', 'x'.repeat(200), 'a b']) {
      expect(await sessionLogFile({ profileDir, sessionId })).toBeUndefined()
      expect(await antigravityLastStep({ profileDir, sessionId })).toBeUndefined()
    }
  })

  it('refuses a link where the log or a folder should be', async () => {
    seed([[ANTIGRAVITY_ERROR_STEP, QUOTA_PAYLOAD]], { file: 'other' })
    await symlink(join(conversations, 'other.db'), join(conversations, `${SESSION}.db`))
    expect(await sessionLogFile({ profileDir, sessionId: SESSION })).toBeUndefined()
    expect(await read(-1)).toBeUndefined()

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

  it('says nothing for a corrupt or reshaped database, and -1 for a foreign one', async () => {
    await writeFile(join(conversations, `${SESSION}.db`), 'not a sqlite database')
    expect(await read()).toBeUndefined()
    expect(await read(-1)).toBeUndefined()

    await rm(join(conversations, `${SESSION}.db`))
    const foreign = new DatabaseSync(join(conversations, `${SESSION}.db`))
    foreign.exec('CREATE TABLE summaries (id TEXT)')
    foreign.close()
    expect(await read()).toEqual({ index: -1, isError: false })

    await rm(join(conversations, `${SESSION}.db`))
    const reshaped = new DatabaseSync(join(conversations, `${SESSION}.db`))
    reshaped.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, kind INTEGER, body BLOB)')
    reshaped.exec("INSERT INTO steps VALUES (0, 17, x'00')")
    reshaped.close()
    expect(await read(-1)).toBeUndefined()
  })

  it('says -1 when the folders are missing, nothing when the profile is', async () => {
    expect(
      await antigravityLastStep({ profileDir: join(profileDir, 'nope'), sessionId: SESSION }),
    ).toBeUndefined()
    await rm(join(profileDir, ANTIGRAVITY_APP_DATA_DIR), { recursive: true })
    expect(await read()).toEqual({ index: -1, isError: false })
  })

  it('never throws when the database cannot be opened or read', async () => {
    seed([[ANTIGRAVITY_ERROR_STEP, QUOTA_PAYLOAD]])
    const options = { profileDir, sessionId: SESSION, afterIndex: -1 }
    const locked = () => {
      throw new Error('database is locked')
    }
    expect(await antigravityLastStep({ ...options, open: locked })).toBeUndefined()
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
    expect(await antigravityLastStep({ ...options, open: broken })).toBeUndefined()
    expect(closed).toBe(true)
    expect(await antigravityLastStep({ ...options, afterIndex: Number.NaN })).toBeUndefined()
  })

  it('opens the log read-only', async () => {
    seed([[USER_INPUT_STEP, 'hello']])
    const file = (await sessionLogFile({ profileDir, sessionId: SESSION }))!
    const before = await readFile(file)
    await read()
    await read(-1)
    expect(Buffer.compare(before, await readFile(file))).toBe(0)
  })
})
