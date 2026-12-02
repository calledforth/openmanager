import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthRequiredError } from '../../core/errors.js'
import { InteractionBroker } from '../../core/InteractionBroker.js'
import { PermissionBroker } from '../../core/PermissionBroker.js'
import { AcpSessionRuntimeImpl } from '../../session/AcpSessionRuntimeImpl.js'
import { AcpProbeRuntimeImpl } from '../../session/AcpProbeRuntimeImpl.js'
import { ChildProcessConnectionFactory } from '../../session/ChildProcessConnection.js'
import { antigravity, antigravityProfilePaths } from './index.js'

/** Against the real CLI, when `AGY_SMOKE_BIN` names one: no Google account
 * is used, so it checks what an unsigned profile does (the handshake, the
 * sign-in error and its login command, file token storage, the health check).
 * Skipped otherwise. */
const BIN = process.env.AGY_SMOKE_BIN
describe.skipIf(!BIN)('real agy', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('fails sign-in with the login command, and keeps tokens in the profile', async () => {
    vi.stubEnv('ACP_ANTIGRAVITY_BIN', BIN!)
    const stateDir = mkdtempSync(join(tmpdir(), 'om-agy-real-'))
    const log = vi.fn()
    const runtime = new AcpSessionRuntimeImpl(
      { threadId: 't', providerId: 'antigravity', cwd: process.cwd() },
      {
        config: antigravity,
        host: { log, onSessionTitle: vi.fn(), stateDir },
        permissions: new PermissionBroker(() => undefined),
        interactions: new InteractionBroker(() => undefined),
        connections: new ChildProcessConnectionFactory(log),
      },
    )
    const events: unknown[] = []
    runtime.events((event) => events.push(event))
    const started = Date.now()
    const failure = await runtime.start().catch((error: unknown) => error)
    console.log('start took', Date.now() - started, 'ms')
    expect(failure).toBeInstanceOf(AuthRequiredError)
    console.log('message:', (failure as Error).message)
    console.log('hint:', (failure as AuthRequiredError).loginHint)
    const { geminiDir } = antigravityProfilePaths(stateDir)
    expect((failure as AuthRequiredError).loginHint).toContain('--login')
    const logs = readdirSync(join(geminiDir, 'antigravity-cli', 'log'))
    const text = logs
      .map((file) => readFileSync(join(geminiDir, 'antigravity-cli', 'log', file), 'utf8'))
      .join('\n')
    expect(text).toContain(
      'Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set',
    )
    const probe = new AcpProbeRuntimeImpl(
      { providerId: 'antigravity', cwd: process.cwd() },
      {
        config: antigravity,
        host: { log, stateDir },
        connections: new ChildProcessConnectionFactory(log),
      },
    )
    const checked = await probe.check().catch((error: unknown) => error)
    expect(checked).toBeInstanceOf(AuthRequiredError)
    await probe.dispose()
    rmSync(stateDir, { recursive: true, force: true })
  }, 180_000)
})
