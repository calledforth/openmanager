import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostLogEntry } from '../../host.js'
import { ANTIGRAVITY_ACP_AUTH_PREFIX } from './login-url.js'
import { windowsCommandLine } from '../../session/ChildProcessConnection.js'
import {
  INVALID_GRANT_OUTPUT,
  NO_CODE_OUTPUT,
  PROMPT_OUTPUT,
  RECORDED_AUTHORIZATION_URL,
  RECORDED_INITIALIZE_RESULT,
  RECORDED_STATE,
  RECORDED_TOKEN_FILE_NAME,
  SUCCESS_OUTPUT,
} from './login.fixtures.js'
import {
  AntigravityAuthController,
  AntigravityAuthError,
  antigravityLoginEnv,
  antigravitySpawnCommand,
  readAntigravitySignInStatus,
  sanitizeAntigravityDetail,
  type AntigravityAuthDeps,
  type AntigravityLogin,
  type AntigravityLoginSnapshot,
  type AntigravitySpawn,
} from './login.js'
import {
  ANTIGRAVITY_APP_DATA_DIR,
  antigravityEnvironment,
  antigravityIsolationVars,
  antigravityTokenPath,
} from './profile.js'

/** The CLI's app-data folder, as the provider names it (`profile.ts`). */
const APP_DATA = ANTIGRAVITY_APP_DATA_DIR

/** A child process in-process: what the CLI prints is scripted by the test,
 * what we write to its stdin is recorded. */
class FakeChild extends EventEmitter {
  pid: number | undefined = 4242
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly signals: NodeJS.Signals[] = []
  written = ''
  stdinEnded = false
  /** What a kill does; by default the child dies at once. */
  onKill: (signal: NodeJS.Signals) => void = (signal) => this.die(null, signal)

  constructor() {
    super()
    this.stdin.on('data', (chunk) => {
      this.written += String(chunk)
    })
    this.stdin.on('finish', () => {
      this.stdinEnded = true
    })
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal)
    this.onKill(signal)
    return true
  }

  print(text: string, stream: 'stdout' | 'stderr' = 'stdout'): void {
    this[stream].write(text)
  }

  die(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return
    this.exitCode = code
    this.signalCode = signal
    this.stdout.end()
    this.stderr.end()
    this.emit('exit', code, signal)
  }
}

type SpawnCall = {
  command: string
  args: readonly string[]
  options: Parameters<AntigravitySpawn>[2]
  child: FakeChild
}

let root: string
let geminiDir: string
let tempDir: string
let spawns: SpawnCall[]
let logs: HostLogEntry[]
let nextChild: (() => FakeChild) | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'om-agy-login-test-'))
  geminiDir = join(root, 'profile')
  tempDir = join(root, 'tmp')
  await mkdir(tempDir, { recursive: true })
  spawns = []
  logs = []
  nextChild = undefined
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function controller(deps: AntigravityAuthDeps = {}): AntigravityAuthController {
  return new AntigravityAuthController({
    spawn: (command, args, options) => {
      const child = nextChild ? nextChild() : new FakeChild()
      spawns.push({ command, args, options, child })
      return child
    },
    log: (entry) => logs.push(entry),
    platform: 'linux',
    tempDir,
    ...deps,
  })
}

function lastChild(): FakeChild {
  const call = spawns.at(-1)
  if (!call) throw new Error('nothing was spawned')
  return call.child
}

function untilPhase(
  login: AntigravityLogin,
  phase: AntigravityLoginSnapshot['phase'],
): Promise<AntigravityLoginSnapshot> {
  if (login.snapshot().phase === phase) return Promise.resolve(login.snapshot())
  return new Promise((resolve) => {
    const stop = login.subscribe((snapshot) => {
      if (snapshot.phase !== phase) return
      stop()
      resolve(snapshot)
    })
  })
}

async function storeToken(name = 'antigravity-oauth-token'): Promise<void> {
  await mkdir(join(geminiDir, APP_DATA), { recursive: true })
  await writeFile(join(geminiDir, APP_DATA, name), 'synthetic-token-fixture')
}

