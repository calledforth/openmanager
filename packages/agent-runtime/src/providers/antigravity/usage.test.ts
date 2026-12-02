import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  printModeSharesSignIn,
  readAntigravityUsage,
  readAntigravityUsageMemory,
  resetAntigravityUsageGuards,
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
const signIn = () => {
  const { geminiDir } = antigravityProfilePaths(stateDir)
  mkdirSync(join(geminiDir, ANTIGRAVITY_APP_DATA_DIR), { recursive: true })
  writeFileSync(antigravityTokenPath(geminiDir), 'opaque')
}
const deps = (execFile?: ExecFile) => ({
  command: '/opt/agy',
  log: vi.fn(),
  stateDir,
  cwd: '/work',
  ...(execFile ? { execFile } : {}),
})
const remember = (quotas: Record<string, unknown>, plan?: string) => {
  mkdirSync(antigravityProfilePaths(stateDir).root, { recursive: true })
  writeFileSync(
    antigravityUsageMemoryPath(stateDir),
    JSON.stringify({ version: 1, ...(plan ? { plan } : {}), quotas }),
  )
}

describe('the plan from the wire', () => {
  it('remembers the plan any response names, and gives it as the account on sign-in', () => {
    const tier = { _meta: { antigravity: { tier: { name: 'Google AI Ultra', id: 'x' } } } }
    expect(antigravityHandshake('session/new', tier, { stateDir })).toBeUndefined()
    expect(readAntigravityUsageMemory(stateDir).plan).toBe('Google AI Ultra')
    expect(antigravityHandshake('authenticate', tier, { stateDir })).toEqual({
      accountLabel: 'Google AI Ultra',
    })
    expect(antigravityHandshake('authenticate', {}, { stateDir })).toBeUndefined()
    // Nothing named leaves what is known.
    expect(readAntigravityUsageMemory(stateDir).plan).toBe('Google AI Ultra')
  })
})

