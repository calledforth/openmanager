import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeConnectionFactory } from '@agentpack/runtime/testing'
import { antigravityProfilePaths, AuthRequiredError } from '@agentpack/runtime/node'
import { mountAgentRuntime } from '../src/agent-runtime.js'
import { createLogger } from '../src/logger.js'
import { createProviderService } from '../src/provider-service.js'

const INITIALIZE = {
  protocolVersion: 1,
  agentCapabilities: { loadSession: true },
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.21' },
  authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
}

let dataDir: string
let cwd: string
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'om-agy-server-'))
  cwd = await mkdtemp(join(tmpdir(), 'om-agy-cwd-'))
  vi.stubEnv('HOME', cwd)
  vi.stubEnv('ACP_ANTIGRAVITY_BIN', 'agy-under-test')
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(dataDir, { recursive: true, force: true })
  await rm(cwd, { recursive: true, force: true })
})

function mount(connections = new FakeConnectionFactory({ initialize: async () => INITIALIZE })) {
  const execFile = vi.fn(async () => ({ stdout: '1.5.21\n' }))
  const runtime = mountAgentRuntime(
    createLogger('silent'),
    undefined,
    undefined,
    { connections, execFile, health: { schedule: () => ({ cancel() {} }) } },
    undefined,
    undefined,
    undefined,
    dataDir,
    '4.5.6',
  )
  runtime.setDefaultProbeCwd(cwd)
  return { runtime, connections, execFile }
}

describe('Antigravity on the environment server', () => {
  it('keeps its profile in the data directory and tells the CLI the server version', async () => {
    const initialize = vi.fn(async () => INITIALIZE)
    const connections = new FakeConnectionFactory({
      initialize,
      authenticate: async () => ({}),
      newSession: async () => ({ sessionId: 's1' }),
      prompt: async () => ({ stopReason: 'end_turn' }),
    })
    const { runtime } = mount(connections)
    try {
      await runtime.prompt({
        providerId: 'antigravity',
        threadId: 't1',
        workspaceId: cwd,
        cwd,
        prompt: { text: 'hi', blocks: [{ type: 'text', text: 'hi' }] },
      })
      const { geminiDir } = antigravityProfilePaths(dataDir)
      expect(connections.last.spec.args).toContain(geminiDir)
      expect(initialize).toHaveBeenCalledWith(
        expect.objectContaining({ clientInfo: expect.objectContaining({ version: '4.5.6' }) }),
      )
    } finally {
      await runtime.shutdown()
    }
  })

  it('offers the provider to composers once its profile holds a sign-in', async () => {
    const { runtime, connections } = mount()
    const service = createProviderService(runtime)
    const entry = () => service.snapshot().find((provider) => provider.id === 'antigravity')!
    try {
      await runtime.health.refresh('antigravity', 'interval')
      // No sign-in: said so, with what to run, and not offered.
      const unsigned = runtime.health.health('antigravity').auth
      expect(unsigned.state).toBe('unauthenticated')
      expect(unsigned.loginHint).toContain(antigravityProfilePaths(dataDir).geminiDir)
      expect(entry().health.available).toBe(false)

      const { geminiDir } = antigravityProfilePaths(dataDir)
      await mkdir(join(geminiDir, 'antigravity-cli'), { recursive: true })
      await writeFile(join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'), '{}')
      await runtime.health.refresh('antigravity', 'interval')
      expect(entry().health).toMatchObject({ summary: 'ready', available: true })
      // The check never started the ACP server.
      expect(connections.connections).toHaveLength(0)
    } finally {
      service.stop()
      await runtime.shutdown()
    }
  })

  it('carries the sign-in instruction on the error a turn fails with', async () => {
    const connections = new FakeConnectionFactory({
      initialize: async () => INITIALIZE,
      authenticate: async () => {
        throw Object.assign(new Error('No browser is available here (remote)'), { code: -32603 })
      },
    })
    const { runtime } = mount(connections)
    try {
      const failure = await runtime
        .prompt({
          providerId: 'antigravity',
          threadId: 't1',
          workspaceId: cwd,
          cwd,
          prompt: { text: 'hi', blocks: [{ type: 'text', text: 'hi' }] },
        })
        .catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(AuthRequiredError)
      expect((failure as AuthRequiredError).loginHint).toContain('--login')
    } finally {
      await runtime.shutdown()
    }
  })
})