async function waitingLogin(auth = controller()) {
  const login = await auth.startLogin({ geminiDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
  const child = lastChild()
  // Chunked the way a pipe may deliver it.
  for (let index = 0; index < PROMPT_OUTPUT.length; index += 97) {
    child.print(PROMPT_OUTPUT.slice(index, index + 97))
  }
  const snapshot = await untilPhase(login, 'waiting_for_code')
  return { auth, login, child, snapshot }
}

describe('environment', () => {
  it('is the provider environment without a display, and points nothing at a browser', () => {
    const baseEnv = {
      PATH: '/bin',
      DISPLAY: ':0',
      wayland_display: 'wayland-0',
      GEMINI_API_KEY: 'k1',
      Google_Api_Key: 'k2',
      BROWSER: 'firefox',
    }
    const env = antigravityLoginEnv({ geminiDir: '/p', baseEnv })
    const provider = antigravityEnvironment(baseEnv, { geminiDir: '/p' })
    // Exactly what the sessions get, less the display, so the sign-in lands
    // where they look and is scrubbed the same way.
    const withoutDisplay = Object.fromEntries(
      Object.entries(provider).filter(
        ([key]) => !['DISPLAY', 'WAYLAND_DISPLAY'].includes(key.toUpperCase()),
      ),
    )
    expect(env).toEqual(withoutDisplay)
    for (const key of Object.keys(antigravityIsolationVars('/p'))) {
      expect(env[key], key).toBe(provider[key])
    }
    expect(env.PATH).toBe('/bin')
    expect(env.GEMINI_API_KEY).toBeUndefined()
    expect(env.Google_Api_Key).toBeUndefined()
    expect(env.BROWSER).toBeUndefined()
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })
})

describe('antigravitySpawnCommand', () => {
  it('spawns a native binary directly on every platform', () => {
    expect(antigravitySpawnCommand('C:\\Tools\\agy.exe', ['acp'], 'win32')).toEqual({
      command: 'C:\\Tools\\agy.exe',
      args: ['acp'],
      shell: false,
    })
    expect(antigravitySpawnCommand('/usr/bin/agy', ['acp'], 'linux').shell).toBe(false)
  })

  it('runs a .cmd shim through cmd.exe with the line sessions use', () => {
    const args = ['acp', '--gemini-dir', 'C:\\Users\\A & B\\profile']
    const spec = antigravitySpawnCommand('C:\\Program Files\\agy\\agy.cmd', args, 'win32', {})
    expect(spec).toEqual({
      command: windowsCommandLine('C:\\Program Files\\agy\\agy.cmd', args),
      args: [],
      shell: true,
    })
    // The profile path stays one argument, and `&` runs nothing.
    expect(spec.command).toContain('"C:\\Users\\A & B\\profile"')
  })

  it('finds agy on PATH the way the provider does, preferring agy.cmd to an npm shell shim', async () => {
    const bin = join(root, 'bin')
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'agy'), '#!/bin/sh\n')
    await writeFile(join(bin, 'agy.cmd'), '@echo off\r\n')
    const spec = antigravitySpawnCommand('agy', ['acp'], 'win32', {
      Path: bin,
      PATHEXT: '.EXE;.CMD',
    })
    expect(spec.shell).toBe(true)
    expect(spec.command).toBe(windowsCommandLine(join(bin, 'agy.cmd'), ['acp']))
    await writeFile(join(bin, 'agy.exe'), '')
    expect(
      antigravitySpawnCommand('agy', ['acp'], 'win32', { Path: bin, PATHEXT: '.EXE;.CMD' }),
    ).toEqual({ command: join(bin, 'agy.exe'), args: ['acp'], shell: false })
  })
})