describe('the plan in health', () => {
  it('names the account by the remembered plan on every check', async () => {
    signIn()
    const execFile = vi.fn<ExecFile>(async () => ({ stdout: 'antigravity 1.5.21\n' }))
    expect((await checkAntigravityVersion(deps(execFile))).accountLabel).toBeUndefined()
    antigravityHandshake(
      'authenticate',
      { _meta: { antigravity: { tier: { name: 'Google AI Pro' } } } },
      { stateDir },
    )
    expect((await checkAntigravityVersion(deps(execFile))).accountLabel).toBe('Google AI Pro')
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
    remember({
      'model:a': observation('model:a', '2026-12-02T10:05:00Z'),
      'model:b': observation('model:b', '2026-12-02T09:59:00Z'),
      'model:c': observation('model:c'),
    })
    const memory = readAntigravityUsageMemory(stateDir)
    expect(activeQuotaWindows(memory, NOW).map((window) => window.id)).toEqual([
      'model:a',
      'model:c',
    ])
    expect(activeQuotaWindows(memory, NOW + 60 * 60_000).map((window) => window.id)).toEqual([])
  })

  it('forgets what does not read back', () => {
    remember({
      'model:a': { ...observation('model:a'), at: 'yesterday' },
      'model:b': { observation: { ...observation('model:x').observation }, at: NOW },
      'model:c': { ...observation('model:c'), observation: { windowId: 'model:c', group: 'x' } },
      'model:d': null,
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
  const USAGE = JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          { name: 'Pro', buckets: [{ id: 'pro-5h', name: '5-hour', remaining_fraction: 0.5 }] },
        ],
      },
    },
  })

  it('fails while the profile is not signed in', async () => {
    await expect(readAntigravityUsage(deps(), { now: () => NOW })).rejects.toThrow('not signed in')
  })

  it('answers the plan and standing quotas, with no process', async () => {
    signIn()
    remember(
      {
        'model:a': {
          observation: {
            windowId: 'model:a',
            label: 'Quota · A',
            group: 'other',
            status: 'limited',
            resetsAt: '2026-12-02T10:05:00Z',
          },
          at: NOW,
        },
      },
      'Google AI Pro',
    )
    const execFile = vi.fn<ExecFile>()
    expect(
      await readAntigravityUsage(deps(execFile), { now: () => NOW, sharesSignIn: () => false }),
    ).toEqual({
      outcome: 'ok',
      reading: {
        windows: [
          {
            id: 'model:a',
            label: 'Quota · A',
            group: 'other',
            usedPercent: 100,
            resetsAt: '2026-12-02T10:05:00Z',
            status: 'limited',
          },
        ],
        extraUsage: null,
        plan: 'Google AI Pro',
      },
    })
    expect(execFile).not.toHaveBeenCalled()
  })

  it('runs print mode: sessions keep their sign-in where print mode reads it', async () => {
    const { geminiDir } = antigravityProfilePaths(stateDir)
    expect(ANTIGRAVITY_APP_DATA_DIR).toBe('antigravity-cli')
    expect(printModeSharesSignIn(geminiDir)).toBe(true)
    signIn()
    const execFile = vi.fn<ExecFile>(async (_command, args) => ({
      stdout: args[0] === '--version' ? 'antigravity 1.5.21\n' : USAGE,
    }))
    // No injection: the real layout decides.
    const result = await readAntigravityUsage(deps(execFile), { now: () => NOW, env: {} })
    expect(result).toMatchObject({ outcome: 'ok', reading: { windows: [{ id: 'bucket:pro-5h' }] } })
    expect(execFile.mock.calls.map(([, args]) => args.join(' '))).toEqual([
      '--version',
      '-p /usage --output-format json',
    ])
    // Still off when the environment says so.
    execFile.mockClear()
    await readAntigravityUsage(deps(execFile), {
      now: () => NOW,
      env: { OPENMANAGER_ANTIGRAVITY_USAGE_READ: '0' },
    })
    expect(execFile).not.toHaveBeenCalled()
  })

  it('refuses a run that left a conversation behind, and stops asking after two', async () => {
    signIn()
    const { geminiDir } = antigravityProfilePaths(stateDir)
    const conversations = join(geminiDir, 'antigravity-cli', 'conversations')
    mkdirSync(conversations, { recursive: true })
    writeFileSync(join(conversations, 'existing.db'), '')
    let runs = 0
    const execFile = vi.fn<ExecFile>(async (_command, args) => {
      if (args[0] === '--version') return { stdout: 'antigravity 1.5.21\n' }
      runs += 1
      writeFileSync(join(conversations, `left-${runs}.db`), '')
      return { stdout: USAGE }
    })
    const read = () =>
      readAntigravityUsage(deps(execFile), { now: () => NOW, sharesSignIn: () => true, env: {} })
    await expect(read()).rejects.toThrow('left a conversation behind')
    await expect(read()).rejects.toThrow('left a conversation behind')
    // Refused from now on: what sessions said answers, with no process.
    execFile.mockClear()
    expect(await read()).toEqual({ outcome: 'ok', reading: { windows: [], extraUsage: null } })
    expect(execFile).not.toHaveBeenCalled()
  })

  it('forgives one stray conversation (a session opened meanwhile)', async () => {
    signIn()
    const conversations = join(
      antigravityProfilePaths(stateDir).geminiDir,
      'antigravity-cli',
      'conversations',
    )
    mkdirSync(conversations, { recursive: true })
    let runs = 0
    const execFile = vi.fn<ExecFile>(async (_command, args) => {
      if (args[0] === '--version') return { stdout: 'antigravity 1.5.21\n' }
      runs += 1
      if (runs === 1) writeFileSync(join(conversations, 'session.db'), '')
      return { stdout: USAGE }
    })
    const read = () =>
      readAntigravityUsage(deps(execFile), { now: () => NOW, sharesSignIn: () => true, env: {} })
    await expect(read()).rejects.toThrow()
    expect((await read()).outcome).toBe('ok')
    await expect(read()).resolves.toMatchObject({ outcome: 'ok' })
  })

  it('asks print mode, as the profile and nothing else, where it shares the sign-in', async () => {
    signIn()
    remember({}, 'Google AI Pro')
    const execFile = vi.fn<ExecFile>(async (_command, args) => ({
      stdout: args[0] === '--version' ? 'antigravity 1.5.21\n' : USAGE,
    }))
    const result = await readAntigravityUsage(deps(execFile), {
      now: () => NOW,
      sharesSignIn: () => true,
      platform: 'win32',
      env: { PATH: '/bin', HOME: '/home/me', USERPROFILE: 'C:\\Users\\me', GEMINI_API_KEY: 'k' },
    })
    expect(result).toMatchObject({
      outcome: 'ok',
      reading: { plan: 'Google AI Pro', windows: [{ id: 'bucket:pro-5h', usedPercent: 50 }] },
    })
    const usageCall = execFile.mock.calls.find(([, args]) => args[1] === '/usage')!
    const env = (usageCall[2] as unknown as { env: Record<string, string> }).env
    const { root, geminiDir } = antigravityProfilePaths(stateDir)
    expect(env.HOME).toBe(root)
    expect(env.USERPROFILE).toBe(root)
    expect(env.GEMINI_HOME).toBe(geminiDir)
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    expect(env.GEMINI_API_KEY).toBeUndefined()
  })

  it('leaves print mode alone when the environment turns it off', async () => {
    signIn()
    const execFile = vi.fn<ExecFile>()
    const result = await readAntigravityUsage(deps(execFile), {
      now: () => NOW,
      sharesSignIn: () => true,
      env: { OPENMANAGER_ANTIGRAVITY_USAGE_READ: '0' },
    })
    expect(result).toEqual({ outcome: 'ok', reading: { windows: [], extraUsage: null } })
    expect(execFile).not.toHaveBeenCalled()
  })

  it('falls back to what sessions said for a CLI too old to answer', async () => {
    signIn()
    const execFile = vi.fn<ExecFile>(async () => ({ stdout: 'antigravity 1.0.3\n' }))
    const result = await readAntigravityUsage(deps(execFile), {
      now: () => NOW,
      sharesSignIn: () => true,
      env: {},
    })
    expect(result).toEqual({ outcome: 'ok', reading: { windows: [], extraUsage: null } })
    expect(execFile).toHaveBeenCalledTimes(1)
  })
})
