import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { rememberAntigravityVersion } from '../../session/antigravity/antigravity-usage-read.js'
import type { ExecFile } from '../opencode-models.js'
import { checkAntigravityVersion } from './models.js'
import {
  ANTIGRAVITY_APP_DATA_DIR,
  antigravityProfilePaths,
  antigravityTokenPath,
} from './profile.js'
import {
  activeQuotaWindows,
  antigravityHandshake,
  antigravityModelQuotaWindow,
  antigravityUsageMemoryPath,
  antigravityUsageReadOff,
  createAntigravityTurnTracker,
  printModeSharesSignIn,
  readAntigravityUsage,
  readAntigravityUsageMemory,
  resetAntigravityUsageGuards,
  signInStamp,
} from './usage.js'

let stateDir: string
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'om-agy-usage-'))
})
afterEach(() => {
  resetAntigravityUsageGuards()
  rmSync(stateDir, { recursive: true, force: true })
})

const NOW = Date.parse('2026-12-02T10:00:00Z')
const tokenPath = () => antigravityTokenPath(antigravityProfilePaths(stateDir).geminiDir)
const signIn = () => {
  mkdirSync(join(antigravityProfilePaths(stateDir).geminiDir, ANTIGRAVITY_APP_DATA_DIR), {
    recursive: true,
  })
  writeFileSync(tokenPath(), 'opaque')
}
const log = vi.fn()
const deps = (execFile?: ExecFile) => ({
  command: '/opt/agy',
  log,
  stateDir,
  cwd: '/a/project',
  ...(execFile ? { execFile } : {}),
})
const remember = (memory: Record<string, unknown>) => {
  mkdirSync(antigravityProfilePaths(stateDir).root, { recursive: true })
  writeFileSync(
    antigravityUsageMemoryPath(stateDir),
    JSON.stringify({ version: 2, signIn: signInStamp(stateDir), quotas: {}, ...memory }),
  )
}
const tier = (name: string) => ({ _meta: { antigravity: { tier: { name, id: 'x' } } } })
const conversations = () =>
  join(antigravityProfilePaths(stateDir).geminiDir, 'antigravity-cli', 'conversations')

const USAGE = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  num_turns: 0,
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Pro',
          buckets: [{ id: 'pro-5h', name: '5-hour', remaining_fraction: 0.5 }],
        },
      ],
    },
  },
})
const PROMPTED = JSON.stringify({
  conversation_id: 'c-1',
  status: 'SUCCESS',
  num_turns: 1,
  response: 'Here is your usage...',
})

/** A CLI that prints its version, then answers `/usage` with `answer`. */
function cli(answer: (args: readonly string[]) => Promise<{ stdout: string }>) {
  return vi.fn<ExecFile>(async (_command, args) =>
    args[0] === '--version' ? { stdout: '1.5.21\n' } : answer(args),
  )
}
const usageCalls = (execFile: ReturnType<typeof vi.fn<ExecFile>>) =>
  execFile.mock.calls.filter(([, args]) => args[0] === '-p')

describe('the plan from the wire', () => {
  it('remembers the plan any response names, and gives it as the account on sign-in', () => {
    signIn()
    expect(antigravityHandshake('session/new', tier('Google AI Ultra'), { stateDir })).toBe(
      undefined,
    )
    expect(readAntigravityUsageMemory(stateDir).plan).toBe('Google AI Ultra')
    expect(antigravityHandshake('authenticate', tier('Google AI Ultra'), { stateDir })).toEqual({
      accountLabel: 'Google AI Ultra',
    })
    expect(antigravityHandshake('authenticate', {}, { stateDir })).toBeUndefined()
    expect(readAntigravityUsageMemory(stateDir).plan).toBe('Google AI Ultra')
  })

  it('names the account in health by the remembered plan of this sign-in only', async () => {
    signIn()
    const execFile = vi.fn<ExecFile>(async () => ({ stdout: '1.5.21\n' }))
    expect((await checkAntigravityVersion(deps(execFile))).accountLabel).toBeUndefined()
    antigravityHandshake('authenticate', tier('Google AI Pro'), { stateDir })
    expect((await checkAntigravityVersion(deps(execFile))).accountLabel).toBe('Google AI Pro')
  })
})