describe('profile state', () => {
  it('counts a non-empty token file as signed in, where the provider keeps it', async () => {
    expect(await readAntigravitySignInStatus(geminiDir)).toEqual({ signedIn: false })
    await mkdir(join(geminiDir, APP_DATA), { recursive: true })
    await writeFile(antigravityTokenPath(geminiDir), '')
    expect(await readAntigravitySignInStatus(geminiDir)).toEqual({ signedIn: false })
    // The old T3 name is not a sign-in for this profile.
    await storeToken('acp_token.json')
    expect(await readAntigravitySignInStatus(geminiDir)).toEqual({ signedIn: false })
    await storeToken()
    const status = await readAntigravitySignInStatus(geminiDir)
    expect(status).toEqual({
      signedIn: true,
      tokenFile: 'antigravity-oauth-token',
      writtenAt: expect.any(Number),
    })
    // A rewrite (a new sign-in) moves the write time.
    const written = status.signedIn ? status.writtenAt : 0
    await utimes(antigravityTokenPath(geminiDir), new Date(), new Date(written + 5_000))
    const again = await readAntigravitySignInStatus(geminiDir)
    expect(again.signedIn && again.writtenAt).toBeGreaterThan(written + 4_000)
  })

  it('does not count a directory planted under the token name', async () => {
    await mkdir(join(geminiDir, APP_DATA, 'antigravity-oauth-token'), { recursive: true })
    expect(await readAntigravitySignInStatus(geminiDir)).toEqual({ signedIn: false })
  })
})

