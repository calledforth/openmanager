import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ANTIGRAVITY_APP_DATA_DIR,
  AntigravityAuthController,
  antigravityProfilePaths,
  antigravityTokenPath,
} from '@agentpack/runtime/node'
import type { CommandEnvelope, ProviderAuthState } from '@openmanager/protocol/node'
import { createProviderAuth, type ProviderAuthSockets } from '../src/provider-auth.ts'
import type { AuthenticatedClient } from '../src/authorized-clients.ts'

const STATE = 'fixture-state_0123456789'
const LINK =
  'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=x.apps.googleusercontent.com' +
  '&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code' +
  `&state=${STATE}`

/** `agy acp --login` in-process: prints what the test says, records stdin. */
class FakeChild extends EventEmitter {
  pid = 4242
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  written = ''
  constructor() {
    super()
    this.stdin.on('data', (chunk) => {
      this.written += String(chunk)
    })
  }
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.die(null, signal)
    return true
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

const OWNER = 'client-owner'
const OTHER = 'client-other'

let stateDir: string
let spawned: Array<{ command: string; args: readonly string[]; child: FakeChild }>
let announced: Array<{ clientId: string; state: ProviderAuthState }>
let runtime: {
  stopProviderRuntimes: ReturnType<typeof vi.fn>
  holdProvider: ReturnType<typeof vi.fn>
  health: {
    observeAuthenticated: ReturnType<typeof vi.fn>
    observeAuthRequired: ReturnType<typeof vi.fn>
    refresh: ReturnType<typeof vi.fn>
    onChange: ReturnType<typeof vi.fn>
  }
}
/** Holds taken and not yet released, as `AgentRuntime.holdProvider` keeps them. */
let holds: string[]
/** Whether a hold was in place each time sessions were stopped. */
let heldAtStop: boolean[]
let admins: Set<string>
let logoutHeld: boolean[] = []

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'om-provider-auth-'))
  spawned = []
  announced = []
  holds = []
  heldAtStop = []
  logoutHeld = []
  admins = new Set([OWNER, OTHER])
  runtime = {
    stopProviderRuntimes: vi.fn(async () => {
      heldAtStop.push(holds.length > 0)
      return 1
    }),
    holdProvider: vi.fn((_providerId: string, message: string) => {
      const hold = `${message}#${holds.length}`
      holds.push(hold)
      return () => {
        holds = holds.filter((item) => item !== hold)
      }
    }),
    health: {
      observeAuthenticated: vi.fn(),
      observeAuthRequired: vi.fn(),
      refresh: vi.fn(async () => ({})),
      onChange: vi.fn(() => () => undefined),
    },
  }
})

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true })
})

const geminiDir = () => antigravityProfilePaths(stateDir).geminiDir

function service() {
  const sockets: ProviderAuthSockets = {
    hasFollowers: () => true,
    publishToFollowers: (_topic, build) => {
      for (const clientId of [OWNER, OTHER]) {
        const event = build({ clientId } as AuthenticatedClient) as unknown as {
          payload: { state: ProviderAuthState }
        }
        announced.push({ clientId, state: event.payload.state })
      }
    },
  }
  return createProviderAuth(serviceDeps(sockets, fakeController()))
}

function fakeController(): AntigravityAuthController {
  return new AntigravityAuthController({
    tempDir: stateDir,
    timeouts: { signOutMs: 50 },
    // The same on every host, as in the runtime's own login tests. Left to the
    // host, a Windows run ends the fake child with the real `taskkill /PID
    // 4242 /T /F`: it never reaches the fake (whose exit never comes, so every
    // cancel and stop hung), and it could kill whatever real process has that
    // pid. Windows resolution and the tree kill are covered in login.test.ts.
    platform: 'linux',
    spawn: (command, args) => {
      // Sign-out's ACP process is refused, so it removes the files itself.
      // It runs held: nothing may start on the old sign-in meanwhile.
      if (!args.includes('--login')) {
        logoutHeld.push(holds.length > 0)
        throw new Error('no ACP here')
      }
      const child = new FakeChild()
      spawned.push({ command, args, child })
      return child
    },
  })
}

