import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
  health: {
    observeAuthenticated: ReturnType<typeof vi.fn>
    observeAuthRequired: ReturnType<typeof vi.fn>
    refresh: ReturnType<typeof vi.fn>
  }
}

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'om-provider-auth-'))
  spawned = []
  announced = []
  runtime = {
    stopProviderRuntimes: vi.fn(async () => 1),
    health: {
      observeAuthenticated: vi.fn(),
      observeAuthRequired: vi.fn(),
      refresh: vi.fn(async () => ({})),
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
  const controller = new AntigravityAuthController({
    tempDir: stateDir,
    helperRuntimePath: '/usr/bin/node',
    timeouts: { signOutMs: 50 },
    spawn: (command, args) => {
      // Sign-out's ACP process is refused, so it removes the files itself.
      if (!args.includes('--login')) throw new Error('no ACP here')
      const child = new FakeChild()
      spawned.push({ command, args, child })
      return child
    },
  })
  return createProviderAuth({
    runtime: runtime as never,
    stateDir,
    sockets: () => sockets,
    log: vi.fn(),
    controller,
    binaryPath: () => '/opt/agy/agy',
    enabled: true,
  })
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
    expect(runtime.stopProviderRuntimes).toHaveBeenCalledWith('antigravity')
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
    runtime.stopProviderRuntimes.mockClear()

    const out = await send(auth, OWNER, 'provider.auth.sign_out', { providerId: 'antigravity' })
    expect(stateOf(out.result)).toMatchObject({ phase: 'idle', signedIn: false, flowId: null })
    expect(runtime.stopProviderRuntimes).toHaveBeenCalledWith('antigravity')
    expect(child.signalCode).toBe('SIGTERM')
    expect(existsSync(token)).toBe(false)
    expect(runtime.health.observeAuthRequired).toHaveBeenCalledWith(
      'antigravity',
      expect.any(String),
      expect.stringContaining('Settings'),
    )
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