describe('sign-in', () => {
  it('spawns --login for the profile in a throwaway directory with the isolation env', async () => {
    const auth = controller()
    const login = await auth.startLogin({
      geminiDir,
      binaryPath: '/opt/agy/agy',
      baseEnv: { DISPLAY: ':0', GEMINI_API_KEY: 'k', PATH: '/bin' },
    })
    const [call] = spawns
    expect(call!.command).toBe('/opt/agy/agy')
    expect(call!.args).toEqual([
      'acp',
      '--gemini-dir',
      geminiDir,
      '--app-data-dir',
      APP_DATA,
      '--login',
    ])
    expect(call!.options.shell).toBe(false)
    expect(call!.options.cwd.startsWith(join(tempDir, 'openmanager-antigravity-login-'))).toBe(true)
    expect(existsSync(call!.options.cwd)).toBe(true)
    expect(call!.options.env).toMatchObject({
      PATH: '/bin',
      GEMINI_HOME: geminiDir,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
    })
    expect(call!.options.env.DISPLAY).toBeUndefined()
    expect(call!.options.env.GEMINI_API_KEY).toBeUndefined()
    expect(call!.options.env.BROWSER).toBeUndefined()
    expect(login.snapshot()).toMatchObject({ phase: 'starting', authorizationUrl: null })
    await login.cancel()
    expect(existsSync(call!.options.cwd)).toBe(false)
  })

  it('signs in: link, code, exit 0 with a stored token', async () => {
    const { auth, login, child, snapshot } = await waitingLogin()
    expect(snapshot).toMatchObject({
      phase: 'waiting_for_code',
      authorizationUrl: RECORDED_AUTHORIZATION_URL,
      redirectKind: 'code',
    })
    expect(snapshot.deadline).not.toBeNull()

    login.submitCode('  4/0Ab-synthetic-code  ')
    expect(child.written).toBe('4/0Ab-synthetic-code\n')
    await vi.waitFor(() => expect(child.stdinEnded).toBe(true))
    expect(login.snapshot()).toMatchObject({ phase: 'verifying', authorizationUrl: null })

    await storeToken()
    child.print(SUCCESS_OUTPUT)
    child.die(0)
    const result = await login.result
    expect(result).toEqual({
      outcome: 'signed_in',
      tokenFile: 'antigravity-oauth-token',
      message: 'Signed in with Google.',
    })
    expect(login.snapshot()).toMatchObject({ phase: 'signed_in', result, deadline: null })
    expect(child.signals).toEqual([])
    expect(auth.activeLogin(geminiDir)).toBeUndefined()
    expect(await readdir(tempDir)).toEqual([])
  })

  it('accepts the page URL for this sign-in and refuses other input without ending the flow', async () => {
    const { login, child } = await waitingLogin()
    const page = `https://antigravity.google/oauth-callback?state=${RECORDED_STATE}&code=4%2F0Ab`
    for (const bad of ['two words', page.replace(RECORDED_STATE, 'stale-state'), '']) {
      expect(() => login.submitCode(bad)).toThrow(expect.objectContaining({ code: 'invalid_code' }))
    }
    expect(child.written).toBe('')
    expect(login.snapshot().phase).toBe('waiting_for_code')
    // Checking sends nothing, and refuses what submitting would.
    expect(() => login.checkCode('two words')).toThrow(
      expect.objectContaining({ code: 'invalid_code' }),
    )
    login.checkCode(page)
    expect(child.written).toBe('')
    login.submitCode(page)
    expect(child.written).toBe(`${page}\n`)
    expect(() => login.submitCode('4/0Ab-again')).toThrow(
      expect.objectContaining({ code: 'already_submitted' }),
    )
    await login.cancel()
  })

  it('refuses a code before the link exists, and after the flow ended', async () => {
    const auth = controller()
    const login = await auth.startLogin({ geminiDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    expect(() => login.submitCode('4/0Ab')).toThrow(
      expect.objectContaining({ code: 'not_waiting' }),
    )
    await login.cancel()
    expect(() => login.submitCode('4/0Ab')).toThrow(expect.objectContaining({ code: 'not_active' }))
  })

  it('reports a code Google refused, with a sanitized detail', async () => {
    const { login, child } = await waitingLogin()
    login.submitCode('4/0Ab-synthetic-code')
    child.print(INVALID_GRANT_OUTPUT)
    child.die(1)
    const result = await login.result
    expect(result).toMatchObject({ outcome: 'failed', reason: 'rejected_code' })
    if (result.outcome !== 'failed') throw new Error('unreachable')
    expect(result.detail).toBe(
      'couldn\'t log in: token exchange failed: oauth2: "invalid_grant" "Bad Request"',
    )
  })

  it('keeps the first result when a listener cancels from inside the final update', async () => {
    const { login, child } = await waitingLogin()
    const cancels: Array<Promise<unknown>> = []
    login.subscribe((snapshot) => {
      if (snapshot.phase === 'failed') cancels.push(login.cancel())
    })
    login.submitCode('4/0Ab-synthetic-code')
    child.print(INVALID_GRANT_OUTPUT)
    child.die(1)
    const result = await login.result
    expect(result).toMatchObject({ outcome: 'failed', reason: 'rejected_code' })
    expect(cancels).toHaveLength(1)
    await expect(cancels[0]).resolves.toBe(result)
    expect(login.snapshot()).toMatchObject({ phase: 'failed', result })
  })

  it('treats the CLI reading EOF without a code as a cancellation', async () => {
    const { login, child } = await waitingLogin()
    child.print(NO_CODE_OUTPUT)
    child.die(1)
    expect(await login.result).toMatchObject({ outcome: 'cancelled' })
  })

  it('fails when exit 0 leaves no token in the profile', async () => {
    const { login, child } = await waitingLogin()
    login.submitCode('4/0Ab')
    child.print(SUCCESS_OUTPUT)
    child.die(0)
    expect(await login.result).toMatchObject({ outcome: 'failed', reason: 'no_token' })
  })

  it('cancel stops the process, clears the link and releases the profile', async () => {
    const { auth, login, child } = await waitingLogin()
    const seen: AntigravityLoginSnapshot[] = []
    login.subscribe((snapshot) => seen.push(snapshot))
    const result = await login.cancel()
    expect(result).toEqual({ outcome: 'cancelled', message: 'Google sign-in was cancelled.' })
    expect(child.signals).toEqual(['SIGTERM'])
    expect(seen.at(-1)).toMatchObject({ phase: 'cancelled', authorizationUrl: null })
    expect(await login.cancel()).toBe(result)
    expect(auth.activeLogin(geminiDir)).toBeUndefined()
    // A new sign-in may start at once.
    const again = await auth.startLogin({ geminiDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    await again.cancel()
  })

  it('escalates to SIGKILL when the CLI ignores SIGTERM', async () => {
    nextChild = () => {
      const child = new FakeChild()
      child.onKill = (signal) => {
        if (signal === 'SIGKILL') child.die(null, 'SIGKILL')
      }
      return child
    }
    const auth = controller({ timeouts: { terminateGraceMs: 20 } })
    const login = await auth.startLogin({ geminiDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    await login.cancel()
    expect(lastChild().signals).toEqual(['SIGTERM', 'SIGKILL'])
  })

  it('kills the whole process tree on Windows before signalling', async () => {
    const killTree = vi.fn(async () => {
      lastChild().die(1)
      return true
    })
    const auth = controller({ platform: 'win32', killTree })
    const login = await auth.startLogin({ geminiDir, binaryPath: 'C:\\agy\\agy.exe', baseEnv: {} })
    await login.cancel()
    expect(killTree).toHaveBeenCalledWith(4242)
    expect(lastChild().signals).toEqual([])
  })

  it('allows one operation per profile, whatever the spelling', async () => {
    const auth = controller()
    const login = await auth.startLogin({ geminiDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    for (const spelling of [geminiDir, `${geminiDir}/`, join(geminiDir, '..', 'profile')]) {
      await expect(
        auth.startLogin({ geminiDir: spelling, binaryPath: '/opt/agy/agy', baseEnv: {} }),
      ).rejects.toMatchObject({ code: 'busy' })
    }
    await expect(auth.signOut({ geminiDir })).resolves.toBeDefined()
    expect(await login.result).toMatchObject({ outcome: 'cancelled' })
    const other = await auth.startLogin({
      geminiDir: join(root, 'other-profile'),
      binaryPath: '/opt/agy/agy',
      baseEnv: {},
    })
    await other.cancel()
  })

  it('serializes two concurrent starts', async () => {
    const auth = controller()
    const results = await Promise.allSettled([
      auth.startLogin({ geminiDir, binaryPath: '/opt/agy/agy', baseEnv: {} }),
      auth.startLogin({ geminiDir, binaryPath: '/opt/agy/agy', baseEnv: {} }),
    ])
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(spawns).toHaveLength(1)
    await auth.dispose()
  })

  it('treats a profile on Windows case-insensitively', async () => {
    const auth = controller({ platform: 'win32', killTree: async () => true })
    await auth.startLogin({ geminiDir, binaryPath: 'agy.exe', baseEnv: {} })
    await expect(
      auth.startLogin({ geminiDir: geminiDir.toUpperCase(), binaryPath: 'agy.exe', baseEnv: {} }),
    ).rejects.toMatchObject({ code: 'busy' })
    lastChild().die(1)
    await auth.dispose()
  })

  it('prepares the profile while holding it, and releases it when that fails', async () => {
    const auth = controller()
    const order: string[] = []
    const login = await auth.startLogin({
      geminiDir,
      binaryPath: '/opt/agy/agy',
      baseEnv: {},
      prepare: async () => {
        order.push('prepare')
        await expect(
          auth.startLogin({ geminiDir, binaryPath: '/opt/agy/agy', baseEnv: {} }),
        ).rejects.toMatchObject({ code: 'busy' })
      },
    })
    order.push(`spawned ${spawns.length}`)
    expect(order).toEqual(['prepare', 'spawned 1'])
    await login.cancel()

    await expect(
      auth.startLogin({
        geminiDir,
        binaryPath: '/opt/agy/agy',
        baseEnv: {},
        prepare: async () => {
          throw new Error('disk full')
        },
      }),
    ).rejects.toMatchObject({ code: 'setup_failed' })
    expect(spawns).toHaveLength(1)
    const again = await auth.startLogin({ geminiDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    await again.cancel()
  })
})

describe('sign-in links', () => {
  it('never surfaces an invalid link from the prompt, and fails the flow', async () => {
    const auth = controller()
    const login = await auth.startLogin({ geminiDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    const seen: AntigravityLoginSnapshot[] = []
    login.subscribe((snapshot) => seen.push(snapshot))
    const evil = RECORDED_AUTHORIZATION_URL.replace(
      'antigravity.google%2Foauth-callback',
      'evil.example%2Fsteal',
    )
    lastChild().print(PROMPT_OUTPUT.replace(RECORDED_AUTHORIZATION_URL, evil))
    expect(await login.result).toMatchObject({ outcome: 'failed', reason: 'invalid_link' })
    expect(seen.every((snapshot) => snapshot.authorizationUrl === null)).toBe(true)
    expect(JSON.stringify(logs)).not.toContain('evil.example')
  })

  it('does not take a link from stderr, where the CLI logs', async () => {
    const auth = controller()
    const login = await auth.startLogin({ geminiDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    lastChild().print(PROMPT_OUTPUT, 'stderr')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(login.snapshot()).toMatchObject({ phase: 'starting', authorizationUrl: null })
    lastChild().print(PROMPT_OUTPUT)
    expect((await untilPhase(login, 'waiting_for_code')).authorizationUrl).toBe(
      RECORDED_AUTHORIZATION_URL,
    )
    // The same link again is harmless.
    lastChild().print(PROMPT_OUTPUT)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(login.snapshot().phase).toBe('waiting_for_code')
    await login.cancel()
  })

  it('takes a loopback link from the ACP prefix and matches the pasted redirect to it', async () => {
    const loopback =
      'https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=loop-state'
    const auth = controller()
    const login = await auth.startLogin({ geminiDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    lastChild().print(`${ANTIGRAVITY_ACP_AUTH_PREFIX}${loopback}\n`)
    const snapshot = await untilPhase(login, 'waiting_for_code')
    expect(snapshot).toMatchObject({ authorizationUrl: loopback, redirectKind: 'loopback' })
    expect(() => login.submitCode('http://127.0.0.1:51234/?state=other&code=c')).toThrow(
      expect.objectContaining({ code: 'invalid_code' }),
    )
    login.submitCode('http://127.0.0.1:51234/?state=loop-state&code=c')
    expect(lastChild().written).toBe('http://127.0.0.1:51234/?state=loop-state&code=c\n')
    await login.cancel()
  })

  it('fails when the CLI starts a second, different sign-in', async () => {
    const { login, child } = await waitingLogin()
    child.print(`  ${RECORDED_AUTHORIZATION_URL.replace(RECORDED_STATE, 'second-state')}\n`)
    expect(await login.result).toMatchObject({ outcome: 'failed', reason: 'multiple_links' })
  })
})

describe('process failures and timeouts', () => {
  it('reports a binary that cannot be spawned', async () => {
    nextChild = () => {
      const child = new FakeChild()
      child.pid = undefined
      setImmediate(() =>
        child.emit('error', Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' })),
      )
      return child
    }
    const login = await controller().startLogin({ geminiDir, binaryPath: 'agy', baseEnv: {} })
    expect(await login.result).toMatchObject({
      outcome: 'failed',
      reason: 'spawn_failed',
      message: expect.stringContaining('ENOENT'),
    })
  })

  it('reports a spawn that throws', async () => {
    const auth = controller({
      spawn: () => {
        throw Object.assign(new Error('bad'), { code: 'EINVAL' })
      },
    })
    const login = await auth.startLogin({ geminiDir, binaryPath: 'agy', baseEnv: {} })
    expect(await login.result).toMatchObject({ outcome: 'failed', reason: 'spawn_failed' })
    expect(auth.activeLogin(geminiDir)).toBeUndefined()
    expect(await readdir(tempDir)).toEqual([])
  })

  it('fails, and frees the profile, when the command line cannot be built', async () => {
    // cmd.exe cannot be handed a `"`; a profile path holding one is refused
    // while the command is built, before anything is spawned.
    const odd = join(root, 'pro"file')
    const auth = controller({ platform: 'win32', killTree: async () => true })
    const login = await auth.startLogin({
      geminiDir: odd,
      binaryPath: 'C:\\agy\\agy.cmd',
      baseEnv: {},
    })
    expect(await login.result).toMatchObject({ outcome: 'failed', reason: 'spawn_failed' })
    expect(spawns).toHaveLength(0)
    expect(auth.activeLogin(odd)).toBeUndefined()
    expect(await readdir(tempDir)).toEqual([])
  })

  it('reports an exit before any link', async () => {
    const login = await controller().startLogin({ geminiDir, binaryPath: 'agy', baseEnv: {} })
    lastChild().print('panic: something\n', 'stderr')
    lastChild().die(2)
    expect(await login.result).toMatchObject({
      outcome: 'failed',
      reason: 'exited_before_link',
      message: expect.stringContaining('exit code 2'),
    })
  })

  it('reports a crash after the link', async () => {
    const { login, child } = await waitingLogin()
    child.die(null, 'SIGSEGV')
    expect(await login.result).toMatchObject({
      outcome: 'failed',
      reason: 'exited',
      message: expect.stringContaining('signal SIGSEGV'),
    })
  })

  it('times out waiting for the link', async () => {
    const auth = controller({ timeouts: { startupMs: 30 } })
    const login = await auth.startLogin({ geminiDir, binaryPath: 'agy', baseEnv: {} })
    expect(await login.result).toMatchObject({ outcome: 'timeout', stage: 'startup' })
    expect(lastChild().signals).toEqual(['SIGTERM'])
  })

  it('times out waiting for the code', async () => {
    const { login, child } = await waitingLogin(controller({ timeouts: { codeMs: 30 } }))
    expect(await login.result).toMatchObject({ outcome: 'timeout', stage: 'code' })
    expect(child.signals).toEqual(['SIGTERM'])
  })

  it('times out waiting for Google after the code', async () => {
    const { login, child } = await waitingLogin(controller({ timeouts: { exchangeMs: 30 } }))
    login.submitCode('4/0Ab')
    expect(await login.result).toMatchObject({ outcome: 'timeout', stage: 'exchange' })
    expect(child.signals).toEqual(['SIGTERM'])
  })

  it('never logs the link, the state or the code', async () => {
    const { login, child } = await waitingLogin()
    login.submitCode('4/0Ab-very-secret-code')
    child.print(`couldn't log in: oauth2: bad code 4/0Ab-very-secret-code\n`)
    child.die(1)
    const result = await login.result
    const everything = JSON.stringify({ logs, result })
    expect(everything).not.toContain('very-secret')
    expect(everything).not.toContain(RECORDED_STATE)
    expect(everything).not.toContain('accounts.google.com')
  })
})

describe('sanitizeAntigravityDetail', () => {
  it('removes codes, tokens and URL queries', () => {
    expect(
      sanitizeAntigravityDetail(
        'failed for 4/0AbCd and ya29.a0Af-x and 1//0gRefresh at https://oauth2.googleapis.com/token?code=4%2F0Ab&x=1 Bearer abc',
        ['my-pasted-value'],
      ),
    ).toBe(
      'failed for [redacted] and [redacted] and [redacted] at https://oauth2.googleapis.com/token Bearer [redacted]',
    )
    expect(sanitizeAntigravityDetail('echo my-pasted-value', ['my-pasted-value'])).toBe(
      'echo [redacted]',
    )
    expect(sanitizeAntigravityDetail('x'.repeat(500))).toHaveLength(300)
  })
})

/** Answer ACP requests the way 1.5.21 does: `initialize` with the recorded
 * capabilities, `logout` with `{}` after removing the token file. */
function acpAgent(options: { logout?: boolean; onLogout?: () => Promise<void> } = {}) {
  const methods: string[] = []
  nextChild = () => {
    const child = new FakeChild()
    let buffer = ''
    child.stdin.on('data', (chunk) => {
      buffer += String(chunk)
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        const message = JSON.parse(line) as { id: number; method: string }
        methods.push(message.method)
        void (async () => {
          let result: unknown = {}
          if (message.method === 'initialize') {
            result =
              options.logout === false
                ? { ...RECORDED_INITIALIZE_RESULT, agentCapabilities: { loadSession: true } }
                : RECORDED_INITIALIZE_RESULT
          } else if (message.method === 'logout') {
            await options.onLogout?.()
          }
          child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`)
        })()
      }
    })
    return child
  }
  return methods
}

describe('sign-out', () => {
  it('runs the CLI logout over ACP for the profile', async () => {
    await storeToken()
    const methods = acpAgent({
      onLogout: () => rm(antigravityTokenPath(geminiDir), { force: true }),
    })
    const auth = controller()
    const result = await auth.signOut({ geminiDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    expect(result).toEqual({ via: 'acp', removed: [] })
    expect(methods).toEqual(['initialize', 'logout'])
    expect(spawns[0]!.args).toEqual(['acp', '--gemini-dir', geminiDir, '--app-data-dir', APP_DATA])
    expect(spawns[0]!.options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    expect(spawns[0]!.child.signals).toEqual(['SIGTERM'])
    expect(await readAntigravitySignInStatus(geminiDir)).toEqual({ signedIn: false })
    expect(await readdir(tempDir)).toEqual([])
  })

  it('removes what the ACP logout left behind', async () => {
    await storeToken()
    acpAgent()
    const result = await controller().signOut({ geminiDir, binaryPath: 'agy', baseEnv: {} })
    expect(result).toEqual({ via: 'acp', removed: [`${APP_DATA}/${RECORDED_TOKEN_FILE_NAME}`] })
  })

  it('falls back to removing the files when the runtime cannot log out over ACP', async () => {
    await storeToken()
    await mkdir(join(geminiDir, APP_DATA, 'cache'), { recursive: true })
    await writeFile(join(geminiDir, APP_DATA, 'cache', 'acp-auth-state.json'), '{}')
    await writeFile(join(geminiDir, APP_DATA, 'settings.json'), '{}')
    const methods = acpAgent({ logout: false })
    const result = await controller().signOut({ geminiDir, binaryPath: 'agy', baseEnv: {} })
    expect(methods).toEqual(['initialize'])
    expect(result).toMatchObject({
      via: 'files',
      removed: [`${APP_DATA}/antigravity-oauth-token`, `${APP_DATA}/cache/acp-auth-state.json`],
      acpError: expect.stringContaining('does not support sign-out'),
    })
    // Only the sign-in goes; the profile's other state stays.
    expect(existsSync(join(geminiDir, APP_DATA, 'settings.json'))).toBe(true)
  })

  it('falls back when the ACP process dies or hangs', async () => {
    await storeToken()
    nextChild = () => {
      const child = new FakeChild()
      setImmediate(() => child.die(3))
      return child
    }
    const died = await controller().signOut({ geminiDir, binaryPath: 'agy', baseEnv: {} })
    expect(died).toMatchObject({ via: 'files', acpError: expect.stringContaining('code 3') })

    await storeToken()
    nextChild = () => new FakeChild()
    const hung = await controller({ timeouts: { signOutMs: 30 } }).signOut({
      geminiDir,
      binaryPath: 'agy',
      baseEnv: {},
    })
    expect(hung).toMatchObject({ via: 'files', acpError: 'Antigravity sign-out timed out.' })
    expect(await readAntigravitySignInStatus(geminiDir)).toEqual({ signedIn: false })
  })

  it('removes the files directly without a binary, and never spawns', async () => {
    await storeToken()
    const result = await controller().signOut({ geminiDir })
    expect(result).toMatchObject({
      via: 'files',
      removed: [`${APP_DATA}/antigravity-oauth-token`],
    })
    expect(spawns).toHaveLength(0)
  })

  it('fails loudly when the sign-in is still stored afterwards', async () => {
    await storeToken()
    const auth = controller({
      removeFile: async () => {
        throw Object.assign(new Error('locked'), { code: 'EBUSY' })
      },
    })
    await expect(auth.signOut({ geminiDir })).rejects.toMatchObject({ code: 'sign_out_failed' })
    expect(logs).toContainEqual(
      expect.objectContaining({
        message: 'Could not remove an Antigravity sign-in file',
        data: { file: `${APP_DATA}/antigravity-oauth-token`, error: 'EBUSY' },
      }),
    )
    // The profile is free again for the retry.
    await storeToken()
    await expect(controller().signOut({ geminiDir })).resolves.toMatchObject({ via: 'files' })
  })

  it('does not delete a directory planted under the token name', async () => {
    await mkdir(join(antigravityTokenPath(geminiDir), 'keep'), { recursive: true })
    await expect(controller().signOut({ geminiDir })).resolves.toMatchObject({ via: 'files' })
    expect(existsSync(join(antigravityTokenPath(geminiDir), 'keep'))).toBe(true)
  })

  it('refuses a second sign-out while one runs', async () => {
    nextChild = () => new FakeChild()
    const auth = controller({ timeouts: { signOutMs: 50 } })
    const first = auth.signOut({ geminiDir, binaryPath: 'agy', baseEnv: {} })
    await expect(auth.signOut({ geminiDir })).rejects.toBeInstanceOf(AntigravityAuthError)
    await expect(
      auth.startLogin({ geminiDir, binaryPath: 'agy', baseEnv: {} }),
    ).rejects.toMatchObject({ code: 'busy' })
    await first
  })
})