describe('memory belongs to one sign-in', () => {
  it('drops the plan and quotas of another sign-in, or of none', async () => {
    signIn()
    antigravityHandshake('authenticate', tier('Google AI Ultra'), { stateDir })
    expect(readAntigravityUsageMemory(stateDir).plan).toBe('Google AI Ultra')
    // Signed out: nothing remembered applies.
    unlinkSync(tokenPath())
    expect(readAntigravityUsageMemory(stateDir).plan).toBeUndefined()
    // Another account signs in: a new token file, not the old one refreshed.
    writeFileSync(join(stateDir, 'spacer'), 'takes the old inode if it is free')
    await new Promise((resolve) => setTimeout(resolve, 20))
    signIn()
    expect(readAntigravityUsageMemory(stateDir).plan).toBeUndefined()
    const execFile = vi.fn<ExecFile>(async () => ({ stdout: '1.5.21\n' }))
    expect((await checkAntigravityVersion(deps(execFile))).accountLabel).toBeUndefined()
  })

  it('keeps it across the CLI rewriting its token in place', () => {
    signIn()
    antigravityHandshake('authenticate', tier('Google AI Pro'), { stateDir })
    writeFileSync(tokenPath(), 'refreshed')
    expect(readAntigravityUsageMemory(stateDir).plan).toBe('Google AI Pro')
  })
})

describe('remembered quotas', () => {
  const observation = (windowId: string, resetsAt?: string) => ({
    observation: {
      windowId,
      label: `Quota · ${windowId}`,
      group: 'other',
      status: 'limited',
      usedPercentAtLeast: 100,
      ...(resetsAt ? { resetsAt } : {}),
    },
    at: NOW - 10 * 60_000,
  })

  it('stand until their reset, or an hour when none was named', () => {
    signIn()
    remember({
      quotas: {
        'model:a': observation('model:a', '2026-12-02T10:05:00Z'),
        'model:b': observation('model:b', '2026-12-02T09:59:00Z'),
        'model:c': observation('model:c'),
      },
    })
    const memory = readAntigravityUsageMemory(stateDir)
    expect(activeQuotaWindows(memory, NOW).map((window) => window.id)).toEqual([
      'model:a',
      'model:c',
    ])
    expect(activeQuotaWindows(memory, NOW + 60 * 60_000)).toEqual([])
  })

  it('forgets what does not read back', () => {
    signIn()
    remember({
      quotas: {
        'model:a': { ...observation('model:a'), at: 'yesterday' },
        'model:b': { observation: { ...observation('model:x').observation }, at: NOW },
        'model:c': { ...observation('model:c'), observation: { windowId: 'model:c', group: 'x' } },
        'model:d': null,
      },
    })
    expect(readAntigravityUsageMemory(stateDir).quotas).toEqual({})
    writeFileSync(antigravityUsageMemoryPath(stateDir), '{not json')
    expect(readAntigravityUsageMemory(stateDir)).toEqual({ quotas: {} })
  })

  it('names a model window, or the generic one', () => {
    expect(antigravityModelQuotaWindow({ id: 'gemini-pro', name: 'Gemini Pro' })).toEqual({
      windowId: 'model:gemini-pro',
      label: 'Quota · Gemini Pro',
      group: 'other',
    })
    expect(antigravityModelQuotaWindow(undefined).windowId).toBe('quota')
  })
})

