import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostLogEntry } from '../../host.js'
import {
  ANTIGRAVITY_ACP_AUTH_PREFIX,
  ANTIGRAVITY_BROWSER_MARKER,
  findAntigravityUrlCandidate,
  validateAntigravityUrlCandidate,
} from './antigravity-login-url.js'
import {
  INVALID_GRANT_OUTPUT,
  NO_CODE_OUTPUT,
  PROMPT_OUTPUT,
  RECORDED_AUTHORIZATION_URL,
  RECORDED_INITIALIZE_RESULT,
  RECORDED_STATE,
  RECORDED_TOKEN_FILE,
  SUCCESS_OUTPUT,
} from './antigravity-login.fixtures.js'
import {
  AntigravityAuthController,
  AntigravityAuthError,
  antigravityBrowserHelperCommand,
  antigravityIsolationEnv,
  antigravityLoginEnv,
  antigravitySpawnCommand,
  readAntigravitySignInStatus,
  sanitizeAntigravityDetail,
  writeAntigravityAuthMethod,
  type AntigravityAuthDeps,
  type AntigravityLogin,
  type AntigravityLoginSnapshot,
  type AntigravitySpawn,
} from './antigravity-login.js'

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
let profileDir: string
let tempDir: string
let spawns: SpawnCall[]
let logs: HostLogEntry[]
let nextChild: (() => FakeChild) | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'om-agy-login-test-'))
  profileDir = join(root, 'profile')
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
    helperRuntimePath: '/usr/bin/node',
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
  await mkdir(join(profileDir, 'antigravity-acp'), { recursive: true })
  await writeFile(join(profileDir, 'antigravity-acp', name), 'synthetic-token-fixture')
}