function serviceDeps(
  sockets: ProviderAuthSockets = { hasFollowers: () => false, publishToFollowers: () => undefined },
  controller: AntigravityAuthController = fakeController(),
): Parameters<typeof createProviderAuth>[0] {
  return {
    runtime: runtime as never,
    stateDir,
    sockets: () => sockets,
    log: vi.fn(),
    controller,
    binaryPath: () => '/opt/agy/agy',
    enabled: true,
    hasAdmin: (clientId) => admins.has(clientId),
  }
}

function gate() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

let requestCounter = 0
function command(name: string, payload: Record<string, unknown>): CommandEnvelope {
  return { type: 'command', requestId: `r${++requestCounter}`, name, payload } as CommandEnvelope
}

async function send(
  auth: ReturnType<typeof service>,
  clientId: string,
  name: string,
  payload: Record<string, unknown>,
) {
  const follow = vi.fn()
  const result = (await auth.dispatch(command(name, payload), {
    clientId,
    command: name,
    follow,
  })) as
    | { type: 'response'; payload: { state: ProviderAuthState } }
    | { type: 'error'; error: { code: string; message: string } }
  return { result, follow }
}

function stateOf(result: Awaited<ReturnType<typeof send>>['result']): ProviderAuthState {
  if (result.type !== 'response') throw new Error(`refused: ${JSON.stringify(result)}`)
  return result.payload.state
}

async function waitingSignIn(auth: ReturnType<typeof service>) {
  const started = stateOf(
    (await send(auth, OWNER, 'provider.auth.start', { providerId: 'antigravity' })).result,
  )
  const child = spawned.at(-1)!.child
  child.stdout.write(
    `Open this link in a browser to log in with Google:\n\n  ${LINK}\n\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n`,
  )
  await vi.waitFor(async () => {
    const state = stateOf(
      (await send(auth, OWNER, 'provider.auth.get', { providerId: 'antigravity' })).result,
    )
    expect(state.phase).toBe('waiting_for_code')
  })
  return { flowId: started.flowId!, child }
}