describe('readAntigravityUsage', () => {
  it('fails while the profile is not signed in', async () => {
    await expect(readAntigravityUsage(deps(), { now: () => NOW, env: {} })).rejects.toThrow(
      'not signed in',
    )
  })

  it('shows no limits when the environment turns /usage off, in any spelling', async () => {
    signIn()
    for (const value of ['0', 'false', 'OFF', 'no']) {
      expect(antigravityUsageReadOff({ OPENMANAGER_ANTIGRAVITY_USAGE_READ: value })).toBe(true)
      const execFile = vi.fn<ExecFile>()
      expect(
        await readAntigravityUsage(deps(execFile), {
          env: { OPENMANAGER_ANTIGRAVITY_USAGE_READ: value },
        }),
      ).toEqual({ outcome: 'unsupported' })
      expect(execFile).not.toHaveBeenCalled()
    }
    expect(antigravityUsageReadOff({ OPENMANAGER_ANTIGRAVITY_USAGE_READ: '1' })).toBe(false)
    expect(antigravityUsageReadOff({})).toBe(false)
  })

  it('runs print mode: sessions keep their sign-in where print mode reads it', () => {
    expect(ANTIGRAVITY_APP_DATA_DIR).toBe('antigravity-cli')
    expect(printModeSharesSignIn(antigravityProfilePaths(stateDir).geminiDir)).toBe(true)
  })

  it('asks /usage as the profile, from an empty folder of its own, never the project', async () => {
    signIn()
    antigravityHandshake('authenticate', tier('Google AI Pro'), { stateDir })
    const execFile = cli(async () => ({ stdout: USAGE }))
    const result = await readAntigravityUsage(deps(execFile), {
      now: () => NOW,
      platform: 'linux',
      env: { PATH: '/bin', HOME: '/home/me', GEMINI_API_KEY: 'k', AGY_EXTRA: 'x' },
    })
    expect(result).toMatchObject({
      outcome: 'ok',
      reading: { plan: 'Google AI Pro', windows: [{ id: 'bucket:pro-5h', usedPercent: 50 }] },
    })
    const [[file, args, options]] = usageCalls(execFile) as [Parameters<ExecFile>]
    expect(file).toBe('/opt/agy')
    expect(args).toEqual([
      '-p',
      '/usage',
      '--output-format',
      'json',
      '--mode',
      'plan',
      '--print-timeout',
      '30s',
      '--settings',
      '{"disableSlashCommands":false}',
    ])
    const { root, geminiDir } = antigravityProfilePaths(stateDir)
    const run = options as unknown as { cwd: string; env: Record<string, string> }
    expect(run.cwd).toBe(join(root, 'usage-cwd'))
    expect(existsSync(run.cwd)).toBe(true)
    expect(run.env.HOME).toBe(root)
    expect(run.env.XDG_CONFIG_HOME).toBe(join('/home/me', '.config'))
    expect(run.env.GEMINI_HOME).toBe(geminiDir)
    expect(run.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    expect(run.env.GEMINI_API_KEY).toBeUndefined()
  })

  it('sets USERPROFILE on Windows and leaves APPDATA as the sessions have it', async () => {
    signIn()
    const execFile = cli(async () => ({ stdout: USAGE }))
    await readAntigravityUsage(deps(execFile), {
      now: () => NOW,
      platform: 'win32',
      env: { USERPROFILE: 'C:\\Users\\me', APPDATA: 'C:\\Users\\me\\AppData\\Roaming' },
    })
    const run = usageCalls(execFile)[0]![2] as unknown as { env: Record<string, string> }
    expect(run.env.USERPROFILE).toBe(antigravityProfilePaths(stateDir).root)
    expect(run.env.APPDATA).toBe('C:\\Users\\me\\AppData\\Roaming')
  })

  it('takes the version the health check saw, asking no second process for it', async () => {
    signIn()
    rememberAntigravityVersion('/opt/agy', '1.5.21\n')
    const execFile = cli(async () => ({ stdout: USAGE }))
    await readAntigravityUsage(deps(execFile), { now: () => NOW, env: {} })
    expect(execFile.mock.calls.map(([, args]) => args[0])).toEqual(['-p'])
  })

  it('answers from memory for a CLI too old to ask', async () => {
    signIn()
    const execFile = vi.fn<ExecFile>(async () => ({ stdout: '1.0.3\n' }))
    expect(await readAntigravityUsage(deps(execFile), { now: () => NOW, env: {} })).toEqual({
      outcome: 'ok',
      reading: { windows: [], extraUsage: null },
    })
    expect(execFile).toHaveBeenCalledTimes(1)
  })

  it('stops asking a CLI that ran /usage as a prompt, at once and across restarts', async () => {
    signIn()
    const execFile = cli(async () => ({ stdout: PROMPTED }))
    await expect(readAntigravityUsage(deps(execFile), { now: () => NOW, env: {} })).rejects.toThrow(
      '/usage disabled: this CLI ran it as a prompt',
    )
    expect(readAntigravityUsageMemory(stateDir).printRefused).toMatchObject({
      version: '1.5.21',
      reason: 'this CLI ran it as a prompt',
    })
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Antigravity /usage disabled: this CLI ran it as a prompt',
      }),
    )
    // A restart forgets nothing: the refusal is kept beside the profile.
    resetAntigravityUsageGuards()
    const again = cli(async () => ({ stdout: USAGE }))
    expect((await readAntigravityUsage(deps(again), { now: () => NOW, env: {} })).outcome).toBe(
      'ok',
    )
    expect(usageCalls(again)).toHaveLength(0)
    // Another version is asked again.
    const updated = vi.fn<ExecFile>(async (_c, args) =>
      args[0] === '--version' ? { stdout: '1.6.0\n' } : { stdout: USAGE },
    )
    resetAntigravityUsageGuards()
    await readAntigravityUsage(deps(updated), { now: () => NOW, env: {} })
    expect(usageCalls(updated)).toHaveLength(1)
  })

  it('stops asking, in this process only, after a run left a conversation nobody of ours owns', async () => {
    signIn()
    mkdirSync(conversations(), { recursive: true })
    writeFileSync(join(conversations(), 'existing.db'), '')
    const execFile = cli(async () => {
      writeFileSync(join(conversations(), 'left-behind.db'), '')
      throw new Error('/opt/agy did not finish within 45000ms')
    })
    await expect(readAntigravityUsage(deps(execFile), { now: () => NOW, env: {} })).rejects.toThrow(
      'did not finish',
    )
    // Not persisted: the log may be a detached background subagent's.
    expect(readAntigravityUsageMemory(stateDir).printRefused).toBeUndefined()
    // This process does not ask again...
    expect((await readAntigravityUsage(deps(execFile), { now: () => NOW, env: {} })).outcome).toBe(
      'ok',
    )
    expect(usageCalls(execFile)).toHaveLength(1)
    // ...but a restart does.
    resetAntigravityUsageGuards()
    const restarted = cli(async () => ({ stdout: USAGE }))
    await readAntigravityUsage(deps(restarted), { now: () => NOW, env: {} })
    expect(usageCalls(restarted)).toHaveLength(1)
  })

  it('has no full read for a Windows .cmd shim, which cannot carry the --settings quotes', async () => {
    signIn()
    const bin = join(stateDir, 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'agy.cmd'), '@echo off')
    const execFile = vi.fn<ExecFile>()
    const result = await readAntigravityUsage(
      { command: 'agy', log, stateDir, execFile },
      { now: () => NOW, platform: 'win32', env: { PATH: bin, PATHEXT: '.CMD' } },
    )
    expect(result).toEqual({ outcome: 'unsupported' })
    expect(execFile).not.toHaveBeenCalled()
    // An .exe install is read as usual.
    writeFileSync(join(bin, 'agy.exe'), '')
    const exe = cli(async () => ({ stdout: USAGE }))
    const read = await readAntigravityUsage(
      { command: 'agy', log, stateDir, execFile: exe },
      { now: () => NOW, platform: 'win32', env: { PATH: bin, PATHEXT: '.EXE;.CMD' } },
    )
    expect(read.outcome).toBe('ok')
  })

  it('does not count a conversation one of our sessions or turns made meanwhile', async () => {
    signIn()
    mkdirSync(conversations(), { recursive: true })
    // A session opened while the read ran (its id is ours).
    const opened = cli(async () => {
      antigravityHandshake('session/new', { sessionId: 'mine' }, { stateDir })
      writeFileSync(join(conversations(), 'mine.db'), '')
      throw new Error('timed out')
    })
    await expect(readAntigravityUsage(deps(opened), { now: () => NOW, env: {} })).rejects.toThrow()
    // A turn of ours running (a subagent's conversation is not ours by id).
    const tracker = createAntigravityTurnTracker()
    await tracker.turnStarting({ sessionId: 's', stateDir, signal: new AbortController().signal })
    const busy = cli(async () => {
      writeFileSync(join(conversations(), 'subagent.db'), '')
      throw new Error('timed out')
    })
    await expect(readAntigravityUsage(deps(busy), { now: () => NOW, env: {} })).rejects.toThrow()
    tracker.turnEnded()
    // A run that answered is judged by its envelope, not the folder.
    const answered = cli(async () => {
      writeFileSync(join(conversations(), 'concurrent.db'), '')
      return { stdout: USAGE }
    })
    expect((await readAntigravityUsage(deps(answered), { now: () => NOW, env: {} })).outcome).toBe(
      'ok',
    )
    expect(readAntigravityUsageMemory(stateDir).printRefused).toBeUndefined()
  })

  it('does not count a run that stopped to ask for a sign-in', async () => {
    signIn()
    mkdirSync(conversations(), { recursive: true })
    const { AntigravitySignInError } =
      await import('../../session/antigravity/antigravity-usage-read.js')
    const execFile = cli(async () => {
      writeFileSync(join(conversations(), 'x.db'), '')
      throw new AntigravitySignInError()
    })
    await expect(readAntigravityUsage(deps(execFile), { now: () => NOW, env: {} })).rejects.toThrow(
      'not signed in',
    )
    expect(readAntigravityUsageMemory(stateDir).printRefused).toBeUndefined()
  })

  it('drops a remembered quota a newer read shows has quota left', async () => {
    signIn()
    remember({
      quotas: {
        'model:gemini-pro': {
          observation: {
            windowId: 'model:gemini-pro',
            label: 'Quota · Gemini Pro',
            group: 'other',
            resetsAt: '2026-12-02T12:00:00Z',
          },
          at: NOW - 60_000,
        },
      },
    })
    const execFile = cli(async () => ({ stdout: USAGE }))
    const result = await readAntigravityUsage(deps(execFile), { now: () => NOW, env: {} })
    expect(result.outcome === 'ok' && result.reading.windows.map((window) => window.id)).toEqual([
      'bucket:pro-5h',
    ])
    expect(readAntigravityUsageMemory(stateDir).quotas).toEqual({})
  })

  it('keeps a reading of another shape as a failed read, not "no limits"', async () => {
    signIn()
    const execFile = cli(async () => ({
      stdout: JSON.stringify({ num_turns: 0, command: { name: 'usage', data: { quota: 1 } } }),
    }))
    await expect(
      readAntigravityUsage(deps(execFile), { now: () => NOW, env: {} }),
    ).rejects.toThrow()
  })
})