async function waitingLogin(auth = controller()) {
  const login = await auth.startLogin({ profileDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
  const child = lastChild()
  // Chunked the way a pipe may deliver it.
  for (let index = 0; index < PROMPT_OUTPUT.length; index += 97) {
    child.print(PROMPT_OUTPUT.slice(index, index + 97))
  }
  const snapshot = await untilPhase(login, 'waiting_for_code')
  return { auth, login, child, snapshot }
}

describe('environment', () => {
  it('isolates the profile and drops inherited Google credentials case-insensitively', () => {
    const env = antigravityIsolationEnv({
      profileDir: '/p',
      baseEnv: {
        PATH: '/bin',
        GEMINI_API_KEY: 'k1',
        Google_Api_Key: 'k2',
        GOOGLE_APPLICATION_CREDENTIALS: '/adc.json',
        GEMINI_HOME: '/elsewhere',
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '',
        BROWSER: 'firefox',
        UNDEFINED_ONE: undefined,
      },
    })
    expect(env).toEqual({
      PATH: '/bin',
      SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
      GEMINI_HOME: '/p',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      AGY_ACP_FORCE_FILE_STORAGE: '1',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    })
  })

  it('keeps a real SSH_CONNECTION', () => {
    const env = antigravityIsolationEnv({
      profileDir: '/p',
      baseEnv: { SSH_CONNECTION: '10.0.0.2 5000 10.0.0.1 22' },
    })
    expect(env.SSH_CONNECTION).toBe('10.0.0.2 5000 10.0.0.1 22')
  })

  it('gives the sign-in child no display, the BROWSER helper, and Node mode', () => {
    const env = antigravityLoginEnv({
      profileDir: '/p',
      baseEnv: { DISPLAY: ':0', wayland_display: 'wayland-0', ELECTRON_RUN_AS_NODE: '0' },
      browserCommand: "'node' '-e' 'x' '--' '%s'",
    })
    expect(env.DISPLAY).toBeUndefined()
    expect(env.wayland_display).toBeUndefined()
    expect(env.BROWSER).toBe("'node' '-e' 'x' '--' '%s'")
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(env.PYTHONUNBUFFERED).toBe('1')
  })
})

describe('BROWSER helper', () => {
  it('quotes the runtime and uses forward slashes on Windows', () => {
    expect(
      antigravityBrowserHelperCommand({ runtimePath: "/opt/it's/node", platform: 'linux' }),
    ).toMatch(/^'\/opt\/it'"'"'s\/node' '-e' '.+' '--' '%s'$/)
    const windows = antigravityBrowserHelperCommand({
      runtimePath: 'C:\\Program Files\\nodejs\\node.exe',
      platform: 'win32',
    })
    expect(windows).toMatch(/^'C:\/Program Files\/nodejs\/node\.exe' /)
  })

  it('refuses paths Python would split or substitute into', () => {
    for (const [runtimePath, platform] of [
      ['/opt/a:b/node', 'linux'],
      ['C:\\a;b\\node.exe', 'win32'],
      ['/opt/%s/node', 'darwin'],
      ['/opt/a\nb/node', 'linux'],
    ] as const) {
      expect(antigravityBrowserHelperCommand({ runtimePath, platform })).toBeUndefined()
    }
  })

  it.skipIf(process.platform === 'win32')(
    'prints the marker and the URL to stderr when a shell runs it',
    () => {
      const command = antigravityBrowserHelperCommand({
        runtimePath: process.execPath,
        platform: process.platform,
      })!
      // How a BROWSER consumer runs it: `%s` replaced by the quoted URL.
      const line = command.replace("'%s'", `'${RECORDED_AUTHORIZATION_URL}'`)
      const result = spawnSync('/bin/sh', ['-c', line], {
        encoding: 'utf8',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      })
      expect(result.status).toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe(
        `${ANTIGRAVITY_BROWSER_MARKER}${JSON.stringify(RECORDED_AUTHORIZATION_URL)}\n`,
      )
      const candidate = findAntigravityUrlCandidate(result.stderr.trimEnd(), 'stderr')
      expect(validateAntigravityUrlCandidate(candidate!)?.state).toBe(RECORDED_STATE)
    },
  )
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

  it('escapes a .cmd shim and every argument for cmd.exe', () => {
    const spec = antigravitySpawnCommand(
      'C:\\Program Files\\agy\\agy.cmd',
      ['acp', '--gemini-dir', 'C:\\Users\\A & B\\profile'],
      'win32',
    )
    expect(spec.shell).toBe(true)
    expect(spec.args).toEqual([])
    expect(spec.command).toBe(
      'C:\\Program^ Files\\agy\\agy.cmd ^^^"acp^^^" ^^^"--gemini-dir^^^" ^^^"C:\\Users\\A^^^ ^^^&^^^ B\\profile^^^"',
    )
  })
})

describe('profile state', () => {
  it('counts a non-empty token file as signed in, under either name', async () => {
    expect(await readAntigravitySignInStatus(profileDir)).toEqual({ signedIn: false })
    await mkdir(join(profileDir, 'antigravity-acp'), { recursive: true })
    await writeFile(join(profileDir, 'antigravity-acp', 'antigravity-oauth-token'), '')
    expect(await readAntigravitySignInStatus(profileDir)).toEqual({ signedIn: false })
    await storeToken('acp_token.json')
    expect(await readAntigravitySignInStatus(profileDir)).toEqual({
      signedIn: true,
      tokenFile: 'acp_token.json',
    })
    await storeToken()
    expect(await readAntigravitySignInStatus(profileDir)).toEqual({
      signedIn: true,
      tokenFile: 'antigravity-oauth-token',
    })
  })

  it('does not count a directory planted under the token name', async () => {
    await mkdir(join(profileDir, 'antigravity-acp', 'antigravity-oauth-token'), { recursive: true })
    expect(await readAntigravitySignInStatus(profileDir)).toEqual({ signedIn: false })
  })

  it('merges the method into settings.json without dropping other keys', async () => {
    const file = join(profileDir, 'antigravity-acp', 'settings.json')
    await mkdir(join(profileDir, 'antigravity-acp'), { recursive: true })
    await writeFile(file, JSON.stringify({ theme: 'dark', auth: { type: 'gemini-api-key', x: 1 } }))
    await writeAntigravityAuthMethod(profileDir, 'oauth-business', {
      project: 'proj',
      location: 'us-central1',
    })
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      theme: 'dark',
      auth: { type: 'oauth-business', x: 1 },
      gcp: { project: 'proj', location: 'us-central1' },
    })
    await writeFile(file, 'not json')
    await writeAntigravityAuthMethod(profileDir, 'oauth-personal')
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ auth: { type: 'oauth-personal' } })
    expect((await readdir(join(profileDir, 'antigravity-acp'))).sort()).toEqual(['settings.json'])
  })
})