describe('provider sign-in service', () => {
  it('answers idle and follows the state for a client that asks', async () => {
    const auth = service()
    const { result, follow } = await send(auth, OTHER, 'provider.auth.get', {
      providerId: 'antigravity',
    })
    expect(stateOf(result)).toEqual({
      providerId: 'antigravity',
      flowId: null,
      phase: 'idle',
      authorizationUrl: null,
      redirectKind: null,
      message: null,
      detail: null,
      deadline: null,
      ownedByYou: false,
      signedIn: false,
    })
    expect(follow).toHaveBeenCalledWith('provider_auth_changed')
    await auth.stop()
  })

  it('stops live sessions, runs --login on the profile, and shows the link to its owner only', async () => {
    const auth = service()
    const { flowId, child } = await waitingSignIn(auth)
    // Until a code goes the stored sign-in is untouched: nothing is stopped.
    expect(runtime.stopProviderRuntimes).not.toHaveBeenCalled()
    expect(holds).toEqual([])
    expect(spawned[0]!.command).toBe('/opt/agy/agy')
    expect(spawned[0]!.args).toEqual([
      'acp',
      '--gemini-dir',
      geminiDir(),
      '--app-data-dir',
      ANTIGRAVITY_APP_DATA_DIR,
      '--login',
    ])
    // The profile was prepared before the CLI ran.
    expect(existsSync(join(geminiDir(), ANTIGRAVITY_APP_DATA_DIR, 'settings.json'))).toBe(true)

    const mine = stateOf(
      (await send(auth, OWNER, 'provider.auth.get', { providerId: 'antigravity' })).result,
    )
    expect(mine).toMatchObject({ flowId, authorizationUrl: LINK, ownedByYou: true })
    const theirs = stateOf(
      (await send(auth, OTHER, 'provider.auth.get', { providerId: 'antigravity' })).result,
    )
    expect(theirs).toMatchObject({
      flowId,
      phase: 'waiting_for_code',
      authorizationUrl: null,
      ownedByYou: false,
      message: 'Sign-in is in progress on another device.',
    })
    await vi.waitFor(() =>
      expect(announced.some((entry) => entry.state.phase === 'waiting_for_code')).toBe(true),
    )
    for (const entry of announced) {
      expect(entry.state.authorizationUrl === null || entry.clientId === OWNER).toBe(true)
    }

    // Another device cannot answer it or start its own.
    const stolen = await send(auth, OTHER, 'provider.auth.submit', {
      providerId: 'antigravity',
      flowId,
      authorizationCode: '4/0Ab',
    })
    expect(stolen.result).toMatchObject({ type: 'error', error: { code: 'not_found' } })
    const competing = await send(auth, OTHER, 'provider.auth.start', { providerId: 'antigravity' })
    expect(competing.result).toMatchObject({ type: 'error', error: { code: 'conflict' } })
    // The owner asking again gets the same sign-in back.
    const again = await send(auth, OWNER, 'provider.auth.start', { providerId: 'antigravity' })
    expect(stateOf(again.result)).toMatchObject({ flowId, authorizationUrl: LINK })
    expect(spawned).toHaveLength(1)
    expect(child.written).toBe('')
    await auth.stop()
  })

  it('signs in with the pasted code and tells health', async () => {
    const auth = service()
    const { flowId, child } = await waitingSignIn(auth)
    const wrong = await send(auth, OWNER, 'provider.auth.submit', {
      providerId: 'antigravity',
      flowId,
      authorizationCode: 'two words',
    })
    expect(wrong.result).toMatchObject({ type: 'error', error: { code: 'validation' } })

    const sent = await send(auth, OWNER, 'provider.auth.submit', {
      providerId: 'antigravity',
      flowId,
      authorizationCode: ' 4/0Ab-code ',
    })
    expect(stateOf(sent.result).phase).toBe('verifying')
    expect(child.written).toBe('4/0Ab-code\n')
    // The exchange runs held, with live sessions stopped first.
    expect(holds).toHaveLength(1)
    expect(heldAtStop).toEqual([true])

    const token = antigravityTokenPath(geminiDir())
    await mkdir(join(token, '..'), { recursive: true })
    await writeFile(token, 'synthetic-token-fixture')
    child.die(0)
    await vi.waitFor(() =>
      expect(runtime.health.observeAuthenticated).toHaveBeenCalledWith(
        'antigravity',
        'oauth-personal',
      ),
    )
    await vi.waitFor(() =>
      expect(runtime.health.refresh).toHaveBeenCalledWith('antigravity', 'user'),
    )
    // Stopped again before the hold lifted, and the hold is gone.
    expect(heldAtStop).toEqual([true, true])
    expect(holds).toEqual([])
    const done = stateOf(
      (await send(auth, OTHER, 'provider.auth.get', { providerId: 'antigravity' })).result,
    )
    expect(done).toMatchObject({ phase: 'signed_in', signedIn: true, authorizationUrl: null })
    await auth.stop()
  })

  it('lets any admin cancel a sign-in left open elsewhere', async () => {
    const auth = service()
    const { flowId, child } = await waitingSignIn(auth)
    const cancelled = await send(auth, OTHER, 'provider.auth.cancel', {
      providerId: 'antigravity',
      flowId,
    })
    expect(stateOf(cancelled.result)).toMatchObject({ phase: 'cancelled', authorizationUrl: null })
    expect(child.signalCode).toBe('SIGTERM')
    // Nothing was stored, so health hears nothing.
    expect(runtime.health.observeAuthenticated).not.toHaveBeenCalled()
    const stale = await send(auth, OWNER, 'provider.auth.cancel', {
      providerId: 'antigravity',
      flowId,
    })
    expect(stale.result).toMatchObject({ type: 'error', error: { code: 'not_found' } })
    await auth.stop()
  })

  it('signs out: stops sessions, cancels a running sign-in, removes the sign-in, tells health', async () => {
    const auth = service()
    const token = antigravityTokenPath(geminiDir())
    await mkdir(join(token, '..'), { recursive: true })
    await writeFile(token, 'synthetic-token-fixture')
    const { child } = await waitingSignIn(auth)

    const out = await send(auth, OWNER, 'provider.auth.sign_out', { providerId: 'antigravity' })
    expect(stateOf(out.result)).toMatchObject({ phase: 'idle', signedIn: false, flowId: null })
    expect(runtime.stopProviderRuntimes).toHaveBeenCalledWith('antigravity')
    // Held for the whole sign-out: stopped before and after, the CLI's logout
    // ran held, and the hold is released at the end.
    expect(heldAtStop).toEqual([true, true])
    expect(logoutHeld).toEqual([true])
    expect(holds).toEqual([])
    expect(child.signalCode).toBe('SIGTERM')
    expect(existsSync(token)).toBe(false)
    expect(runtime.health.observeAuthRequired).toHaveBeenCalledWith(
      'antigravity',
      expect.any(String),
      expect.stringContaining('Settings'),
    )
    await auth.stop()
  })

  it('stops nothing and releases nothing for a mistyped code', async () => {
    const auth = service()
    const { flowId } = await waitingSignIn(auth)
    const wrong = await send(auth, OWNER, 'provider.auth.submit', {
      providerId: 'antigravity',
      flowId,
      authorizationCode: 'two words',
    })
    expect(wrong.result).toMatchObject({ type: 'error', error: { code: 'validation' } })
    expect(runtime.stopProviderRuntimes).not.toHaveBeenCalled()
    expect(runtime.holdProvider).not.toHaveBeenCalled()
    await auth.stop()
  })

  it('follows the sign-in from submit and cancel too, so a reconnected client hears the end', async () => {
    const auth = service()
    const { flowId } = await waitingSignIn(auth)
    const sent = await send(auth, OWNER, 'provider.auth.submit', {
      providerId: 'antigravity',
      flowId,
      authorizationCode: '4/0Ab',
    })
    expect(sent.follow).toHaveBeenCalledWith('provider_auth_changed')
    const cancelled = await send(auth, OTHER, 'provider.auth.cancel', {
      providerId: 'antigravity',
      flowId,
    })
    expect(cancelled.follow).toHaveBeenCalledWith('provider_auth_changed')
    expect(holds).toEqual([])
    await auth.stop()
  })

  it('tells health when a cancelled sign-in had already been stored', async () => {
    const auth = service()
    const { flowId } = await waitingSignIn(auth)
    await send(auth, OWNER, 'provider.auth.submit', {
      providerId: 'antigravity',
      flowId,
      authorizationCode: '4/0Ab',
    })
    // The CLI stored the sign-in, then the user cancelled before it exited.
    const token = antigravityTokenPath(geminiDir())
    await mkdir(join(token, '..'), { recursive: true })
    await writeFile(token, 'synthetic-token-fixture')
    const cancelled = await send(auth, OWNER, 'provider.auth.cancel', {
      providerId: 'antigravity',
      flowId,
    })
    expect(stateOf(cancelled.result)).toMatchObject({ phase: 'cancelled', signedIn: true })
    expect(runtime.health.observeAuthenticated).toHaveBeenCalledWith(
      'antigravity',
      'oauth-personal',
    )
    expect(runtime.health.refresh).toHaveBeenCalledWith('antigravity', 'user')
    expect(holds).toEqual([])
    await auth.stop()
  })

  it('reads the stored sign-in fresh, so one made in a terminal shows', async () => {
    const auth = service()
    const before = await send(auth, OTHER, 'provider.auth.get', { providerId: 'antigravity' })
    expect(stateOf(before.result).signedIn).toBe(false)
    const token = antigravityTokenPath(geminiDir())
    await mkdir(join(token, '..'), { recursive: true })
    await writeFile(token, 'synthetic-token-fixture')
    const after = await send(auth, OTHER, 'provider.auth.get', { providerId: 'antigravity' })
    expect(stateOf(after.result).signedIn).toBe(true)
    await auth.stop()
  })

  it('stops showing the link to an owner whose admin grant was taken away', async () => {
    const auth = service()
    await waitingSignIn(auth)
    admins.delete(OWNER)
    const state = stateOf(
      (await send(auth, OWNER, 'provider.auth.get', { providerId: 'antigravity' })).result,
    )
    expect(state).toMatchObject({ authorizationUrl: null, ownedByYou: false })
    await auth.stop()
  })

  it('refuses commands once stopped, and never leaves a CLI from a start cut by shutdown', async () => {
    const auth = service()
    const pending = auth.dispatch(command('provider.auth.start', { providerId: 'antigravity' }), {
      clientId: OWNER,
      command: 'provider.auth.start',
      follow: vi.fn(),
    })
    // Shut down while the start is still preparing the profile.
    await auth.stop()
    await expect(pending).resolves.toMatchObject({
      type: 'error',
      error: { code: 'unavailable' },
    })
    expect(spawned.every(({ child }) => child.exitCode !== null || child.signalCode !== null)).toBe(
      true,
    )
    const leftovers = (await readdir(stateDir)).filter((name) =>
      name.startsWith('openmanager-antigravity-login-'),
    )
    expect(leftovers).toEqual([])
    const after = await send(auth, OWNER, 'provider.auth.get', { providerId: 'antigravity' })
    expect(after.result).toMatchObject({ type: 'error', error: { code: 'unavailable' } })
  })

  it("never lets a stale submit release a newer sign-in's hold", async () => {
    const auth = service()
    const slow = gate()
    let calls = 0
    runtime.stopProviderRuntimes.mockImplementation(async () => {
      calls += 1
      heldAtStop.push(holds.length > 0)
      if (calls === 1) await slow.promise
      return 0
    })
    const a = await waitingSignIn(auth)
    const submitA = send(auth, OWNER, 'provider.auth.submit', {
      providerId: 'antigravity',
      flowId: a.flowId,
      authorizationCode: '4/0Aold',
    })
    await vi.waitFor(() => expect(holds).toHaveLength(1))
    // The user gives up on A, starts B and sends its code, while A's submit
    // is still stopping sessions.
    await send(auth, OWNER, 'provider.auth.cancel', { providerId: 'antigravity', flowId: a.flowId })
    expect(holds).toHaveLength(0)
    const b = await waitingSignIn(auth)
    const sentB = await send(auth, OWNER, 'provider.auth.submit', {
      providerId: 'antigravity',
      flowId: b.flowId,
      authorizationCode: '4/0Anew',
    })
    expect(stateOf(sentB.result).phase).toBe('verifying')
    expect(holds).toHaveLength(1)
    slow.open()
    expect((await submitA).result).toMatchObject({ type: 'error', error: { code: 'not_found' } })
    // A's late failure left B's hold alone, and nothing reached A's CLI.
    expect(holds).toHaveLength(1)
    expect(a.child.written).toBe('')
    expect(b.child.written).toBe('4/0Anew\n')
    // B ends: its final stop runs under its hold, then the hold goes.
    const token = antigravityTokenPath(geminiDir())
    await mkdir(join(token, '..'), { recursive: true })
    await writeFile(token, 'synthetic-token-fixture')
    const stopsBefore = calls
    b.child.die(0)
    await vi.waitFor(() => expect(holds).toHaveLength(0))
    expect(calls).toBe(stopsBefore + 1)
    expect(heldAtStop.at(-1)).toBe(true)
    await auth.stop()
  })

  it('releases the hold when stopping sessions fails before the code is sent', async () => {
    const auth = service()
    const a = await waitingSignIn(auth)
    runtime.stopProviderRuntimes.mockImplementationOnce(async () => {
      throw new Error('kill failed')
    })
    const failed = await send(auth, OWNER, 'provider.auth.submit', {
      providerId: 'antigravity',
      flowId: a.flowId,
      authorizationCode: '4/0Ab',
    })
    expect(failed.result).toMatchObject({ type: 'error', error: { code: 'internal' } })
    expect(holds).toHaveLength(0)
    expect(a.child.written).toBe('')
    // The sign-in still waits, and sending again works.
    const again = await send(auth, OWNER, 'provider.auth.submit', {
      providerId: 'antigravity',
      flowId: a.flowId,
      authorizationCode: '4/0Ab',
    })
    expect(stateOf(again.result).phase).toBe('verifying')
    expect(holds).toHaveLength(1)
    await auth.stop()
    expect(holds).toHaveLength(0)
  })

  it('leaves no hold when a sign-out lands while a submit is still stopping sessions', async () => {
    const auth = service()
    const slow = gate()
    let calls = 0
    runtime.stopProviderRuntimes.mockImplementation(async () => {
      calls += 1
      if (calls === 1) await slow.promise
      return 0
    })
    const a = await waitingSignIn(auth)
    const submitA = send(auth, OWNER, 'provider.auth.submit', {
      providerId: 'antigravity',
      flowId: a.flowId,
      authorizationCode: '4/0Aold',
    })
    await vi.waitFor(() => expect(holds).toHaveLength(1))
    const out = send(auth, OTHER, 'provider.auth.sign_out', { providerId: 'antigravity' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    slow.open()
    expect((await out).result.type).toBe('response')
    expect((await submitA).result).toMatchObject({ type: 'error', error: { code: 'not_found' } })
    expect(holds).toHaveLength(0)
    expect(a.child.written).toBe('')
    await auth.stop()
  })

  it('refuses a code before the link without holding or stopping anything', async () => {
    const auth = service()
    const started = stateOf(
      (await send(auth, OWNER, 'provider.auth.start', { providerId: 'antigravity' })).result,
    )
    const res = await send(auth, OWNER, 'provider.auth.submit', {
      providerId: 'antigravity',
      flowId: started.flowId,
      authorizationCode: '4/0Ab',
    })
    expect(res.result).toMatchObject({ type: 'error', error: { code: 'conflict' } })
    expect(holds).toHaveLength(0)
    expect(runtime.stopProviderRuntimes).not.toHaveBeenCalled()
    await auth.stop()
  })

  it('holds and stops sessions for a sign-in that lands with no code sent through here', async () => {
    const auth = service()
    const { child } = await waitingSignIn(auth)
    // The CLI stored a sign-in by itself (a loopback redirect it received).
    const token = antigravityTokenPath(geminiDir())
    await mkdir(join(token, '..'), { recursive: true })
    await writeFile(token, 'synthetic-token-fixture')
    child.die(0)
    await vi.waitFor(() =>
      expect(runtime.health.observeAuthenticated).toHaveBeenCalledWith(
        'antigravity',
        'oauth-personal',
      ),
    )
    expect(runtime.holdProvider).toHaveBeenCalledTimes(1)
    expect(heldAtStop).toEqual([true])
    expect(holds).toHaveLength(0)
    await auth.stop()
  })

  it('lifts the hold before telling health and usage of a sign-in or sign-out', async () => {
    const heldWhen: Record<string, boolean> = {}
    runtime.health.observeAuthenticated.mockImplementation(() => {
      heldWhen.authenticated = holds.length > 0
    })
    runtime.health.observeAuthRequired.mockImplementation(() => {
      heldWhen.signedOut = holds.length > 0
    })
    const onSignedIn = vi.fn(() => {
      heldWhen.limits = holds.length > 0
    })
    const auth = createProviderAuth({ ...serviceDeps(), onSignedIn })
    const { flowId, child } = await waitingSignIn(auth)
    await send(auth, OWNER, 'provider.auth.submit', {
      providerId: 'antigravity',
      flowId,
      authorizationCode: '4/0Ab',
    })
    const token = antigravityTokenPath(geminiDir())
    await mkdir(join(token, '..'), { recursive: true })
    await writeFile(token, 'synthetic-token-fixture')
    child.die(0)
    await vi.waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1))
    await send(auth, OWNER, 'provider.auth.sign_out', { providerId: 'antigravity' })
    // A usage read or health check those start would find no hold.
    expect(heldWhen).toEqual({ authenticated: false, limits: false, signedOut: false })
    await auth.stop()
  })

  it('refuses other providers and malformed requests, and names only Antigravity', async () => {
    const auth = service()
    const other = await send(auth, OWNER, 'provider.auth.start', { providerId: 'claude' })
    expect(other.result).toMatchObject({ type: 'error', error: { code: 'not_found' } })
    const bad = await send(auth, OWNER, 'provider.auth.submit', { providerId: 'antigravity' })
    expect(bad.result).toMatchObject({ type: 'error', error: { code: 'validation' } })
    expect(auth.dispatch(command('provider.probe', {}), { clientId: OWNER, command: 'x' })).toBe(
      undefined,
    )
    expect(auth.signInOf('antigravity')).toEqual({ kind: 'google' })
    expect(auth.signInOf('claude')).toBeUndefined()
    expect(spawned).toHaveLength(0)
    await auth.stop()
  })
})