describe('re-review regressions', () => {
  it('keeps the sign-in stamp across an in-place rewrite', () => {
    signIn()
    const before = signInStamp(stateDir)
    writeFileSync(tokenPath(), 'rewritten in place')
    expect(signInStamp(stateDir)).toBe(before)
  })

  it('never runs print mode when its memory cannot be written, so a refusal could not stick', async () => {
    signIn()
    // A folder where the memory file goes: it can be neither written nor read.
    mkdirSync(antigravityUsageMemoryPath(stateDir), { recursive: true })
    rememberAntigravityVersion('/opt/agy', '1.5.21')
    const execFile = cli(async () => ({ stdout: PROMPTED }))
    for (let read = 0; read < 3; read += 1)
      expect((await readAntigravityUsage(deps(execFile), { env: {} })).outcome).toBe('ok')
    expect(usageCalls(execFile)).toHaveLength(0)
  })

  it('keeps a refusal in the process even when the memory loses it', async () => {
    signIn()
    rememberAntigravityVersion('/opt/agy', '1.5.21')
    const execFile = cli(async () => ({ stdout: PROMPTED }))
    await expect(readAntigravityUsage(deps(execFile), { env: {} })).rejects.toThrow('as a prompt')
    // The memory file is lost (another process rewrote it, a disk error).
    rmSync(antigravityUsageMemoryPath(stateDir))
    expect((await readAntigravityUsage(deps(execFile), { env: {} })).outcome).toBe('ok')
    expect(usageCalls(execFile)).toHaveLength(1)
  })

  it('forgets a cached version when the health check prints something else', async () => {
    rememberAntigravityVersion('/opt/agy', '1.5.21\n')
    const { rememberedAntigravityVersion } =
      await import('../../session/antigravity/antigravity-usage-read.js')
    const execFile = vi.fn<ExecFile>(async () => ({ stdout: 'antigravity version 1.0.9 (abc)\n' }))
    signIn()
    await checkAntigravityVersion(deps(execFile), () => true, 'linux')
    expect(rememberedAntigravityVersion('/opt/agy')).toBeUndefined()
  })

  it('does not refuse /usage for a turn that started and ended during a failed run', async () => {
    signIn()
    rememberAntigravityVersion('/opt/agy', '1.5.21')
    const tracker = createAntigravityTurnTracker()
    const execFile = cli(async () => {
      // A user's turn runs meanwhile and its subagent opens a conversation.
      await tracker.turnStarting({
        sessionId: 'session-1',
        stateDir,
        signal: new AbortController().signal,
      })
      mkdirSync(conversations(), { recursive: true })
      writeFileSync(join(conversations(), 'subagent-xyz.db'), '')
      tracker.turnEnded()
      throw Object.assign(new Error('timed out'), { stdout: '' })
    })
    await expect(readAntigravityUsage(deps(execFile), { env: {} })).rejects.toThrow()
    expect(readAntigravityUsageMemory(stateDir).printRefused).toBeUndefined()
  })

  it('drops remembered quotas when sign-in names another tier', () => {
    signIn()
    antigravityHandshake('authenticate', tier('Google AI Pro'), { stateDir })
    remember({
      plan: 'Google AI Pro',
      tierId: 'x',
      quotas: {
        'model:a': {
          observation: { windowId: 'model:a', label: 'Quota · A', group: 'other' },
          at: NOW,
        },
      },
    })
    antigravityHandshake('authenticate', tier('Google AI Pro'), { stateDir })
    expect(Object.keys(readAntigravityUsageMemory(stateDir).quotas)).toEqual(['model:a'])
    antigravityHandshake(
      'authenticate',
      { _meta: { antigravity: { tier: { name: 'Free', id: 'free-tier' } } } },
      { stateDir },
    )
    expect(readAntigravityUsageMemory(stateDir)).toMatchObject({ plan: 'Free', quotas: {} })
  })
})