describe('sign-in', () => {
  it('spawns --login for the profile in a throwaway directory with the isolation env', async () => {
    const auth = controller()
    const login = await auth.startLogin({
      profileDir,
      binaryPath: '/opt/agy/agy',
      baseEnv: { DISPLAY: ':0', GEMINI_API_KEY: 'k', PATH: '/bin' },
    })
    const [call] = spawns
    expect(call!.command).toBe('/opt/agy/agy')
    expect(call!.args).toEqual([
      'acp',
      '--gemini-dir',
      profileDir,
      '--app-data-dir',
      'antigravity-acp',
      '--login',
    ])
    expect(call!.options.shell).toBe(false)
    expect(call!.options.cwd.startsWith(join(tempDir, 'openmanager-antigravity-login-'))).toBe(true)
    expect(existsSync(call!.options.cwd)).toBe(true)
    expect(call!.options.env).toMatchObject({
      PATH: '/bin',
      GEMINI_HOME: profileDir,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
    })
    expect(call!.options.env.DISPLAY).toBeUndefined()
    expect(call!.options.env.GEMINI_API_KEY).toBeUndefined()
    expect(call!.options.env.BROWSER).toContain(ANTIGRAVITY_BROWSER_MARKER)
    const settings = JSON.parse(
      await readFile(join(profileDir, 'antigravity-acp', 'settings.json'), 'utf8'),
    )
    expect(settings).toEqual({ auth: { type: 'oauth-personal' } })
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
      method: 'oauth-personal',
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
    expect(auth.activeLogin(profileDir)).toBeUndefined()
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
    login.submitCode(page)
    expect(child.written).toBe(`${page}\n`)
    expect(() => login.submitCode('4/0Ab-again')).toThrow(
      expect.objectContaining({ code: 'already_submitted' }),
    )
    await login.cancel()
  })

  it('refuses a code before the link exists, and after the flow ended', async () => {
    const auth = controller()
    const login = await auth.startLogin({ profileDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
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
    expect(auth.activeLogin(profileDir)).toBeUndefined()
    // A new sign-in may start at once.
    const again = await auth.startLogin({ profileDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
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
    const login = await auth.startLogin({ profileDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    await login.cancel()
    expect(lastChild().signals).toEqual(['SIGTERM', 'SIGKILL'])
  })

  it('kills the whole process tree on Windows before signalling', async () => {
    const killTree = vi.fn(async () => {
      lastChild().die(1)
      return true
    })
    const auth = controller({ platform: 'win32', killTree })
    const login = await auth.startLogin({ profileDir, binaryPath: 'C:\\agy\\agy.exe', baseEnv: {} })
    await login.cancel()
    expect(killTree).toHaveBeenCalledWith(4242)
    expect(lastChild().signals).toEqual([])
  })

  it('allows one operation per profile, whatever the spelling', async () => {
    const auth = controller()
    const login = await auth.startLogin({ profileDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    for (const spelling of [profileDir, `${profileDir}/`, join(profileDir, '..', 'profile')]) {
      await expect(
        auth.startLogin({ profileDir: spelling, binaryPath: '/opt/agy/agy', baseEnv: {} }),
      ).rejects.toMatchObject({ code: 'busy' })
    }
    await expect(auth.signOut({ profileDir })).resolves.toBeDefined()
    expect(await login.result).toMatchObject({ outcome: 'cancelled' })
    const other = await auth.startLogin({
      profileDir: join(root, 'other-profile'),
      binaryPath: '/opt/agy/agy',
      baseEnv: {},
    })
    await other.cancel()
  })

  it('serializes two concurrent starts', async () => {
    const auth = controller()
    const results = await Promise.allSettled([
      auth.startLogin({ profileDir, binaryPath: '/opt/agy/agy', baseEnv: {} }),
      auth.startLogin({ profileDir, binaryPath: '/opt/agy/agy', baseEnv: {} }),
    ])
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(spawns).toHaveLength(1)
    await auth.dispose()
  })

  it('treats a profile on Windows case-insensitively', async () => {
    const auth = controller({ platform: 'win32', killTree: async () => true })
    await auth.startLogin({ profileDir, binaryPath: 'agy.exe', baseEnv: {} })
    await expect(
      auth.startLogin({ profileDir: profileDir.toUpperCase(), binaryPath: 'agy.exe', baseEnv: {} }),
    ).rejects.toMatchObject({ code: 'busy' })
    lastChild().die(1)
    await auth.dispose()
  })

  it('refuses methods that are not a Google browser sign-in', async () => {
    await expect(
      controller().startLogin({
        profileDir,
        binaryPath: '/opt/agy/agy',
        // Typed out of the union on purpose: a caller routing on settings.
        method: 'gemini-api-key' as never,
      }),
    ).rejects.toMatchObject({ code: 'unsupported_method' })
    expect(spawns).toHaveLength(0)
  })

  it('records oauth-business in the profile and runs the same --login', async () => {
    const auth = controller()
    const login = await auth.startLogin({
      profileDir,
      binaryPath: '/opt/agy/agy',
      method: 'oauth-business',
      gcp: { project: 'p', location: 'l' },
      baseEnv: {},
    })
    expect(spawns[0]!.args.at(-1)).toBe('--login')
    const settings = JSON.parse(
      await readFile(join(profileDir, 'antigravity-acp', 'settings.json'), 'utf8'),
    )
    expect(settings).toEqual({
      auth: { type: 'oauth-business' },
      gcp: { project: 'p', location: 'l' },
    })
    expect(login.snapshot().method).toBe('oauth-business')
    await login.cancel()
  })
})

describe('sign-in links', () => {
  it('never surfaces an invalid link from the prompt, and fails the flow', async () => {
    const auth = controller()
    const login = await auth.startLogin({ profileDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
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

  it('ignores an invalid link from the BROWSER helper and keeps waiting', async () => {
    const auth = controller()
    const login = await auth.startLogin({ profileDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    lastChild().print(`${ANTIGRAVITY_BROWSER_MARKER}"https://evil.example/"\n`, 'stderr')
    lastChild().print(PROMPT_OUTPUT)
    const snapshot = await untilPhase(login, 'waiting_for_code')
    expect(snapshot.authorizationUrl).toBe(RECORDED_AUTHORIZATION_URL)
    await login.cancel()
  })

  it('takes a link from the BROWSER helper, and a repeat of it is harmless', async () => {
    const auth = controller()
    const login = await auth.startLogin({ profileDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    const helperLine = `${ANTIGRAVITY_BROWSER_MARKER}${JSON.stringify(RECORDED_AUTHORIZATION_URL)}\n`
    lastChild().print(helperLine.slice(0, 40), 'stderr')
    lastChild().print(helperLine.slice(40), 'stderr')
    const snapshot = await untilPhase(login, 'waiting_for_code')
    expect(snapshot.authorizationUrl).toBe(RECORDED_AUTHORIZATION_URL)
    lastChild().print(PROMPT_OUTPUT)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(login.snapshot().phase).toBe('waiting_for_code')
    await login.cancel()
  })

  it('takes a loopback link from the ACP prefix and matches the pasted redirect to it', async () => {
    const loopback =
      'https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=loop-state'
    const auth = controller()
    const login = await auth.startLogin({ profileDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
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
    const login = await controller().startLogin({ profileDir, binaryPath: 'agy', baseEnv: {} })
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
    const login = await auth.startLogin({ profileDir, binaryPath: 'agy', baseEnv: {} })
    expect(await login.result).toMatchObject({ outcome: 'failed', reason: 'spawn_failed' })
    expect(auth.activeLogin(profileDir)).toBeUndefined()
    expect(await readdir(tempDir)).toEqual([])
  })

  it('reports an exit before any link', async () => {
    const login = await controller().startLogin({ profileDir, binaryPath: 'agy', baseEnv: {} })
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
    const login = await auth.startLogin({ profileDir, binaryPath: 'agy', baseEnv: {} })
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
      onLogout: () => rm(join(profileDir, RECORDED_TOKEN_FILE), { force: true }),
    })
    const auth = controller()
    const result = await auth.signOut({ profileDir, binaryPath: '/opt/agy/agy', baseEnv: {} })
    expect(result).toEqual({ via: 'acp', removed: [] })
    expect(methods).toEqual(['initialize', 'logout'])
    expect(spawns[0]!.args).toEqual([
      'acp',
      '--gemini-dir',
      profileDir,
      '--app-data-dir',
      'antigravity-acp',
    ])
    expect(spawns[0]!.options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    expect(spawns[0]!.child.signals).toEqual(['SIGTERM'])
    expect(await readAntigravitySignInStatus(profileDir)).toEqual({ signedIn: false })
    expect(await readdir(tempDir)).toEqual([])
  })

  it('removes what the ACP logout left behind', async () => {
    await storeToken()
    await storeToken('acp_token.json')
    acpAgent()
    const result = await controller().signOut({ profileDir, binaryPath: 'agy', baseEnv: {} })
    expect(result).toEqual({
      via: 'acp',
      removed: ['antigravity-acp/antigravity-oauth-token', 'antigravity-acp/acp_token.json'],
    })
  })

  it('falls back to removing the files when the runtime cannot log out over ACP', async () => {
    await storeToken()
    await mkdir(join(profileDir, 'antigravity-acp', 'cache'), { recursive: true })
    await writeFile(join(profileDir, 'antigravity-acp', 'cache', 'acp-auth-state.json'), '{}')
    await writeFile(join(profileDir, 'antigravity-acp', 'settings.json'), '{}')
    const methods = acpAgent({ logout: false })
    const result = await controller().signOut({ profileDir, binaryPath: 'agy', baseEnv: {} })
    expect(methods).toEqual(['initialize'])
    expect(result).toMatchObject({
      via: 'files',
      removed: [
        'antigravity-acp/antigravity-oauth-token',
        'antigravity-acp/cache/acp-auth-state.json',
      ],
      acpError: expect.stringContaining('does not support sign-out'),
    })
    // Only the sign-in goes; the profile's other state stays.
    expect(existsSync(join(profileDir, 'antigravity-acp', 'settings.json'))).toBe(true)
  })

  it('falls back when the ACP process dies or hangs', async () => {
    await storeToken()
    nextChild = () => {
      const child = new FakeChild()
      setImmediate(() => child.die(3))
      return child
    }
    const died = await controller().signOut({ profileDir, binaryPath: 'agy', baseEnv: {} })
    expect(died).toMatchObject({ via: 'files', acpError: expect.stringContaining('code 3') })

    await storeToken()
    nextChild = () => new FakeChild()
    const hung = await controller({ timeouts: { signOutMs: 30 } }).signOut({
      profileDir,
      binaryPath: 'agy',
      baseEnv: {},
    })
    expect(hung).toMatchObject({ via: 'files', acpError: 'Antigravity sign-out timed out.' })
    expect(await readAntigravitySignInStatus(profileDir)).toEqual({ signedIn: false })
  })

  it('removes the files directly without a binary, and never spawns', async () => {
    await storeToken()
    const result = await controller().signOut({ profileDir })
    expect(result).toMatchObject({
      via: 'files',
      removed: ['antigravity-acp/antigravity-oauth-token'],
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
    await expect(auth.signOut({ profileDir })).rejects.toMatchObject({ code: 'sign_out_failed' })
    expect(logs).toContainEqual(
      expect.objectContaining({
        message: 'Could not remove an Antigravity sign-in file',
        data: { file: 'antigravity-acp/antigravity-oauth-token', error: 'EBUSY' },
      }),
    )
    // The profile is free again for the retry.
    await storeToken()
    await expect(controller().signOut({ profileDir })).resolves.toMatchObject({ via: 'files' })
  })

  it('does not delete a directory planted under a token name', async () => {
    await mkdir(join(profileDir, 'antigravity-acp', 'acp_token.json', 'keep'), { recursive: true })
    await expect(controller().signOut({ profileDir })).resolves.toMatchObject({ via: 'files' })
    expect(existsSync(join(profileDir, 'antigravity-acp', 'acp_token.json', 'keep'))).toBe(true)
  })

  it('refuses a second sign-out while one runs', async () => {
    nextChild = () => new FakeChild()
    const auth = controller({ timeouts: { signOutMs: 50 } })
    const first = auth.signOut({ profileDir, binaryPath: 'agy', baseEnv: {} })
    await expect(auth.signOut({ profileDir })).rejects.toBeInstanceOf(AntigravityAuthError)
    await expect(
      auth.startLogin({ profileDir, binaryPath: 'agy', baseEnv: {} }),
    ).rejects.toMatchObject({ code: 'busy' })
    await first
  })
})
