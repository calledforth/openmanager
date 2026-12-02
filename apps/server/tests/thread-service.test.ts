import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/db/migrate.js'
import { MIGRATIONS } from '../src/db/migrations.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthRequiredError, SessionUnknownError, type AgentRuntime } from '@agentpack/runtime/node'
import {
  ERROR_RETRY_POLICY,
  ProofEventSchemas,
  ProofResponseSchemas,
  type EventEnvelope,
  type DurableEvent,
  type CommandEnvelope,
} from '@openmanager/protocol/node'
import { createThreadService, type WorkspaceRuntimeResolver } from '../src/thread-service.js'
import type { ArtifactStore } from '../src/artifacts.js'
import { createPersistentEventService } from '../src/event-service.js'
import { reconcileAfterRestart } from '../src/db/boot-reconcile.js'
import { openEnvironmentDatabase } from '../src/db/database.js'

/** The registry seam: every ID the tests use maps to one canonical root. */
const registered: WorkspaceRuntimeResolver = (workspaceId) =>
  workspaceId === '/workspace/project'
    ? { providerId: 'opencode', cwd: '/workspace/project' }
    : undefined

const directories: string[] = []
const databases: DatabaseSync[] = []

afterEach(async () => {
  for (const database of databases.splice(0)) database.close()
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })))
})

/** A database with the registered workspace already known, ready for sessions. */
async function createDatabase(): Promise<{ database: DatabaseSync }> {
  const directory = await mkdtemp(join(tmpdir(), 'openmanager-threads-test-'))
  directories.push(directory)
  const database = openEnvironmentDatabase(directory)
  databases.push(database)
  database
    .prepare(
      `INSERT INTO workspaces (workspace_id, name, path, created_at, updated_at)
       VALUES (?, 'project', ?, 1, 1)`,
    )
    .run('/workspace/project', '/workspace/project')
  return { database }
}

describe('workspace lifecycle', () => {
  it('keeps sessions listed while unavailable, refuses runtime work, and opens after recovery', async () => {
    let available = true
    const runtime = {
      ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-1', state: 'created' }),
      prompt: vi.fn(),
      cancel: vi.fn(),
    }
    const service = createThreadService(
      runtime as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>,
      { rejection: () => undefined },
      vi.fn(),
      undefined,
      (id) => (available ? registered(id) : undefined),
      // The registry still knows the folder; it just cannot be used right now.
      {
        workspaceAvailability: (id) =>
          id !== '/workspace/project' ? 'unknown' : available ? 'available' : 'missing',
      },
    )
    service.setEnvironmentId('environment-1')
    const created = ProofResponseSchemas['session.create'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'create',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          providerId: 'opencode',
          workspaceId: '/workspace/project',
        },
      }),
    ).payload
    await service.resolveRuntimeSession(created.session.sessionId)
    runtime.ensureSession.mockClear()
    available = false
    const open = () =>
      service.dispatch({
        type: 'command',
        requestId: 'open',
        name: 'session.open',
        payload: { sessionId: created.session.sessionId },
      })
    const unavailable = {
      code: 'workspace_unavailable',
      details: { workspaceId: '/workspace/project', availability: 'missing' },
    }
    expect(open()).toMatchObject({
      type: 'error',
      error: { ...unavailable, message: expect.stringContaining('try again') },
    })
    expect(
      service.dispatch({
        type: 'command',
        requestId: 'send',
        name: 'turn.send',
        payload: {
          sessionId: created.session.sessionId,
          threadId: created.thread.threadId,
          text: 'hello',
        },
      }),
    ).toMatchObject({ type: 'error', error: unavailable })
    // An ID the environment never registered is a genuinely missing resource.
    expect(
      service.dispatch({
        type: 'command',
        requestId: 'create-unknown',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          providerId: 'opencode',
          workspaceId: '/workspace/unknown',
        },
      }),
    ).toMatchObject({ type: 'error', error: { code: 'not_found' } })
    expect(service.summaries()).toMatchObject([
      expect.objectContaining({ sessionId: created.session.sessionId }),
    ])
    expect(runtime.ensureSession).not.toHaveBeenCalled()
    expect(runtime.prompt).not.toHaveBeenCalled()
    available = true
    expect(open()).toMatchObject({
      type: 'response',
      payload: { session: { sessionId: created.session.sessionId } },
    })
  })

  it('reports a session as started only once the provider opened it', async () => {
    let gate!: (value: { sessionId: string; state: 'created' }) => void
    let fail!: (error: Error) => void
    const runtime = {
      ensureSession: vi
        .fn()
        .mockImplementationOnce(() => new Promise((resolve) => (gate = resolve)))
        .mockImplementationOnce(() => new Promise((_, reject) => (fail = reject))),
      prompt: vi.fn(),
      cancel: vi.fn(),
    } as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>
    // A throwing stamp is bookkeeping trouble, not a failed start.
    const started = vi.fn(() => {
      throw new Error('database locked')
    })
    const service = createThreadService(
      runtime,
      { rejection: () => undefined },
      vi.fn(),
      undefined,
      () => ({ providerId: 'opencode', cwd: '/workspace/project', onSessionStarted: started }),
    )
    service.setEnvironmentId('environment-1')
    const create = (requestId: string) =>
      ProofResponseSchemas['session.create'].parse(
        service.dispatch({
          type: 'command',
          requestId,
          name: 'session.create',
          payload: {
            environmentId: 'environment-1',
            providerId: 'opencode',
            workspaceId: '/workspace/project',
          },
        }),
      ).payload.session.sessionId
    const first = create('create-1')
    await vi.waitFor(() => expect(runtime.ensureSession).toHaveBeenCalledTimes(1))
    expect(started).not.toHaveBeenCalled()
    gate({ sessionId: 'provider-1', state: 'created' })
    await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1))
    await expect(service.resolveRuntimeSession(first)).resolves.toMatchObject({
      sessionId: 'provider-1',
    })

    // A start the provider refuses is not a use.
    const refused = create('create-2')
    await vi.waitFor(() => expect(runtime.ensureSession).toHaveBeenCalledTimes(2))
    fail(new Error('provider refused'))
    await vi.waitFor(() =>
      expect(
        service.dispatch({
          type: 'command',
          requestId: 'open-refused',
          name: 'session.open',
          payload: { sessionId: refused },
        }),
      ).toMatchObject({ type: 'error', error: { code: 'not_found' } }),
    )
    expect(started).toHaveBeenCalledTimes(1)
  })

  it('closes the sessions of an unregistered workspace and stops their active turns', async () => {
    const runtime = {
      ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-session', state: 'created' }),
      prompt: vi.fn(() => new Promise(() => undefined)),
      cancel: vi.fn().mockResolvedValue(undefined),
    } as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>
    const events: EventEnvelope[] = []
    const service = createThreadService(
      runtime,
      { rejection: () => undefined },
      (event) => events.push(event),
      undefined,
      (workspaceId) => ({ providerId: 'opencode', cwd: workspaceId }),
    )
    service.setEnvironmentId('environment-1')
    const create = (requestId: string, workspaceId: string) =>
      ProofResponseSchemas['session.create'].parse(
        service.dispatch({
          type: 'command',
          requestId,
          name: 'session.create',
          payload: { environmentId: 'environment-1', providerId: 'opencode', workspaceId },
        }),
      ).payload
    const doomed = create('create-1', '/workspace/doomed')
    const kept = create('create-2', '/workspace/kept')
    expect(
      service.dispatch({
        type: 'command',
        requestId: 'send-1',
        name: 'turn.send',
        payload: {
          sessionId: doomed.session.sessionId,
          threadId: doomed.thread.threadId,
          text: 'keep going',
        },
      }),
    ).toMatchObject({ type: 'response' })
    await vi.waitFor(() => expect(runtime.prompt).toHaveBeenCalledTimes(1))

    expect(service.closeWorkspaceSessions('/workspace/doomed')).toBe(1)
    expect(service.closeWorkspaceSessions('/workspace/doomed')).toBe(0)
    await vi.waitFor(() => expect(runtime.cancel).toHaveBeenCalledTimes(1))
    expect(
      service.dispatch({
        type: 'command',
        requestId: 'open-1',
        name: 'session.open',
        payload: { sessionId: doomed.session.sessionId },
      }),
    ).toMatchObject({ type: 'error', error: { code: 'not_found' } })
    expect(service.resolveRuntimeSession(kept.session.sessionId)).toBeDefined()
    // A late provider event for the closed thread is dropped, not projected.
    const before = events.length
    service.onRuntimeEvent({
      event: 'prompt_completed',
      threadId: doomed.thread.threadId,
      providerId: 'opencode',
    } as never)
    expect(events).toHaveLength(before)
  })
})

describe('thread command provider routing', () => {
  it('rejects an unregistered workspace before runtime work', () => {
    const runtime = {
      ensureSession: vi.fn(),
      prompt: vi.fn(),
      cancel: vi.fn(),
    } as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>
    const service = createThreadService(
      runtime,
      { rejection: () => undefined },
      vi.fn(),
      undefined,
      registered,
    )
    service.setEnvironmentId('environment-1')
    expect(
      service.dispatch({
        type: 'command',
        requestId: 'create-1',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          providerId: 'opencode',
          workspaceId: '/workspace/other',
        },
      }),
    ).toEqual({
      type: 'error',
      requestId: 'create-1',
      error: {
        code: 'not_found',
        message: 'Workspace not found.',
      },
    })
    expect(runtime.ensureSession).not.toHaveBeenCalled()
  })

  it('rejects an unhealthy provider before runtime work', () => {
    const runtime = {
      ensureSession: vi.fn(),
      prompt: vi.fn(),
      cancel: vi.fn(),
    } as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>
    const service = createThreadService(
      runtime,
      {
        rejection: (providerId) =>
          providerId === 'opencode'
            ? { code: 'unavailable' as const, message: 'Provider is unhealthy.' }
            : undefined,
      },
      vi.fn(),
      undefined,
      () => ({ providerId: 'opencode', cwd: '/workspace/project' }),
    )
    service.setEnvironmentId('environment-1')

    expect(
      service.dispatch({
        type: 'command',
        requestId: 'create-1',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          providerId: 'opencode',
          workspaceId: 'workspace-1',
        },
      }),
    ).toEqual({
      type: 'error',
      requestId: 'create-1',
      error: { code: 'unavailable', message: 'Provider is unhealthy.' },
    })
    expect(runtime.ensureSession).not.toHaveBeenCalled()
  })

  it('answers a provider this build cannot run with capability_missing', () => {
    const runtime = {
      ensureSession: vi.fn(),
      prompt: vi.fn(),
      cancel: vi.fn(),
    } as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>
    const service = createThreadService(
      runtime,
      { rejection: () => ({ code: 'not_found' as const, message: 'Provider not found.' }) },
      vi.fn(),
      undefined,
      () => ({ providerId: 'missing', cwd: '/workspace/project' }),
    )
    service.setEnvironmentId('environment-1')

    expect(
      service.dispatch({
        type: 'command',
        requestId: 'create-1',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          providerId: 'missing',
          workspaceId: 'workspace-1',
        },
      }),
    ).toEqual({
      type: 'error',
      requestId: 'create-1',
      error: {
        code: 'capability_missing',
        message: 'This server cannot run the requested provider.',
      },
    })
    expect(runtime.ensureSession).not.toHaveBeenCalled()
  })

  it('rolls back host identities and publishes deletion when session startup fails', async () => {
    const runtime = {
      ensureSession: vi.fn().mockRejectedValue(new Error('spawn failed')),
      prompt: vi.fn(),
      cancel: vi.fn(),
    } as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>
    const events: EventEnvelope[] = []
    const service = createThreadService(
      runtime,
      { rejection: () => undefined },
      (event) => events.push(event),
      undefined,
      registered,
    )
    service.setEnvironmentId('environment-1')

    const created = ProofResponseSchemas['session.create'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'create-1',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          providerId: 'opencode',
          workspaceId: '/workspace/project',
        },
      }),
    )
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          name: 'session.deleted',
          payload: { sessionId: created.payload.session.sessionId },
        }),
      ),
    )

    expect(
      service.dispatch({
        type: 'command',
        requestId: 'open-1',
        name: 'session.open',
        payload: { sessionId: created.payload.session.sessionId },
      }),
    ).toMatchObject({ type: 'error', error: { code: 'not_found' } })
  })

  it.each([true, false])(
    'handles cancellation failure with prompt started=%s',
    async (promptStarted) => {
      const runtime = {
        ensureSession: vi
          .fn()
          .mockResolvedValue({ sessionId: 'provider-session', state: 'created' }),
        prompt: vi.fn(() => new Promise(() => undefined)),
        cancel: vi
          .fn()
          .mockRejectedValueOnce(new Error('cancel failed'))
          .mockResolvedValueOnce(undefined),
      } as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>
      const events: EventEnvelope[] = []
      const service = createThreadService(
        runtime,
        { rejection: () => undefined },
        (event) => events.push(event),
        undefined,
        registered,
      )
      service.setEnvironmentId('environment-1')
      const created = ProofResponseSchemas['session.create'].parse(
        service.dispatch({
          type: 'command',
          requestId: 'create-1',
          name: 'session.create',
          payload: {
            environmentId: 'environment-1',
            providerId: 'opencode',
            workspaceId: '/workspace/project',
          },
        }),
      )
      const sent = ProofResponseSchemas['turn.send'].parse(
        service.dispatch({
          type: 'command',
          requestId: 'send-1',
          name: 'turn.send',
          payload: {
            sessionId: created.payload.session.sessionId,
            threadId: created.payload.thread.threadId,
            text: 'Run',
          },
        }),
      )
      const target = {
        sessionId: created.payload.session.sessionId,
        threadId: created.payload.thread.threadId,
      }

      if (promptStarted) await vi.waitFor(() => expect(runtime.prompt).toHaveBeenCalledTimes(1))

      expect(
        service.dispatch({
          type: 'command',
          requestId: 'interrupt-1',
          name: 'turn.interrupt',
          payload: { ...target, turnId: sent.payload.turn.turnId },
        }),
      ).toMatchObject({ type: 'response', requestId: 'interrupt-1' })
      await vi.waitFor(() => expect(runtime.cancel).toHaveBeenCalledTimes(1))
      await Promise.resolve()
      expect(events).not.toContainEqual(expect.objectContaining({ name: 'turn.failed' }))
      if (!promptStarted) {
        await vi.waitFor(() =>
          expect(events).toContainEqual(expect.objectContaining({ name: 'turn.interrupted' })),
        )
        expect(runtime.prompt).not.toHaveBeenCalled()
        return
      }

      expect(
        service.dispatch({
          type: 'command',
          requestId: 'send-2',
          name: 'turn.send',
          payload: { ...target, text: 'Must wait' },
        }),
      ).toMatchObject({ type: 'error', error: { code: 'conflict' } })

      expect(
        service.dispatch({
          type: 'command',
          requestId: 'interrupt-2',
          name: 'turn.interrupt',
          payload: { ...target, turnId: sent.payload.turn.turnId },
        }),
      ).toMatchObject({ type: 'response', requestId: 'interrupt-2' })
      await vi.waitFor(() =>
        expect(events).toContainEqual(
          expect.objectContaining({
            name: 'turn.interrupted',
            payload: { turnId: sent.payload.turn.turnId, reason: 'user' },
          }),
        ),
      )
      expect(runtime.cancel).toHaveBeenCalledTimes(2)
    },
  )

  it('ignores delayed completion from an interrupted turn after a new turn starts', async () => {
    const runtime = {
      ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-session', state: 'created' }),
      prompt: vi.fn(() => new Promise(() => undefined)),
      cancel: vi.fn().mockResolvedValue(undefined),
    } as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>
    const events: EventEnvelope[] = []
    const service = createThreadService(
      runtime,
      { rejection: () => undefined },
      (event) => events.push(event),
      undefined,
      registered,
    )
    service.setEnvironmentId('environment-1')
    const created = ProofResponseSchemas['session.create'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'create-1',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          providerId: 'opencode',
          workspaceId: '/workspace/project',
        },
      }),
    )
    const target = {
      sessionId: created.payload.session.sessionId,
      threadId: created.payload.thread.threadId,
    }
    const first = ProofResponseSchemas['turn.send'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'send-1',
        name: 'turn.send',
        payload: { ...target, text: 'First' },
      }),
    )
    service.onRuntimeEvent({
      id: 'event-1',
      seq: 1,
      timestamp: '2026-09-09T00:00:00Z',
      providerId: 'opencode',
      threadId: target.threadId,
      workspaceId: '/workspace/project',
      sessionId: 'provider-session',
      messageId: 'assistant-1',
      category: 'lifecycle',
      event: 'prompt_started',
      data: { prompt: 'First', userMessageId: first.payload.userMessage.messageId },
    })
    service.dispatch({
      type: 'command',
      requestId: 'interrupt-1',
      name: 'turn.interrupt',
      payload: { ...target, turnId: first.payload.turn.turnId },
    })
    await vi.waitFor(() =>
      expect(events).toContainEqual(expect.objectContaining({ name: 'turn.interrupted' })),
    )

    const second = ProofResponseSchemas['turn.send'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'send-2',
        name: 'turn.send',
        payload: { ...target, text: 'Second' },
      }),
    )
    service.onRuntimeEvent({
      id: 'event-2',
      seq: 2,
      timestamp: '2026-09-09T00:00:01Z',
      providerId: 'opencode',
      threadId: target.threadId,
      workspaceId: '/workspace/project',
      sessionId: 'provider-session',
      messageId: 'assistant-2',
      category: 'lifecycle',
      event: 'prompt_started',
      data: { prompt: 'Second', userMessageId: second.payload.userMessage.messageId },
    })
    service.onRuntimeEvent({
      id: 'event-3',
      seq: 3,
      timestamp: '2026-09-09T00:00:02Z',
      providerId: 'opencode',
      threadId: target.threadId,
      workspaceId: '/workspace/project',
      sessionId: 'provider-session',
      messageId: 'assistant-1',
      category: 'lifecycle',
      event: 'prompt_completed',
      data: { stopReason: 'cancelled' },
    })

    expect(
      service.dispatch({
        type: 'command',
        requestId: 'send-3',
        name: 'turn.send',
        payload: { ...target, text: 'Must conflict' },
      }),
    ).toMatchObject({ type: 'error', error: { code: 'conflict' } })
  })

  it('turns a provider crash into one generic terminal failure', async () => {
    const runtime = {
      ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-session', state: 'created' }),
      prompt: vi.fn(() => new Promise(() => undefined)),
      cancel: vi.fn(),
    } as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>
    const events: EventEnvelope[] = []
    const service = createThreadService(
      runtime,
      { rejection: () => undefined },
      (event) => events.push(event),
      undefined,
      registered,
    )
    service.setEnvironmentId('environment-1')
    const created = ProofResponseSchemas['session.create'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'create-1',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          providerId: 'opencode',
          workspaceId: '/workspace/project',
        },
      }),
    )
    const sent = ProofResponseSchemas['turn.send'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'send-1',
        name: 'turn.send',
        payload: {
          sessionId: created.payload.session.sessionId,
          threadId: created.payload.thread.threadId,
          text: 'Run',
        },
      }),
    )
    const runtimeBase = {
      providerId: 'opencode' as const,
      threadId: created.payload.thread.threadId,
      workspaceId: '/workspace/project',
      sessionId: 'provider-session',
      messageId: 'runtime-message',
    }
    service.onRuntimeEvent({
      ...runtimeBase,
      id: 'provider-start',
      seq: 41,
      timestamp: '2026-09-09T00:00:00Z',
      category: 'lifecycle',
      event: 'prompt_started',
      data: { prompt: 'Run', userMessageId: sent.payload.userMessage.messageId },
    })
    service.onRuntimeEvent({
      ...runtimeBase,
      id: 'provider-exit',
      seq: 42,
      timestamp: '2026-09-09T00:00:01Z',
      category: 'lifecycle',
      event: 'process_exited',
      data: { exitCode: null, signal: 'SECRET_PROVIDER_SIGNAL', expected: false },
    })

    expect(events).toContainEqual(
      expect.objectContaining({
        name: 'turn.failed',
        payload: {
          turnId: sent.payload.turn.turnId,
          reason: 'provider_process_crashed',
          action: 'retry',
          message: 'The provider process crashed before the turn completed.',
        },
      }),
    )
    const wire = JSON.stringify(events)
    expect(wire).not.toContain('SECRET_PROVIDER_SIGNAL')
    expect(wire).not.toContain('provider-exit')
    expect(wire).not.toContain('"seq":42')
  })
  it('carries a missing sign-in’s instruction as the failed turn’s detail', async () => {
    const hint = 'In a terminal on the machine running OpenManager, run: agy acp --login'
    const runtime = {
      ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-session', state: 'created' }),
      prompt: vi.fn(() =>
        Promise.reject(new AuthRequiredError('antigravity', 'Authentication required', hint)),
      ),
      cancel: vi.fn(),
    } as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>
    const events: EventEnvelope[] = []
    const service = createThreadService(
      runtime,
      { rejection: () => undefined },
      (event) => events.push(event),
      undefined,
      registered,
    )
    service.setEnvironmentId('environment-1')
    const created = ProofResponseSchemas['session.create'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'create-1',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          providerId: 'opencode',
          workspaceId: '/workspace/project',
        },
      }),
    )
    const sent = ProofResponseSchemas['turn.send'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'send-1',
        name: 'turn.send',
        payload: {
          sessionId: created.payload.session.sessionId,
          threadId: created.payload.thread.threadId,
          text: 'Run',
        },
      }),
    )
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          name: 'turn.failed',
          payload: expect.objectContaining({
            turnId: sent.payload.turn.turnId,
            reason: 'authentication_required',
            action: 'sign_in',
            detail: hint,
          }),
        }),
      ),
    )
  })
})

describe('session summaries and paginated history', () => {
  const runtime = {
    ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-session', state: 'created' }),
    prompt: vi.fn(),
    cancel: vi.fn(),
  } as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>

  it('lists every summary, newest first, without transcripts', () => {
    const service = createThreadService(
      runtime,
      { rejection: () => undefined },
      vi.fn(),
      undefined,
      registered,
    )
    service.setEnvironmentId('environment-1')
    expect(service.summaries()).toEqual([])
    const created = ['a', 'b', 'c'].map(
      (requestId) =>
        ProofResponseSchemas['session.create'].parse(
          service.dispatch({
            type: 'command',
            requestId,
            name: 'session.create',
            payload: {
              environmentId: 'environment-1',
              providerId: 'opencode',
              workspaceId: '/workspace/project',
              title: requestId,
            },
          }),
        ).payload,
    )
    const sessions = service.summaries()
    expect(sessions).toHaveLength(3)
    expect(sessions[0]).toMatchObject({
      title: expect.any(String),
      status: 'idle',
      workspaceId: '/workspace/project',
      providerId: 'opencode',
    })
    expect(sessions[0]).not.toHaveProperty('messages')
    expect(sessions.map((session) => session.sessionId).sort()).toEqual(
      created.map((item) => item.session.sessionId).sort(),
    )
    // Nothing on the wire lists them: the environment snapshot is the sidebar.
    expect(
      service.dispatch({ type: 'command', requestId: 'list', name: 'session.list', payload: {} }),
    ).toBeUndefined()
  })

  it('opens a session as identities; the whole thread comes separately', async () => {
    const completing = {
      ...runtime,
      prompt: vi.fn().mockResolvedValue(undefined),
    }
    const service = createThreadService(
      completing,
      { rejection: () => undefined },
      vi.fn(),
      undefined,
      registered,
    )
    service.setEnvironmentId('environment-1')
    const created = ProofResponseSchemas['session.create'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'create-1',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          providerId: 'opencode',
          workspaceId: '/workspace/project',
          title: 'Chat',
        },
      }),
    ).payload
    for (const text of ['one', 'two', 'three']) {
      expect(
        service.dispatch({
          type: 'command',
          requestId: `send-${text}`,
          name: 'turn.send',
          payload: {
            sessionId: created.session.sessionId,
            threadId: created.thread.threadId,
            text,
          },
        }),
      ).toMatchObject({ type: 'response' })
      await vi.waitFor(() => {
        const page = service.threadState({
          sessionId: created.session.sessionId,
          threadId: created.thread.threadId,
        })!
        expect(page.turns.every((turn) => turn.state !== 'running')).toBe(true)
        expect(
          page.messages.some(
            (message) => message.content[0]?.type === 'text' && message.content[0].text === text,
          ),
        ).toBe(true)
      })
    }

    const opened = ProofResponseSchemas['session.open'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'open-1',
        name: 'session.open',
        payload: { sessionId: created.session.sessionId },
      }),
    ).payload
    expect(opened.session).toMatchObject({
      sessionId: created.session.sessionId,
      title: 'Chat',
      status: 'idle',
      providerId: 'opencode',
    })
    expect(opened.threads).toEqual([created.thread])
    expect(opened).not.toHaveProperty('messages')

    const thread = service.threadState({
      sessionId: created.session.sessionId,
      threadId: created.thread.threadId,
    })!
    expect(
      thread.messages
        .filter((message) => message.role === 'user')
        .map((message) => message.content[0]),
    ).toEqual([
      { type: 'text', text: 'one' },
      { type: 'text', text: 'two' },
      { type: 'text', text: 'three' },
    ])
  })
})

describe('persistence failures on the provider path', () => {
  it('reports a failed write and still settles the turn in memory', async () => {
    const runtime = {
      ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-session', state: 'created' }),
      prompt: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn(),
    } as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>
    const failures: string[] = []
    const service = createThreadService(
      runtime,
      { rejection: () => undefined },
      (event) => {
        if (event.name === 'turn.completed') throw new Error('disk full')
      },
      undefined,
      registered,
      { onPersistenceError: (_error, eventName) => failures.push(eventName) },
    )
    service.setEnvironmentId('environment-1')
    const created = ProofResponseSchemas['session.create'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'create',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          workspaceId: '/workspace/project',
          providerId: 'opencode',
        },
      }),
    ).payload
    const target = { sessionId: created.session.sessionId, threadId: created.thread.threadId }
    const sent = ProofResponseSchemas['turn.send'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'send',
        name: 'turn.send',
        payload: { ...target, text: 'hello' },
      }),
    ).payload
    await vi.waitFor(() => expect(failures).toEqual(['turn.completed']))
    expect(service.threadState(target)).toMatchObject({
      turns: [{ turnId: sent.turn.turnId, state: 'completed' }],
    })
    expect(service.summaries()).toMatchObject([
      { sessionId: created.session.sessionId, status: 'idle' },
    ])
  })
})

describe('explicit session creation', () => {
  const input = {
    environmentId: 'environment-1',
    workspaceId: '/workspace/project',
    providerId: 'opencode',
  }
  function setup(
    resolve: WorkspaceRuntimeResolver = registered,
    options: Parameters<typeof createThreadService>[5] = {},
  ) {
    const runtime = {
      ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-1', state: 'created' }),
      prompt: vi.fn().mockReturnValue(new Promise(() => undefined)),
      cancel: vi.fn(),
    }
    const events: EventEnvelope[] = []
    const service = createThreadService(
      runtime as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>,
      { rejection: () => undefined },
      (event) => events.push(event),
      undefined,
      resolve,
      options,
    )
    service.setEnvironmentId(input.environmentId)
    const create = (payload: import('@openmanager/protocol/node').CommandEnvelope['payload']) =>
      service.dispatch({ type: 'command', name: 'session.create', requestId: 'create', payload })
    return { service, runtime, events, create }
  }

  it.each([
    [{ ...input, environmentId: 'other' }, 'validation'],
    [{ ...input, workspaceId: 'unknown' }, 'not_found'],
    [{ ...input, providerId: 'claude' }, 'validation'],
    [{ ...input, firstMessage: '' }, 'validation'],
    [{ workspaceId: input.workspaceId }, 'validation'],
  ])('rejects invalid creation without leaving a session: %j', async (payload, code) => {
    const { service, runtime, events, create } = setup()
    expect(create(payload)).toMatchObject({ type: 'error', error: { code } })
    expect(service.summaries()).toMatchObject([])
    await Promise.resolve()
    expect(runtime.ensureSession).not.toHaveBeenCalled()
    expect(events).toEqual([])
  })

  it('recovers from a throwing workspace resolver without runtime work', async () => {
    const { create, runtime } = setup(() => {
      throw new Error('folder disappeared')
    })
    expect(create(input)).toMatchObject({ type: 'error', error: { code: 'not_found' } })
    await Promise.resolve()
    expect(runtime.ensureSession).not.toHaveBeenCalled()
  })

  it('uses the requested offered provider and starts the first turn in the create response', async () => {
    const { create, runtime, service, events } = setup(() => ({
      providerId: 'unused-default',
      providers: ['opencode'],
      cwd: '/workspace/project',
    }))
    const created = ProofResponseSchemas['session.create'].parse(
      create({ ...input, firstMessage: 'Hello' }),
    ).payload
    expect(created.firstTurn).toMatchObject({
      turn: { threadId: created.thread.threadId, state: 'running' },
      userMessage: { content: [{ type: 'text', text: 'Hello' }] },
    })
    await vi.waitFor(() => expect(runtime.prompt).toHaveBeenCalledTimes(1))
    expect(runtime.ensureSession).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'opencode' }),
    )
    expect(runtime.prompt).toHaveBeenCalledWith(
      expect.objectContaining({ userMessageId: created.firstTurn!.userMessage.messageId }),
    )
    expect(
      service.threadState({
        sessionId: created.session.sessionId,
        threadId: created.thread.threadId,
      }),
    ).toMatchObject({
      turns: [created.firstTurn!.turn],
      messages: [created.firstTurn!.userMessage],
    })
    expect(events).toContainEqual(
      expect.objectContaining({
        name: 'session.created',
        scope: { type: 'environment', environmentId: input.environmentId },
      }),
    )
  })

  it('does not start an orphan runtime when the workspace disappears before the first turn', async () => {
    let resolutions = 0
    const { create, runtime, events } = setup((id) =>
      ++resolutions === 1 ? registered(id) : undefined,
    )
    expect(create({ ...input, firstMessage: 'Hello' })).toMatchObject({
      type: 'error',
      error: { code: 'not_found' },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(runtime.ensureSession).not.toHaveBeenCalled()
    expect(runtime.prompt).not.toHaveBeenCalled()
    // The session was announced before the first turn, so its removal is too.
    expect(events.map((event) => event.name)).toEqual([
      'session.created',
      'thread.created',
      'session.deleted',
    ])
  })

  it('files the draft picks before the provider starts and runs the first turn in its mode', async () => {
    const order: string[] = []
    const preference = { modelId: 'opus', configValues: { effort: 'high' } }
    const launchPreference = vi.fn(() => {
      order.push('filed')
      return preference
    })
    const seedSessionComposer = vi.fn(() => void order.push('seeded'))
    const { create, runtime } = setup(registered, { launchPreference, seedSessionComposer })
    runtime.ensureSession.mockImplementation(async () => {
      order.push('started')
      return { sessionId: 'provider-1', state: 'created' }
    })
    const created = ProofResponseSchemas['session.create'].parse(
      create({ ...input, firstMessage: 'Plan it', preference, modeId: 'plan' }),
    ).payload
    expect(launchPreference).toHaveBeenCalledWith(input.workspaceId, 'opencode', preference)
    // The draft's mode too: the process starts in it (Codex restores it on
    // `thread/start`), not in the provider's default until the turn sets it.
    expect(seedSessionComposer).toHaveBeenCalledWith(created.session.sessionId, {
      ...preference,
      modeId: 'plan',
    })
    await vi.waitFor(() => expect(runtime.prompt).toHaveBeenCalledTimes(1))
    expect(order).toEqual(['filed', 'seeded', 'started'])
    // The same path a plan build takes: the mode is set on the live session
    // before the prompt, and a mode that cannot be set fails the turn.
    expect(runtime.prompt).toHaveBeenCalledWith(
      expect.objectContaining({
        desiredConfig: { modeId: 'plan' },
        userMessageId: created.firstTurn!.userMessage.messageId,
      }),
    )
  })

  it('prompts without a mode of its own when the create names none', async () => {
    const { create, runtime } = setup()
    create({ ...input, firstMessage: 'Hello' })
    await vi.waitFor(() => expect(runtime.prompt).toHaveBeenCalledTimes(1))
    expect(runtime.prompt.mock.calls[0]![0]).not.toHaveProperty('desiredConfig')
  })

  it('refuses picks it cannot file rather than start on something else', async () => {
    for (const [options, code] of [
      [{}, 'capability_missing'],
      [
        {
          launchPreference: () => {
            throw new Error('disk full')
          },
        },
        'unavailable',
      ],
    ] as const) {
      const { create, runtime, events } = setup(registered, options)
      expect(
        create({ ...input, firstMessage: 'Hello', preference: { modelId: 'opus' } }),
      ).toMatchObject({ type: 'error', error: { code } })
      await Promise.resolve()
      expect(runtime.ensureSession).not.toHaveBeenCalled()
      expect(events).toEqual([])
    }
  })

  it('keeps each concurrent launch on its own picks', async () => {
    // One shared preference, as the composer service keeps it per workspace.
    let shared: Record<string, unknown> = {}
    const selections = new Map<string, unknown>()
    const { create, runtime } = setup(registered, {
      launchPreference: (_workspaceId, _providerId, picks) => (shared = { ...shared, ...picks }),
      seedSessionComposer: (sessionId, selection) => selections.set(sessionId, selection),
    })
    const first = ProofResponseSchemas['session.create'].parse(
      create({ ...input, firstMessage: 'A', preference: { modelId: 'opus' } }),
    ).payload
    // The second draft files its pick before the first provider has started.
    const second = ProofResponseSchemas['session.create'].parse(
      create({ ...input, firstMessage: 'B', preference: { modelId: 'sonnet' } }),
    ).payload
    expect(runtime.ensureSession).not.toHaveBeenCalled()
    expect(shared).toEqual({ modelId: 'sonnet' })
    // Each session already owns the model its draft showed.
    expect(selections.get(first.session.sessionId)).toEqual({ modelId: 'opus' })
    expect(selections.get(second.session.sessionId)).toEqual({ modelId: 'sonnet' })
  })

  it('seeds a launch with no picks from the preference it launched on', () => {
    const seedSessionComposer = vi.fn()
    const { create } = setup(registered, {
      launchPreference: () => ({ modelId: 'opus', modeId: 'plan' }),
      seedSessionComposer,
    })
    const created = ProofResponseSchemas['session.create'].parse(
      create({ ...input, firstMessage: 'Hello' }),
    ).payload
    // Mode is not seeded: the provider's live mode is what the session shows.
    expect(seedSessionComposer).toHaveBeenCalledWith(created.session.sessionId, {
      modelId: 'opus',
    })
  })

  describe('images a draft uploaded for its workspace', () => {
    const context = { clientId: 'owner', command: 'session.create' }
    const heldStore = (overrides: Record<string, unknown> = {}) => ({
      claimable: vi.fn(() => true),
      claim: vi.fn(() => true),
      release: vi.fn(),
      get: vi.fn(() => undefined),
      ...overrides,
    })
    const createWith = (
      service: ReturnType<typeof createThreadService>,
      payload: Record<string, unknown>,
      withContext = true,
    ) =>
      service.dispatch(
        {
          type: 'command',
          name: 'session.create',
          requestId: 'create',
          payload: { ...input, firstMessage: '', artifactIds: ['artifact-1'], ...payload },
        },
        withContext ? context : undefined,
      )

    it('refuses ids it cannot claim before announcing anything', async () => {
      const artifacts = heldStore({ claimable: vi.fn(() => false) })
      const { service, runtime, events } = setup(registered, {
        artifacts: artifacts as unknown as ArtifactStore,
      })
      expect(createWith(service, {})).toMatchObject({
        type: 'error',
        error: { code: 'not_found', message: expect.stringContaining('Attach them again') },
      })
      // No draft named: only this client's own uploads would do.
      expect(artifacts.claimable).toHaveBeenCalledWith(['artifact-1'], {
        clientId: 'owner',
        shared: [],
      })
      expect(artifacts.claim).not.toHaveBeenCalled()
      await Promise.resolve()
      expect(runtime.ensureSession).not.toHaveBeenCalled()
      expect(events).toEqual([])
    })

    it('refuses images when it cannot tell who is asking', () => {
      const { service, events } = setup(registered, {
        artifacts: heldStore() as unknown as ArtifactStore,
      })
      expect(createWith(service, {}, false)).toMatchObject({
        type: 'error',
        error: { code: 'capability_missing' },
      })
      expect(events).toEqual([])
    })

    it('hands the images back when the first turn cannot start', async () => {
      // Claimed, but the turn's own lookup fails: the send refuses it.
      const artifacts = heldStore()
      const { service, events } = setup(registered, {
        artifacts: artifacts as unknown as ArtifactStore,
      })
      expect(createWith(service, { firstMessage: 'Look' })).toMatchObject({
        type: 'error',
        error: { code: 'not_found' },
      })
      const sessionId = (events[0] as unknown as { payload: { session: { sessionId: string } } })
        .payload.session.sessionId
      expect(artifacts.claim).toHaveBeenCalledWith(['artifact-1'], {
        workspaceId: input.workspaceId,
        clientId: 'owner',
        sessionId,
        shared: [],
      })
      expect(artifacts.release).toHaveBeenCalledWith(['artifact-1'], sessionId)
      expect(events.map((event) => event.name)).toEqual([
        'session.created',
        'thread.created',
        'session.deleted',
      ])
    })

    it('rolls the session back when another launch claimed the images first', () => {
      const artifacts = heldStore({ claim: vi.fn(() => false) })
      const { service, events } = setup(registered, {
        artifacts: artifacts as unknown as ArtifactStore,
      })
      expect(createWith(service, {})).toMatchObject({
        type: 'error',
        error: { code: 'not_found' },
      })
      expect(artifacts.release).not.toHaveBeenCalled()
      expect(events.map((event) => event.name)).toEqual([
        'session.created',
        'thread.created',
        'session.deleted',
      ])
    })
  })

  it('refuses a mode with no first message to run it on', async () => {
    const { create, runtime, events } = setup()
    expect(create({ ...input, modeId: 'plan' })).toMatchObject({
      type: 'error',
      error: { code: 'validation' },
    })
    await Promise.resolve()
    expect(runtime.ensureSession).not.toHaveBeenCalled()
    expect(events).toEqual([])
  })
})

describe('sends deduplicated by command id', () => {
  const input = {
    environmentId: 'environment-1',
    workspaceId: '/workspace/project',
    providerId: 'opencode',
  }

  function setup(
    options: Parameters<typeof createThreadService>[5] = {},
    resolve: WorkspaceRuntimeResolver = registered,
  ) {
    const runtime = {
      ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-1', state: 'created' }),
      prompt: vi.fn().mockReturnValue(new Promise(() => undefined)),
      cancel: vi.fn(),
    }
    const events: EventEnvelope[] = []
    const service = createThreadService(
      runtime as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>,
      { rejection: () => undefined },
      (event) => events.push(event),
      undefined,
      (workspaceId, context) => resolve(workspaceId, context),
      options,
    )
    service.setEnvironmentId(input.environmentId)
    const created = ProofResponseSchemas['session.create'].parse(
      service.dispatch({
        type: 'command',
        name: 'session.create',
        requestId: 'create',
        payload: input,
      }),
    ).payload
    const send = (commandId: string | undefined, text = 'hello', requestId = 'send') =>
      service.dispatch({
        type: 'command',
        name: 'turn.send',
        requestId,
        payload: {
          sessionId: created.session.sessionId,
          threadId: created.thread.threadId,
          text,
          ...(commandId ? { commandId } : {}),
        },
      })
    return { service, runtime, events, created, send }
  }

  it('answers a repeated command id with the turn it already started', async () => {
    const { runtime, send } = setup()
    const first = ProofResponseSchemas['turn.send'].parse(send('cmd-1')).payload
    expect(first.commandId).toBe('cmd-1')
    await vi.waitFor(() => expect(runtime.prompt).toHaveBeenCalledTimes(1))

    // The retry lands while the first turn is still running: it must replay,
    // not collide with it.
    const retry = ProofResponseSchemas['turn.send'].parse(send('cmd-1', 'hello', 'send-2')).payload
    expect(retry).toEqual(first)
    expect(runtime.prompt).toHaveBeenCalledTimes(1)
    // A different send during the same running turn is still a conflict.
    expect(send('cmd-2', 'other', 'send-3')).toMatchObject({
      type: 'error',
      error: { code: 'conflict' },
    })
  })

  it('refuses to replay a send whose workspace the caller cannot reach', async () => {
    let reachable = true
    const { send, runtime } = setup({}, (workspaceId) =>
      reachable ? registered(workspaceId) : undefined,
    )
    const first = ProofResponseSchemas['turn.send'].parse(send('cmd-1')).payload
    await vi.waitFor(() => expect(runtime.prompt).toHaveBeenCalledTimes(1))

    reachable = false
    // The stored turn carries the prompt, so the access check has to come
    // before the replay rather than after it.
    expect(send('cmd-1', 'hello', 'send-2')).toMatchObject({
      type: 'error',
      error: { code: 'not_found' },
    })
    expect(JSON.stringify(send('cmd-1', 'hello', 'send-3'))).not.toContain(
      first.userMessage.messageId,
    )
  })

  it('mints a command id for a client that sends none', async () => {
    const { send } = setup()
    const started = ProofResponseSchemas['turn.send'].parse(send(undefined)).payload
    expect(started.commandId).toEqual(expect.any(String))
  })

  it('stamps the provider identity alone: no time moves, and a row on another provider is refused', async () => {
    const { database } = await createDatabase()
    const events = createPersistentEventService(database, vi.fn(), {})
    let resolveStart!: (value: { sessionId: string; state: 'created' }) => void
    const runtime = {
      ensureSession: vi
        .fn()
        .mockImplementation(() => new Promise((resolve) => (resolveStart = resolve))),
      prompt: vi.fn().mockReturnValue(new Promise(() => undefined)),
      cancel: vi.fn(),
    }
    const service = createThreadService(
      runtime as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>,
      { rejection: () => undefined },
      (event) => events.append(event),
      undefined,
      registered,
      { database, flush: events.flush, appendAtomic: events.appendAtomic },
    )
    service.setEnvironmentId(input.environmentId)
    const create = (requestId: string) =>
      ProofResponseSchemas['session.create'].parse(
        service.dispatch({ type: 'command', name: 'session.create', requestId, payload: input }),
      ).payload
    const row = (sessionId: string) =>
      database
        .prepare(
          'SELECT provider_id, provider_session_id, updated_at FROM sessions WHERE session_id = ?',
        )
        .get(sessionId) as
        | { provider_id: string; provider_session_id: string | null; updated_at: number }
        | undefined

    const created = create('create-1')
    await vi.waitFor(() => expect(runtime.ensureSession).toHaveBeenCalledTimes(1))
    const before = row(created.session.sessionId)!
    expect(before).toMatchObject({ provider_session_id: null })
    resolveStart({ sessionId: 'provider-1', state: 'created' })
    await service.resolveRuntimeSession(created.session.sessionId)
    // Host-private: the identity lands, and nothing a client sees moves.
    expect(row(created.session.sessionId)).toEqual({ ...before, provider_session_id: 'provider-1' })
    expect(before.updated_at).toBe(Date.parse(created.announcedAt!))

    // The row names the provider `session.created` wrote; the stamp never rewrites it.
    const other = create('create-2')
    await vi.waitFor(() => expect(runtime.ensureSession).toHaveBeenCalledTimes(2))
    database
      .prepare("UPDATE sessions SET provider_id = 'cursor' WHERE session_id = ?")
      .run(other.session.sessionId)
    resolveStart({ sessionId: 'provider-2', state: 'created' })
    await expect(service.resolveRuntimeSession(other.session.sessionId)).rejects.toThrow(
      /no row on provider opencode/,
    )
    expect(row(other.session.sessionId)).toBeUndefined()
  })

  it('persists one turn.started per command id', async () => {
    const { database } = await createDatabase()
    const publish = vi.fn()
    const events = createPersistentEventService(database, publish, {})
    const runtime = {
      ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-1', state: 'created' }),
      prompt: vi.fn().mockReturnValue(new Promise(() => undefined)),
      cancel: vi.fn(),
    }
    const build = (resolve: WorkspaceRuntimeResolver = registered) => {
      const service = createThreadService(
        runtime as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>,
        { rejection: () => undefined },
        (event) => events.append(event),
        undefined,
        resolve,
        {
          database,
          flush: events.flush,
          appendAtomic: (batch, options) => events.appendAtomic(batch, options),
        },
      )
      service.setEnvironmentId(input.environmentId)
      return service
    }
    const service = build()
    const created = ProofResponseSchemas['session.create'].parse(
      service.dispatch({
        type: 'command',
        name: 'session.create',
        requestId: 'create',
        payload: input,
      }),
    ).payload
    const send = (service: ReturnType<typeof build>, requestId: string) =>
      service.dispatch({
        type: 'command',
        name: 'turn.send',
        requestId,
        payload: {
          sessionId: created.session.sessionId,
          threadId: created.thread.threadId,
          text: 'hello',
          commandId: 'cmd-1',
        },
      })
    const first = ProofResponseSchemas['turn.send'].parse(send(service, 'send-1')).payload
    await vi.waitFor(() => expect(runtime.prompt).toHaveBeenCalledTimes(1))

    // A restart: nothing about this thread is left in memory, so the retry is
    // answered from the log alone.
    const restarted = build()
    const replayed = ProofResponseSchemas['turn.send'].parse(send(restarted, 'send-2')).payload
    expect(replayed).toEqual(first)
    expect(runtime.prompt).toHaveBeenCalledTimes(1)

    // A retry that crosses a restart into a thread already loaded again: its
    // own map is empty, and the log still answers.
    const reloaded = build()
    reloaded.dispatch({
      type: 'command',
      name: 'session.open',
      requestId: 'open',
      payload: { sessionId: created.session.sessionId },
    })
    const again = ProofResponseSchemas['turn.send'].parse(send(reloaded, 'send-4')).payload
    expect(again).toEqual(first)
    expect(runtime.prompt).toHaveBeenCalledTimes(1)

    // Same retry, but the restarted service cannot reach the workspace: the
    // durable lookup must be refused before it reads the prompt back.
    const denied = build(() => undefined)
    const refused = send(denied, 'send-3')
    expect(refused).toMatchObject({ type: 'error', error: { code: 'not_found' } })
    expect(JSON.stringify(refused)).not.toContain(first.userMessage.messageId)

    events.flush()
    expect(database.prepare('SELECT count(*) AS count FROM turns').get()).toEqual({ count: 1 })
    expect(
      database.prepare('SELECT command_id FROM turns WHERE turn_id = ?').get(first.turn.turnId),
    ).toEqual({ command_id: 'cmd-1' })
    expect(
      database.prepare("SELECT count(*) AS count FROM messages WHERE role = 'user'").get(),
    ).toEqual({ count: 1 })
    expect(
      publish.mock.calls.filter(([record]) => record.event.name === 'turn.started'),
    ).toHaveLength(1)
    events.close()
  })
})

describe('durable session lifecycle', () => {
  function setup(onPersistenceError?: (error: unknown, eventName: string) => void) {
    const database = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true })
    runMigrations(database, MIGRATIONS)
    database.exec(
      "INSERT INTO workspaces (workspace_id, name, path, created_at, updated_at) VALUES ('/workspace/project', 'Project', '/workspace/project', 1, 1)",
    )
    const published: EventEnvelope[] = []
    // A transient failure a test can switch on: commits that hold a matching
    // event fail as a full disk would, so the batcher keeps and retries them.
    let failing: ((records: readonly DurableEvent[]) => boolean) | undefined
    const events = createPersistentEventService(
      database,
      (record) => published.push(record.event),
      {
        beforeCommit: (records) => {
          if (failing?.(records)) throw new Error('disk full')
        },
      },
    )
    const runtime = {
      ensureSession: vi
        .fn()
        .mockResolvedValue({ sessionId: 'provider-persisted', state: 'loaded' }),
      prompt: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn().mockResolvedValue(undefined),
    }
    // A new service on the same rows is a new process: it boots as the host
    // does, closing what the last one left open (db/boot-reconcile.ts).
    const fresh = (onPersistenceError?: (error: unknown, eventName: string) => void) => {
      events.flush()
      reconcileAfterRestart(database, events.repository, 'environment-1')
      const service = createThreadService(
        runtime as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>,
        { rejection: () => undefined },
        events.append,
        undefined,
        registered,
        {
          database,
          flush: events.flush,
          appendAtomic: events.appendAtomic,
          finalizeNow: events.finalizeNow,
          ...(onPersistenceError ? { onPersistenceError } : {}),
        },
      )
      service.setEnvironmentId('environment-1')
      return service
    }
    const dispatch = (
      service: ReturnType<typeof fresh>,
      name: string,
      payload: CommandEnvelope['payload'],
    ) => service.dispatch({ type: 'command', requestId: name.replaceAll('.', '-'), name, payload })
    const service = fresh(onPersistenceError)
    const created = ProofResponseSchemas['session.create'].parse(
      dispatch(service, 'session.create', {
        environmentId: 'environment-1',
        workspaceId: '/workspace/project',
        providerId: 'opencode',
        title: 'Original',
      }),
    ).payload
    return {
      database,
      published,
      events,
      runtime,
      fresh,
      service,
      created,
      dispatch,
      failCommits: (when?: (records: readonly DurableEvent[]) => boolean) => {
        failing = when
      },
      close: () => {
        events.close()
        database.close()
      },
    }
  }

  type Harness = ReturnType<typeof setup>

  it('refuses a send beside a turn the rows hold open, and interrupts that turn by writing its end', async () => {
    const h = setup()
    try {
      h.runtime.prompt.mockReturnValue(new Promise(() => undefined))
      const target = h.created.thread
      const sent = ProofResponseSchemas['turn.send'].parse(
        h.dispatch(h.service, 'turn.send', { ...target, text: 'Long work' }),
      ).payload
      // The provider session is stamped, so a restart can open it again.
      await h.service.resolveRuntimeSession(target.sessionId)
      h.events.flush()
      // The next boot cannot recover this turn (docs/sync-foundations.md §4.1 point 4).
      h.database.exec(`CREATE TEMP TRIGGER refuse_recovery BEFORE UPDATE OF state ON turns
        WHEN new.state = 'interrupted' BEGIN SELECT RAISE(ABORT, 'boom'); END`)
      const restarted = h.fresh()
      expect(h.database.prepare('SELECT state FROM turns').get()).toEqual({ state: 'running' })
      h.dispatch(restarted, 'session.open', { sessionId: target.sessionId })
      expect(h.dispatch(restarted, 'turn.send', { ...target, text: 'Another' })).toMatchObject({
        type: 'error',
        error: { code: 'conflict' },
      })
      // While the turn's end still cannot be written, the interrupt says so.
      expect(
        h.dispatch(restarted, 'turn.interrupt', { ...target, turnId: sent.turn.turnId }),
      ).toMatchObject({ type: 'error', error: { code: 'unavailable' } })
      expect(h.database.prepare('SELECT state FROM turns').get()).toEqual({ state: 'running' })
      // Nothing of the failed write is kept to retry later.
      h.events.flush()
      expect(h.database.prepare('SELECT state FROM turns').get()).toEqual({ state: 'running' })
      h.database.exec('DROP TRIGGER refuse_recovery')
      expect(
        h.dispatch(restarted, 'turn.interrupt', { ...target, turnId: sent.turn.turnId }),
      ).toMatchObject({ type: 'response', payload: { turnId: sent.turn.turnId } })
      expect(h.database.prepare('SELECT state, interrupted_by FROM turns').get()).toEqual({
        state: 'interrupted',
        interrupted_by: 'user',
      })
    } finally {
      h.close()
    }
  })

  it('persists an idle process crash once, ignores expected exits, and recovers on the next prompt', async () => {
    const h = setup()
    try {
      await vi.waitFor(() => expect(h.runtime.ensureSession).toHaveBeenCalled())
      const exit = {
        providerId: 'opencode' as const,
        threadId: h.created.thread.threadId,
        workspaceId: '/workspace/project',
        sessionId: 'provider-persisted',
        id: 'exit',
        seq: 1,
        timestamp: new Date().toISOString(),
        category: 'lifecycle' as const,
        event: 'process_exited' as const,
        data: { exitCode: 1, expected: true },
      }
      h.service.onRuntimeEvent(exit)
      const status = () =>
        h.database
          .prepare('SELECT status FROM sessions WHERE session_id = ?')
          .get(h.created.session.sessionId)
      expect(status()).toEqual({ status: 'idle' })
      h.service.onRuntimeEvent({ ...exit, data: { ...exit.data, expected: false } })
      h.service.onRuntimeEvent({ ...exit, data: { ...exit.data, expected: false } })
      expect(status()).toEqual({ status: 'error' })
      expect(h.published.filter((event) => event.name === 'session.updated')).toHaveLength(1)
      h.dispatch(h.service, 'turn.send', { ...h.created.thread, text: 'Try again' })
      expect(status()).toEqual({ status: 'running' })
      await vi.waitFor(() => expect(status()).toEqual({ status: 'idle' }))
    } finally {
      h.close()
    }
  })

  it('shows a completed turn as done until someone acknowledges it', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      const summary = () => h.service.summaries()[0]
      expect(summary()).toMatchObject({ sessionId, status: 'idle', doneAt: null })

      h.dispatch(h.service, 'turn.send', { ...h.created.thread, text: 'Finish this' })
      await vi.waitFor(() => expect(summary()).toMatchObject({ status: 'idle' }))
      h.events.flush()
      const doneAt = summary()!.doneAt
      expect(doneAt).toEqual(expect.any(String))
      expect(h.published.filter((event) => event.name === 'session.updated').at(-1)).toMatchObject({
        payload: { sessionId, status: 'idle', doneAt },
      })

      const updates = () => h.published.filter((event) => event.name === 'session.updated').length
      expect(
        ProofResponseSchemas['session.acknowledge'].parse(
          h.dispatch(h.service, 'session.acknowledge', { sessionId }),
        ).payload,
      ).toBeNull()
      h.events.flush()
      expect(summary()).toMatchObject({ sessionId, doneAt: null })
      expect(h.published.at(-1)).toMatchObject({
        name: 'session.updated',
        payload: { sessionId, doneAt: null },
      })

      // A second client opening it has nothing left to clear, so it adds no noise.
      const before = updates()
      h.dispatch(h.service, 'session.acknowledge', { sessionId })
      h.events.flush()
      expect(updates()).toBe(before)
      expect(h.dispatch(h.service, 'session.acknowledge', { sessionId: 'missing' })).toMatchObject({
        type: 'error',
        error: { code: 'not_found' },
      })
    } finally {
      h.close()
    }
  })

  /**
   * Drive the parent through a turn and hand it a provider subtask. That is
   * the only path that ever registers a child session, so every child test
   * goes through it rather than reaching into the service.
   */
  async function delegate(
    h: Harness,
    service: Harness['service'],
    runtimeMessageId: string,
    data: Record<string, unknown>,
  ) {
    const sent = ProofResponseSchemas['turn.send'].parse(
      h.dispatch(service, 'turn.send', { ...h.created.thread, text: 'Delegate' }),
    ).payload
    const base = {
      providerId: 'opencode' as const,
      threadId: h.created.thread.threadId,
      workspaceId: '/workspace/project',
      sessionId: 'provider-persisted',
      messageId: runtimeMessageId,
      timestamp: '2026-09-15T00:00:00Z',
    }
    service.onRuntimeEvent({
      ...base,
      id: `${runtimeMessageId}-start`,
      seq: 1,
      category: 'lifecycle',
      event: 'prompt_started',
      data: { prompt: 'Delegate', userMessageId: sent.userMessage.messageId },
    })
    await vi.waitFor(() => expect(h.runtime.prompt).toHaveBeenCalled())
    service.onRuntimeEvent({
      ...base,
      id: `${runtimeMessageId}-subtask`,
      seq: 2,
      category: 'session',
      event: 'subtask_update',
      data: { taskId: 'task-1', ...data },
    })
  }

  /** The one child row, as the projection wrote it. */
  const childRow = (h: Harness) =>
    h.database
      .prepare(
        `SELECT session_id, parent_session_id, provider_session_id, workspace_id, title
         FROM sessions WHERE parent_session_id IS NOT NULL`,
      )
      .get() as
      | {
          session_id: string
          parent_session_id: string
          provider_session_id: string
          workspace_id: string
          title: string | null
        }
      | undefined

  const sessionCount = (h: Harness) =>
    Number(
      (h.database.prepare('SELECT COUNT(*) AS count FROM sessions').get() as { count: number })
        .count,
    )

  const listed = (_h: Harness, service: Harness['service']) => service.summaries()

  it('files a provider child session under its parent exactly once, across a restart', async () => {
    const h = setup()
    h.runtime.prompt.mockImplementation(() => new Promise(() => undefined))
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)

      // A subtask is filed as a child at once; until the provider names a
      // session of its own the child has no identity.
      await delegate(h, h.service, 'assistant-1', { title: 'Anonymous work' })
      expect(sessionCount(h)).toBe(2)
      expect(childRow(h)).toMatchObject({
        parent_session_id: sessionId,
        provider_session_id: null,
        title: 'Anonymous work',
      })
      const filed = childRow(h)!

      h.published.length = 0
      h.service.onRuntimeEvent({
        providerId: 'opencode',
        threadId: h.created.thread.threadId,
        workspaceId: '/workspace/project',
        sessionId: 'provider-persisted',
        messageId: 'assistant-1',
        timestamp: '2026-09-15T00:00:01Z',
        id: 'assistant-1-subtask-named',
        seq: 3,
        category: 'session',
        event: 'subtask_update',
        data: { taskId: 'task-1', title: 'Explore the repo', childSessionId: 'provider-child' },
      })
      h.events.flush()

      // The same child, now with the provider's session and its own title.
      const child = childRow(h)!
      expect(child).toMatchObject({
        session_id: filed.session_id,
        parent_session_id: sessionId,
        provider_session_id: 'provider-child',
        workspace_id: '/workspace/project',
        title: 'Explore the repo',
      })
      expect(h.published.filter((event) => event.name === 'session.created')).toEqual([])
      expect(
        listed(h, h.service).find((item) => item.sessionId === child.session_id),
      ).toMatchObject({ parentSessionId: sessionId, workspaceId: '/workspace/project' })

      // The provider repeats the subtask; the same child must not be filed twice.
      h.service.onRuntimeEvent({
        providerId: 'opencode',
        threadId: h.created.thread.threadId,
        workspaceId: '/workspace/project',
        sessionId: 'provider-persisted',
        messageId: 'assistant-1',
        timestamp: '2026-09-15T00:00:02Z',
        id: 'assistant-1-subtask-repeat',
        seq: 4,
        category: 'session',
        event: 'subtask_update',
        data: { taskId: 'task-1', status: 'completed', childSessionId: 'provider-child' },
      })
      expect(sessionCount(h)).toBe(2)

      // A restart has no memory of the registration, so the lookup carries it.
      const restarted = h.fresh()
      expect(h.dispatch(restarted, 'session.open', { sessionId })).toMatchObject({
        type: 'response',
      })
      await restarted.resolveRuntimeSession(sessionId)
      await delegate(h, restarted, 'assistant-3', {
        title: 'Explore the repo',
        childSessionId: 'provider-child',
      })
      expect(sessionCount(h)).toBe(2)
      expect(childRow(h)?.session_id).toBe(child.session_id)
    } finally {
      h.close()
    }
  })

  it('resumes a child session from its own provider thread after a restart', async () => {
    const h = setup()
    h.runtime.prompt.mockImplementation(() => new Promise(() => undefined))
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      await delegate(h, h.service, 'assistant-1', {
        title: 'Explore the repo',
        childSessionId: 'provider-child',
      })
      const child = childRow(h)!

      const restarted = h.fresh()
      h.runtime.ensureSession.mockClear()
      expect(h.dispatch(restarted, 'session.open', { sessionId: child.session_id })).toMatchObject({
        payload: { session: { sessionId: child.session_id, parentSessionId: sessionId } },
      })
      await restarted.resolveRuntimeSession(child.session_id)
      // Loaded, never created: the runtime may not replace a sub-agent's session.
      expect(h.runtime.ensureSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionId: 'provider-child', load: 'require' }),
      )
    } finally {
      h.close()
    }
  })

  it('creates nothing for a sub-agent the agent forgot, keeps its identity, and refuses it for good', async () => {
    const h = setup()
    h.runtime.prompt.mockImplementation(() => new Promise(() => undefined))
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      await delegate(h, h.service, 'assistant-1', {
        title: 'Explore the repo',
        childSessionId: 'provider-child',
      })
      const child = childRow(h)!
      const restarted = h.fresh()
      h.runtime.ensureSession.mockRejectedValueOnce(
        new SessionUnknownError('opencode', 'provider-child'),
      )
      // The open is answered before the provider load; the load then fails.
      expect(h.dispatch(restarted, 'session.open', { sessionId: child.session_id })).toMatchObject({
        type: 'response',
      })
      await vi.waitFor(() =>
        expect(
          h.dispatch(restarted, 'session.open', { sessionId: child.session_id }),
        ).toMatchObject({
          error: {
            code: 'session_unrecoverable',
            message:
              "This chat's history lives in the agent and can't be reopened. Delete it to remove it.",
          },
        }),
      )
      expect(childRow(h)?.provider_session_id).toBe('provider-child')
      expect(ERROR_RETRY_POLICY.session_unrecoverable).toBe('never')
      // A legacy sub-agent row with no identity is refused before anything starts.
      h.database
        .prepare(
          `UPDATE sessions SET provider_session_id = NULL, subagent_id = NULL,
             subagent_origin = NULL, subagent_promptable = NULL
           WHERE session_id = ?`,
        )
        .run(child.session_id)
      h.runtime.ensureSession.mockClear()
      expect(h.dispatch(h.fresh(), 'session.open', { sessionId: child.session_id })).toMatchObject({
        error: { code: 'session_unrecoverable' },
      })
      expect(h.runtime.ensureSession).not.toHaveBeenCalled()
    } finally {
      h.close()
    }
  })

  it('deletes a child with its parent, cancelling the turn the child was running', async () => {
    const h = setup()
    h.runtime.prompt.mockImplementation(() => new Promise(() => undefined))
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      // Finished, so its own turn no longer holds the child a person can prompt.
      await delegate(h, h.service, 'assistant-1', {
        title: 'Explore the repo',
        childSessionId: 'provider-child',
        status: 'completed',
      })
      const child = childRow(h)!
      expect(h.dispatch(h.service, 'session.open', { sessionId: child.session_id })).toMatchObject({
        type: 'response',
      })
      const childThreadId = (
        h.database
          .prepare('SELECT thread_id FROM threads WHERE session_id = ?')
          .get(child.session_id) as { thread_id: string }
      ).thread_id
      expect(
        h.dispatch(h.service, 'turn.send', {
          sessionId: child.session_id,
          threadId: childThreadId,
          text: 'Child work',
        }),
      ).toMatchObject({ type: 'response' })
      await vi.waitFor(() =>
        expect(h.runtime.prompt).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 'provider-child' }),
        ),
      )

      h.published.length = 0
      h.runtime.cancel.mockClear()
      expect(h.dispatch(h.service, 'session.delete', { sessionId })).toMatchObject({
        type: 'response',
      })
      // Each row that goes is announced, the child before its parent.
      expect(sessionCount(h)).toBe(0)
      expect(h.database.prepare('SELECT COUNT(*) AS count FROM threads').get()).toMatchObject({
        count: 0,
      })
      expect(
        h.database
          .prepare('SELECT COUNT(*) AS count FROM event_streams WHERE session_id IS NOT NULL')
          .get(),
      ).toMatchObject({ count: 0 })
      expect(listed(h, h.service)).toEqual([])
      expect(h.published.filter((event) => event.name === 'session.deleted')).toMatchObject([
        { payload: { sessionId: child.session_id } },
        { payload: { sessionId } },
      ])
      await vi.waitFor(() =>
        expect(h.runtime.cancel).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 'provider-child' }),
        ),
      )
    } finally {
      h.close()
    }
  })

  it('leaves the parent listed when only the child is deleted', async () => {
    const h = setup()
    h.runtime.prompt.mockImplementation(() => new Promise(() => undefined))
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      await delegate(h, h.service, 'assistant-1', {
        title: 'Explore the repo',
        childSessionId: 'provider-child',
      })
      const child = childRow(h)!
      expect(
        h.dispatch(h.service, 'session.delete', { sessionId: child.session_id }),
      ).toMatchObject({ type: 'response' })
      expect(listed(h, h.service).map((item) => item.sessionId)).toEqual([sessionId])
      expect(childRow(h)).toBeUndefined()
    } finally {
      h.close()
    }
  })

  it('files no child when its create fails, and registers it with its identity on the next report', async () => {
    const onPersistenceError = vi.fn()
    const h = setup(onPersistenceError)
    const service = h.service
    h.runtime.prompt.mockImplementation(() => new Promise(() => undefined))
    try {
      const { sessionId } = h.created.session
      await service.resolveRuntimeSession(sessionId)

      const subtask = (id: string, seq: number) =>
        service.onRuntimeEvent({
          providerId: 'opencode',
          threadId: h.created.thread.threadId,
          workspaceId: '/workspace/project',
          sessionId: 'provider-persisted',
          messageId: 'assistant-1',
          timestamp: '2026-09-15T00:00:01Z',
          id,
          seq,
          category: 'session',
          event: 'subtask_update',
          data: { taskId: 'task-1', title: 'Explore the repo', childSessionId: 'provider-child' },
        })

      h.published.length = 0
      // The child's row, its thread and its identity are one write; refuse it.
      h.database.exec(`CREATE TEMP TRIGGER refuse_child BEFORE INSERT ON sessions
        WHEN NEW.parent_session_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
      try {
        await delegate(h, service, 'assistant-1', {
          title: 'Explore the repo',
          childSessionId: 'provider-child',
        })
      } finally {
        h.database.exec('DROP TRIGGER refuse_child')
      }
      h.events.flush()

      expect(onPersistenceError).toHaveBeenCalledWith(expect.any(Error), 'session.created')
      // Nothing became durable, so nothing was announced and nothing is taken back.
      expect(
        h.published.filter(
          (item) => item.name === 'session.created' || item.name === 'session.deleted',
        ),
      ).toEqual([])
      expect(listed(h, service).map((item) => item.sessionId)).toEqual([sessionId])
      expect(childRow(h)).toBeUndefined()

      // With the write working again the same child registers from scratch,
      // its identity stored by the write that created its row.
      subtask('assistant-1-subtask-retry', 4)
      h.events.flush()
      expect(sessionCount(h)).toBe(2)
      expect(childRow(h)).toMatchObject({
        parent_session_id: sessionId,
        provider_session_id: 'provider-child',
        title: 'Explore the repo',
      })
      expect(
        h.published.filter((item) => item.name === 'session.created'),
        'one create, and no later write of the identity',
      ).toHaveLength(1)
    } finally {
      h.close()
    }
  })

  it('does not refile a child the user deleted while the parent turn runs', async () => {
    const h = setup()
    h.runtime.prompt.mockImplementation(() => new Promise(() => undefined))
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      await delegate(h, h.service, 'assistant-1', {
        title: 'Explore the repo',
        childSessionId: 'provider-child',
      })
      const child = childRow(h)!
      expect(
        h.dispatch(h.service, 'session.delete', { sessionId: child.session_id }),
      ).toMatchObject({ type: 'response' })
      expect(sessionCount(h)).toBe(1)

      // The still-running parent turn reports the same subtask again.
      h.published.length = 0
      h.service.onRuntimeEvent({
        providerId: 'opencode',
        threadId: h.created.thread.threadId,
        workspaceId: '/workspace/project',
        sessionId: 'provider-persisted',
        messageId: 'assistant-1',
        timestamp: '2026-09-15T00:00:03Z',
        id: 'assistant-1-subtask-after-delete',
        seq: 5,
        category: 'session',
        event: 'subtask_update',
        data: { taskId: 'task-1', title: 'Explore the repo', childSessionId: 'provider-child' },
      })
      h.events.flush()
      expect(h.published.filter((item) => item.name === 'session.created')).toEqual([])
      expect(listed(h, h.service).map((item) => item.sessionId)).toEqual([sessionId])
      expect(childRow(h)).toBeUndefined()
      expect(sessionCount(h)).toBe(1)
    } finally {
      h.close()
    }
  })

  it('does not refile a child deleted by a service that never registered it', async () => {
    const h = setup()
    h.runtime.prompt.mockImplementation(() => new Promise(() => undefined))
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      await delegate(h, h.service, 'assistant-1', {
        title: 'Explore the repo',
        childSessionId: 'provider-child',
      })
      const child = childRow(h)!

      // The restart knows the child only from SQLite, never from registration.
      const restarted = h.fresh()
      expect(
        h.dispatch(restarted, 'session.delete', { sessionId: child.session_id }),
      ).toMatchObject({ type: 'response' })
      expect(sessionCount(h)).toBe(1)

      expect(h.dispatch(restarted, 'session.open', { sessionId })).toMatchObject({
        type: 'response',
      })
      await restarted.resolveRuntimeSession(sessionId)
      h.published.length = 0
      await delegate(h, restarted, 'assistant-restarted', {
        title: 'Explore the repo',
        childSessionId: 'provider-child',
      })
      h.events.flush()
      expect(h.published.filter((item) => item.name === 'session.created')).toEqual([])
      expect(listed(h, restarted).map((item) => item.sessionId)).toEqual([sessionId])
      expect(childRow(h)).toBeUndefined()
      expect(sessionCount(h)).toBe(1)
    } finally {
      h.close()
    }
  })

  it('renames live and SQLite-only sessions without loading a provider', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      for (const service of [h.service, h.fresh()]) {
        h.runtime.ensureSession.mockClear()
        expect(
          h.dispatch(service, 'session.rename', { sessionId, title: '  My title  ' }),
        ).toMatchObject({ payload: { session: { sessionId, title: 'My title' } } })
        expect(
          h.database
            .prepare('SELECT title, title_source, updated_at FROM sessions WHERE session_id = ?')
            .get(sessionId),
        ).toMatchObject({ title: 'My title', title_source: 'user', updated_at: expect.any(Number) })
        expect(h.published.at(-1)).toMatchObject({
          name: 'session.updated',
          scope: { type: 'environment' },
          payload: { sessionId, title: 'My title' },
        })
        expect(h.runtime.ensureSession).not.toHaveBeenCalled()
      }
    } finally {
      h.close()
    }
  })

  it('keeps a request whose write failed, because the retry writes it before its answer', async () => {
    const failures: string[] = []
    const h = setup((_error, eventName) => failures.push(eventName))
    try {
      await h.service.resolveRuntimeSession(h.created.session.sessionId)
      h.runtime.prompt.mockReturnValueOnce(new Promise(() => undefined))
      const sent = ProofResponseSchemas['turn.send'].parse(
        h.dispatch(h.service, 'turn.send', { ...h.created.thread, text: 'Go' }),
      ).payload
      const base = {
        providerId: 'opencode' as const,
        threadId: h.created.thread.threadId,
        workspaceId: '/workspace/project',
        sessionId: 'provider-persisted',
        messageId: 'assistant-1',
        timestamp: new Date().toISOString(),
      }
      h.service.onRuntimeEvent({
        ...base,
        id: 'started',
        seq: 1,
        category: 'lifecycle',
        event: 'prompt_started',
        data: { prompt: 'Go', userMessageId: sent.userMessage.messageId },
      })
      h.failCommits((records) =>
        records.some((record) => record.event.name === 'interaction.requested'),
      )
      h.service.onRuntimeEvent({
        ...base,
        id: 'asked',
        seq: 2,
        category: 'permission',
        event: 'permission_request',
        data: {
          requestId: 'provider-permission',
          sessionId: 'provider-persisted',
          toolCall: { toolCallId: 'tool-1', title: 'Run tests' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      })
      h.failCommits(undefined)
      expect(failures).toEqual(['interaction.requested'])
      expect(h.database.prepare('SELECT count(*) AS n FROM interactions').get()).toEqual({ n: 0 })
      // The answer comes; the batcher first writes the request it kept, then
      // the answer, in order, so memory and the rows agree again.
      h.service.onRuntimeEvent({
        ...base,
        id: 'settled',
        seq: 3,
        category: 'permission',
        event: 'permission_resolved',
        data: {
          requestId: 'provider-permission',
          outcome: { outcome: 'selected', optionId: 'allow' },
        },
      })
      h.events.flush()
      expect(failures).toEqual(['interaction.requested'])
      expect(h.database.prepare('SELECT state FROM interactions').all()).toEqual([
        { state: 'resolved' },
      ])
      expect(h.database.prepare('SELECT state FROM turns').get()).toEqual({ state: 'running' })
    } finally {
      h.close()
    }
  })

  it('keeps a second request that arrives while the write of the first is still failing', async () => {
    const failures: string[] = []
    const h = setup((_error, eventName) => failures.push(eventName))
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      h.runtime.prompt.mockReturnValueOnce(new Promise(() => undefined))
      const sent = ProofResponseSchemas['turn.send'].parse(
        h.dispatch(h.service, 'turn.send', { ...h.created.thread, text: 'Go' }),
      ).payload
      const base = {
        providerId: 'opencode' as const,
        threadId: h.created.thread.threadId,
        workspaceId: '/workspace/project',
        sessionId: 'provider-persisted',
        messageId: 'assistant-1',
        timestamp: new Date().toISOString(),
      }
      h.service.onRuntimeEvent({
        ...base,
        id: 'started',
        seq: 1,
        category: 'lifecycle',
        event: 'prompt_started',
        data: { prompt: 'Go', userMessageId: sent.userMessage.messageId },
      })
      const ask = (seq: number, requestId: string, toolCallId: string) =>
        h.service.onRuntimeEvent({
          ...base,
          id: `asked-${requestId}`,
          seq,
          category: 'permission',
          event: 'permission_request',
          data: {
            requestId,
            sessionId: 'provider-persisted',
            toolCall: { toolCallId, title: 'Run tests' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          },
        })
      const answer = (seq: number, requestId: string) =>
        h.service.onRuntimeEvent({
          ...base,
          id: `settled-${requestId}`,
          seq,
          category: 'permission',
          event: 'permission_resolved',
          data: { requestId, outcome: { outcome: 'selected', optionId: 'allow' } },
        })
      // Both requests arrive while no request can be written: the second
      // waits behind the first instead of being dropped from the write queue.
      h.failCommits((records) =>
        records.some((record) => record.event.name === 'interaction.requested'),
      )
      ask(2, 'permission-a', 'tool-1')
      ask(3, 'permission-b', 'tool-2')
      h.failCommits(undefined)
      expect(failures).toEqual(['interaction.requested', 'interaction.requested'])
      // Storage is back. The first answer leaves the turn waiting on the
      // second request, as memory says, and the rows hold that request too.
      answer(4, 'permission-a')
      h.events.flush()
      expect(failures).toHaveLength(2)
      expect(
        h.database.prepare('SELECT state FROM interactions ORDER BY created_at, rowid').all(),
      ).toEqual([{ state: 'resolved' }, { state: 'pending' }])
      expect(h.database.prepare('SELECT state FROM turns').get()).toEqual({ state: 'waiting' })
      // And nothing behind it is blocked.
      answer(5, 'permission-b')
      h.events.flush()
      expect(failures).toHaveLength(2)
      expect(h.database.prepare('SELECT state FROM interactions').all()).toEqual([
        { state: 'resolved' },
        { state: 'resolved' },
      ])
      expect(h.database.prepare('SELECT state FROM turns').get()).toEqual({ state: 'running' })
    } finally {
      h.close()
    }
  })

  it('answers an interaction only the log remembers as already resolved after a restart', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      // The turn stays open, as it would while the provider waits on the user.
      h.runtime.prompt.mockReturnValueOnce(new Promise(() => undefined))
      const sent = ProofResponseSchemas['turn.send'].parse(
        h.dispatch(h.service, 'turn.send', { ...h.created.thread, text: 'Go' }),
      ).payload
      const base = {
        providerId: 'opencode' as const,
        threadId: h.created.thread.threadId,
        workspaceId: '/workspace/project',
        sessionId: 'provider-persisted',
        messageId: 'assistant-1',
        timestamp: new Date().toISOString(),
      }
      h.service.onRuntimeEvent({
        ...base,
        id: 'started',
        seq: 1,
        category: 'lifecycle',
        event: 'prompt_started',
        data: { prompt: 'Go', userMessageId: sent.userMessage.messageId },
      })
      h.service.onRuntimeEvent({
        ...base,
        id: 'asked',
        seq: 2,
        category: 'permission',
        event: 'permission_request',
        data: {
          requestId: 'provider-permission',
          sessionId: 'provider-persisted',
          toolCall: { toolCallId: 'tool-1', title: 'Run tests' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      })
      h.events.flush()
      const { interaction_id: interactionId } = h.database
        .prepare('SELECT interaction_id FROM interactions')
        .get() as { interaction_id: string }
      const restarted = h.fresh()
      const respond = (id: string, target = h.created.thread) =>
        h.dispatch(restarted, 'interaction.respond', {
          ...target,
          response: {
            kind: 'permission',
            interactionId: id,
            outcome: { outcome: 'selected', optionId: 'allow' },
          },
        })
      // Its provider process died with the old host; nothing is left to answer.
      const conflict = { type: 'error', error: { code: 'conflict', details: { interactionId } } }
      const notFound = { type: 'error', error: { code: 'not_found' } }
      // A client that reconnected by replay answers without reopening the session.
      expect(respond(interactionId)).toMatchObject(conflict)
      expect(respond(interactionId, { ...h.created.thread, sessionId: 'another' })).toMatchObject(
        notFound,
      )
      expect(h.dispatch(restarted, 'session.open', { sessionId })).toMatchObject({
        type: 'response',
      })
      expect(respond(interactionId)).toMatchObject(conflict)
      expect(respond('never-raised')).toMatchObject(notFound)
    } finally {
      h.close()
    }
  })

  it('resumes the stored provider identity and status after restart and then sends a turn', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      // Reattaching stamps the row so the reattach is visible in the session list.
      expect(
        h.database.prepare('SELECT provider_session_id, updated_at FROM sessions').get(),
      ).toMatchObject({
        provider_session_id: 'provider-persisted',
        updated_at: expect.any(Number),
      })
      h.database.prepare("UPDATE sessions SET status = 'error'").run()
      const restarted = h.fresh()
      h.runtime.ensureSession.mockClear()
      h.published.length = 0
      expect(h.dispatch(restarted, 'session.open', { sessionId })).toMatchObject({
        payload: { session: { sessionId, status: 'error' }, threads: [h.created.thread] },
      })
      await restarted.resolveRuntimeSession(sessionId)
      expect(h.runtime.ensureSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sessionId: 'provider-persisted',
          threadId: h.created.thread.threadId,
        }),
      )
      expect(h.published.some((event) => event.name === 'session.created')).toBe(false)
      expect(
        h.dispatch(restarted, 'turn.send', { ...h.created.thread, text: 'Continue' }),
      ).toMatchObject({ type: 'response' })
      await vi.waitFor(() =>
        expect(h.runtime.prompt).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 'provider-persisted' }),
        ),
      )
      expect(h.database.prepare('SELECT COUNT(*) AS count FROM sessions').get()).toMatchObject({
        count: 1,
      })
    } finally {
      h.close()
    }
  })

  it.each([false, true])(
    'deletes messages, parts and session event logs (SQLite-only: %s)',
    async (restart) => {
      const h = setup()
      try {
        const { sessionId } = h.created.session
        await h.service.resolveRuntimeSession(sessionId)
        h.dispatch(h.service, 'turn.send', { ...h.created.thread, text: 'Saved message' })
        await vi.waitFor(() => expect(h.runtime.prompt).toHaveBeenCalled())
        const count = (table: string) =>
          Number(
            (
              h.database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
                count: number
              }
            ).count,
          )
        expect(count('messages')).toBeGreaterThan(0)
        expect(count('message_parts')).toBeGreaterThan(0)
        const before = count('event_log')
        expect(before).toBeGreaterThan(1)
        const scopedEventCount = () =>
          Number(
            (
              h.database
                .prepare(
                  "SELECT COUNT(*) AS count FROM event_log WHERE json_extract(event_json, '$.scope.sessionId') = ?",
                )
                .get(sessionId) as { count: number }
            ).count,
          )
        expect(scopedEventCount()).toBeGreaterThan(0)
        const service = restart ? h.fresh() : h.service
        expect(h.dispatch(service, 'session.delete', { sessionId })).toMatchObject({
          type: 'response',
          payload: null,
        })
        for (const table of ['sessions', 'threads', 'turns', 'messages', 'message_parts'])
          expect(count(table)).toBe(0)
        // Environment announcements survive for reconnect replay; scoped history cascades.
        expect(count('event_log')).toBeLessThan(before)
        expect(scopedEventCount()).toBe(0)
        expect(
          h.database
            .prepare('SELECT COUNT(*) AS count FROM event_streams WHERE session_id = ?')
            .get(sessionId),
        ).toMatchObject({ count: 0 })
        // Its only session gone, the workspace's recency falls back to none.
        expect(h.published.slice(-2)).toMatchObject([
          { name: 'session.deleted', payload: { sessionId } },
          { name: 'workspace.updated', payload: { workspace: { lastActivityAt: null } } },
        ])
        expect(h.dispatch(service, 'session.delete', { sessionId })).toMatchObject({
          error: { code: 'not_found' },
        })
      } finally {
        h.close()
      }
    },
  )

  it('cancels a running turn on delete and ignores its late completion', async () => {
    const h = setup()
    let finish!: () => void
    h.runtime.prompt.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      h.dispatch(h.service, 'turn.send', { ...h.created.thread, text: 'Running' })
      await vi.waitFor(() => expect(h.runtime.prompt).toHaveBeenCalled())
      expect(h.dispatch(h.service, 'session.delete', { sessionId })).toMatchObject({
        type: 'response',
      })
      await vi.waitFor(() =>
        expect(h.runtime.cancel).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 'provider-persisted' }),
        ),
      )
      const eventCount = h.published.length
      finish()
      await Promise.resolve()
      await Promise.resolve()
      expect(h.published).toHaveLength(eventCount)
      expect(
        h.dispatch(h.service, 'turn.send', { ...h.created.thread, text: 'Late' }),
      ).toMatchObject({ error: { code: 'not_found' } })
    } finally {
      h.close()
    }
  })

  it('names an untitled session from its first prompt and leaves later turns alone', async () => {
    const h = setup()
    try {
      // Settle the session the harness created, then give the untitled one its
      // own provider identity: the row is unique on (provider, provider session).
      await h.service.resolveRuntimeSession(h.created.session.sessionId)
      h.runtime.ensureSession.mockResolvedValue({
        sessionId: 'provider-untitled',
        state: 'created',
      })
      const untitled = ProofResponseSchemas['session.create'].parse(
        h.dispatch(h.service, 'session.create', {
          environmentId: 'environment-1',
          workspaceId: '/workspace/project',
          providerId: 'opencode',
        }),
      ).payload
      const { sessionId } = untitled.session
      await h.service.resolveRuntimeSession(sessionId)
      const stored = () =>
        h.database
          .prepare('SELECT title, title_source FROM sessions WHERE session_id = ?')
          .get(sessionId)
      expect(stored()).toMatchObject({ title: null, title_source: null })
      const titleEvents = () =>
        h.published
          .filter((event) => event.name === 'session.updated')
          .map((event) => ProofEventSchemas['session.updated'].parse(event))
          .filter((event) => event.payload.title !== undefined)

      const prompt = '  Port session   titles\n to the server  '
      h.dispatch(h.service, 'turn.send', { ...untitled.thread, text: prompt })
      h.events.flush()
      const expected = 'Port session titles to the server'
      expect(stored()).toMatchObject({ title: expected, title_source: 'fallback' })
      // Environment scope, so a sidebar that never opened the session still learns the name.
      expect(titleEvents()).toMatchObject([
        {
          scope: { type: 'environment' },
          payload: { sessionId, title: expected, titleSource: 'fallback' },
        },
      ])
      expect(listed(h, h.service).find((item) => item.sessionId === sessionId)).toMatchObject({
        title: expected,
        titleSource: 'fallback',
      })

      // Let each turn finalize, so no write lands after the database closes.
      const settled = () =>
        vi.waitFor(() =>
          expect(
            h.database.prepare("SELECT COUNT(*) AS count FROM turns WHERE state = 'running'").get(),
          ).toMatchObject({ count: 0 }),
        )
      await settled()
      // The session is named now, so a second prompt must not rename it.
      h.dispatch(h.service, 'turn.send', { ...untitled.thread, text: 'A different subject' })
      await settled()
      h.events.flush()
      expect(stored()).toMatchObject({ title: expected, title_source: 'fallback' })
      expect(titleEvents()).toHaveLength(1)
    } finally {
      h.close()
    }
  })

  it('lets a provider title replace the first-prompt fallback', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      h.service.onRuntimeEvent({
        providerId: 'opencode',
        threadId: h.created.thread.threadId,
        workspaceId: '/workspace/project',
        sessionId: 'provider-persisted',
        id: 'info',
        seq: 1,
        timestamp: new Date().toISOString(),
        category: 'session',
        event: 'session_info_update',
        data: { title: '  Provider summary  ' },
      })
      h.events.flush()
      expect(
        h.database
          .prepare('SELECT title, title_source FROM sessions WHERE session_id = ?')
          .get(sessionId),
      ).toMatchObject({ title: 'Provider summary', title_source: 'provider' })
      expect(h.published.at(-1)).toMatchObject({
        name: 'session.updated',
        scope: { type: 'environment' },
        payload: { sessionId, title: 'Provider summary', titleSource: 'provider' },
      })
    } finally {
      h.close()
    }
  })

  it('settles a session, lists it settled, and brings it back', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      const settled = ProofResponseSchemas['session.settle'].parse(
        h.dispatch(h.service, 'session.settle', { sessionId, settled: true }),
      ).payload.settledAt
      expect(settled).toEqual(expect.any(String))
      h.events.flush()
      const listed = () => h.service.summaries()[0]
      expect(listed()).toMatchObject({ sessionId, settledAt: settled })
      expect(h.published.at(-1)).toMatchObject({
        name: 'session.updated',
        payload: { sessionId, settledAt: settled },
      })
      expect(
        ProofResponseSchemas['session.settle'].parse(
          h.dispatch(h.service, 'session.settle', { sessionId, settled: false }),
        ).payload,
      ).toEqual({ settledAt: null })
      h.events.flush()
      expect(listed()).toMatchObject({ sessionId, settledAt: null })
      expect(
        h.dispatch(h.service, 'session.settle', { sessionId: 'missing', settled: true }),
      ).toMatchObject({ type: 'error', error: { code: 'not_found' } })
    } finally {
      h.close()
    }
  })

  it('pins a session, live or not, and only the user ever changes it', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      const listed = () => h.service.summaries()[0]
      const movedAt = listed()?.updatedAt
      const pinnedAt = ProofResponseSchemas['session.pin'].parse(
        h.dispatch(h.service, 'session.pin', { sessionId, pinned: true }),
      ).payload.pinnedAt
      expect(pinnedAt).toEqual(expect.any(String))
      h.events.flush()
      // A pin is not activity: the session keeps its place among the unpinned.
      expect(listed()).toMatchObject({ sessionId, pinnedAt, updatedAt: movedAt })
      expect(h.published.at(-1)).toMatchObject({
        name: 'session.updated',
        payload: { sessionId, pinnedAt },
      })

      // Settling keeps the pin, and so does a turn bringing the session back.
      h.dispatch(h.service, 'session.settle', { sessionId, settled: true })
      h.events.flush()
      expect(listed()).toMatchObject({ settledAt: expect.any(String), pinnedAt })
      h.dispatch(h.service, 'turn.send', { ...h.created.thread, text: 'Keep going' })
      h.events.flush()
      expect(listed()).toMatchObject({ status: 'running', settledAt: null, pinnedAt })

      expect(
        ProofResponseSchemas['session.pin'].parse(
          h.dispatch(h.service, 'session.pin', { sessionId, pinned: false }),
        ).payload,
      ).toEqual({ pinnedAt: null })
      h.events.flush()
      expect(listed()).toMatchObject({ sessionId, status: 'running' })
      expect(listed()?.pinnedAt ?? null).toBeNull()
      expect(
        h.dispatch(h.service, 'session.pin', { sessionId: 'missing', pinned: true }),
      ).toMatchObject({ type: 'error', error: { code: 'not_found' } })
      // The turn ends before the database closes, or its last write has nowhere to go.
      await vi.waitFor(() => expect(listed()).toMatchObject({ status: 'idle' }))
    } finally {
      h.close()
    }
  })

  it('keeps a cooking session out of the way while it works and brings it back when done', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      const listed = () => h.service.summaries()[0]
      const cookingAt = ProofResponseSchemas['session.cook'].parse(
        h.dispatch(h.service, 'session.cook', { sessionId, cooking: true }),
      ).payload.cookingAt
      expect(cookingAt).toEqual(expect.any(String))
      h.events.flush()
      expect(listed()).toMatchObject({ sessionId, cookingAt })
      expect(h.published.at(-1)).toMatchObject({
        name: 'session.updated',
        payload: { sessionId, cookingAt },
      })

      // A message the user sends leaves it cooking.
      h.dispatch(h.service, 'turn.send', { ...h.created.thread, text: 'Keep going' })
      h.events.flush()
      expect(listed()).toMatchObject({ status: 'running', cookingAt })

      // Done is news: the session comes back, and every client hears it.
      await vi.waitFor(() => expect(listed()).toMatchObject({ status: 'idle' }))
      h.events.flush()
      expect(listed()?.cookingAt ?? null).toBeNull()
      expect(listed()?.doneAt).toEqual(expect.any(String))
      expect(h.published).toContainEqual(
        expect.objectContaining({
          name: 'session.updated',
          payload: expect.objectContaining({ sessionId, cookingAt: null }),
        }),
      )

      // Done already needs the user, so it cannot go cooking until it is seen.
      expect(h.dispatch(h.service, 'session.cook', { sessionId, cooking: true })).toMatchObject({
        type: 'error',
        error: { code: 'conflict' },
      })
      h.dispatch(h.service, 'session.acknowledge', { sessionId })
      h.events.flush()

      // Settling puts it away for good: it leaves Cooking too.
      h.dispatch(h.service, 'session.cook', { sessionId, cooking: true })
      h.dispatch(h.service, 'session.settle', { sessionId, settled: true })
      h.events.flush()
      expect(listed()?.cookingAt ?? null).toBeNull()
      h.dispatch(h.service, 'session.settle', { sessionId, settled: false })

      // Brought back by hand, too.
      h.dispatch(h.service, 'session.cook', { sessionId, cooking: true })
      expect(
        ProofResponseSchemas['session.cook'].parse(
          h.dispatch(h.service, 'session.cook', { sessionId, cooking: false }),
        ).payload,
      ).toEqual({ cookingAt: null })
      h.events.flush()
      expect(listed()?.cookingAt ?? null).toBeNull()
      expect(
        h.dispatch(h.service, 'session.cook', { sessionId: 'missing', cooking: true }),
      ).toMatchObject({ type: 'error', error: { code: 'not_found' } })
    } finally {
      h.close()
    }
  })

  it('refuses to settle a live session but still brings one back', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      const summary = () => h.service.summaries()[0]
      h.dispatch(h.service, 'turn.send', { ...h.created.thread, text: 'Keep going' })
      expect(summary()).toMatchObject({ sessionId, status: 'running' })
      expect(h.dispatch(h.service, 'session.settle', { sessionId, settled: true })).toMatchObject({
        type: 'error',
        error: { code: 'conflict' },
      })
      expect(summary()).toMatchObject({ sessionId, settledAt: null })
      expect(
        ProofResponseSchemas['session.settle'].parse(
          h.dispatch(h.service, 'session.settle', { sessionId, settled: false }),
        ).payload,
      ).toEqual({ settledAt: null })

      await vi.waitFor(() => expect(summary()).toMatchObject({ status: 'idle' }))
      expect(
        ProofResponseSchemas['session.settle'].parse(
          h.dispatch(h.service, 'session.settle', { sessionId, settled: true }),
        ).payload.settledAt,
      ).toEqual(expect.any(String))
      h.events.flush()
    } finally {
      h.close()
    }
  })

  it('judges an agent title against the committed title, not memory, after a rename that landed late', async () => {
    const failures: string[] = []
    const h = setup((_error, eventName) => failures.push(eventName))
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      // The rename's write fails as a full disk would: the client hears
      // "unavailable" and memory keeps the old title, but the batcher keeps
      // the write and it lands on the next flush.
      h.failCommits((records) => records.some((record) => record.event.name === 'session.updated'))
      expect(h.dispatch(h.service, 'session.rename', { sessionId, title: 'Mine' })).toMatchObject({
        error: { code: 'unavailable' },
      })
      h.failCommits(undefined)
      const announced = h.published.length
      h.service.onRuntimeEvent({
        providerId: 'opencode',
        threadId: h.created.thread.threadId,
        workspaceId: '/workspace/project',
        sessionId: 'provider-persisted',
        id: 'info',
        seq: 1,
        timestamp: new Date().toISOString(),
        category: 'session',
        event: 'session_info_update',
        data: { title: 'Agent name' },
      })
      h.events.flush()
      // The rename landed; the agent's title was never emitted, so nothing
      // was refused and nothing is stuck.
      expect(h.database.prepare('SELECT title, title_source FROM sessions').get()).toEqual({
        title: 'Mine',
        title_source: 'user',
      })
      expect(
        h.published
          .slice(announced)
          .filter((event) => event.name === 'session.updated')
          .flatMap((event) => {
            const title = (event.payload as { title?: string } | null)?.title
            return title === undefined ? [] : [title]
          }),
      ).toEqual(['Mine'])
      expect(failures).toEqual(['session.updated'])
    } finally {
      h.close()
    }
  })

  it('keeps a user title when a provider renames the session afterwards', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      // Settle the provider session write before close, or it lands on a closed database.
      await h.service.resolveRuntimeSession(sessionId)
      h.dispatch(h.service, 'session.rename', { sessionId, title: 'My title' })
      h.events.flush()
      const announced = h.published.length
      const stored = () =>
        h.database
          .prepare('SELECT title, title_source FROM sessions WHERE session_id = ?')
          .get(sessionId)
      // The agent naming its session afterwards does not outrank a rename:
      // the producer does not emit it, since the projection would refuse it.
      h.service.onRuntimeEvent({
        providerId: 'opencode',
        threadId: h.created.thread.threadId,
        workspaceId: '/workspace/project',
        sessionId: 'provider-persisted',
        id: 'info',
        seq: 1,
        timestamp: new Date().toISOString(),
        category: 'session',
        event: 'session_info_update',
        data: { title: 'Provider wins' },
      })
      h.events.flush()
      expect(stored()).toMatchObject({ title: 'My title', title_source: 'user' })
      expect(h.published.slice(announced).map((event) => event.name)).toEqual([])
      // And an event that tried anyway would be refused outright (I2).
      expect(() =>
        h.events.repository.appendEvents({ type: 'environment', environmentId: 'environment-1' }, [
          ProofEventSchemas['session.updated'].parse({
            type: 'event',
            name: 'session.updated',
            eventId: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            scope: { type: 'environment', environmentId: 'environment-1' },
            payload: { sessionId, title: 'Provider guess' },
          }),
        ]),
      ).toThrow(/keeps its title/)
      // Another rename is the only thing that replaces one.
      h.dispatch(h.service, 'session.rename', { sessionId, title: 'My second title' })
      h.events.flush()
      expect(stored()).toMatchObject({ title: 'My second title', title_source: 'user' })
    } finally {
      h.close()
    }
  })

  it('serves a send for a chat the rows hold after a restart, loading it as an open would', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      const restarted = h.fresh()
      h.runtime.ensureSession.mockClear()
      // No session.open: the reconnecting client still holds the chat's scopes.
      expect(
        h.dispatch(restarted, 'turn.send', { ...h.created.thread, text: 'After the restart' }),
      ).toMatchObject({ type: 'response' })
      await vi.waitFor(() =>
        expect(h.runtime.prompt).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 'provider-persisted' }),
        ),
      )
      expect(h.runtime.ensureSession).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'provider-persisted' }),
      )
      await vi.waitFor(() =>
        expect(
          h.database.prepare("SELECT COUNT(*) AS count FROM turns WHERE state = 'running'").get(),
        ).toMatchObject({ count: 0 }),
      )
    } finally {
      h.close()
    }
  })

  it('loads an unloaded chat for a composer setter, and answers as an open would otherwise', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      const restarted = h.fresh()
      const target = await restarted.resolveRuntimeSession(sessionId)
      expect(target).toMatchObject({ sessionId: 'provider-persisted' })
      expect(restarted.sessionForThread(h.created.thread.threadId)).toBe(sessionId)
      // A session the rows do not hold gets the open's own answer.
      expect(h.fresh().resolveRuntimeSession('missing')).toMatchObject({ code: 'not_found' })
    } finally {
      h.close()
    }
  })

  it('answers an interrupt on a thread the rows hold, but no process runs, as not in progress', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      const restarted = h.fresh()
      expect(
        h.dispatch(restarted, 'turn.interrupt', { ...h.created.thread, turnId: 'turn-gone' }),
      ).toMatchObject({ error: { code: 'conflict', message: 'Turn is not in progress.' } })
      expect(
        h.dispatch(restarted, 'turn.interrupt', {
          sessionId,
          threadId: 'never-held',
          turnId: 'turn-gone',
        }),
      ).toMatchObject({ error: { code: 'not_found' } })
    } finally {
      h.close()
    }
  })

  it('ends a turn whose records were dropped before its provider session resolved', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      const firstThreadId = h.created.thread.threadId
      await h.service.resolveRuntimeSession(sessionId)
      h.database
        .prepare(
          `INSERT INTO threads (thread_id, session_id, workspace_id, created_at, updated_at)
           VALUES (?, ?, '/workspace/project', 1, 1)`,
        )
        .run('thread-second', sessionId)
      const restarted = h.fresh()
      // The first thread's provider session is slow; the second fails to load,
      // which drops every record of the session while their rows stay.
      let resolveFirst!: (value: { sessionId: string; state: 'loaded' }) => void
      h.runtime.ensureSession.mockImplementation((args: { threadId: string }) =>
        args.threadId === firstThreadId
          ? new Promise((resolve) => {
              resolveFirst = resolve
            })
          : Promise.reject(new Error('provider gone')),
      )
      expect(h.dispatch(restarted, 'session.open', { sessionId })).toMatchObject({
        type: 'response',
      })
      expect(
        h.dispatch(restarted, 'turn.send', { sessionId, threadId: firstThreadId, text: 'Go' }),
      ).toMatchObject({ type: 'response' })
      await vi.waitFor(() => expect(restarted.sessionForThread(firstThreadId)).toBeUndefined())
      resolveFirst({ sessionId: 'provider-persisted', state: 'loaded' })
      // The turn ends through the terminal path instead of staying open in the
      // rows until the next boot (§4.7.3 point 4).
      await vi.waitFor(() =>
        expect(h.database.prepare('SELECT state FROM turns').all()).toEqual([{ state: 'failed' }]),
      )
      expect(h.runtime.prompt).not.toHaveBeenCalled()
    } finally {
      h.close()
    }
  })

  it('restores and abandons every thread of a multi-thread session together', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      const firstThreadId = h.created.thread.threadId
      await h.service.resolveRuntimeSession(sessionId)
      h.database
        .prepare(
          `INSERT INTO threads (thread_id, session_id, workspace_id, created_at, updated_at)
           VALUES (?, ?, '/workspace/project', 1, 1)`,
        )
        .run('thread-second', sessionId)

      const restarted = h.fresh()
      expect(h.dispatch(restarted, 'session.open', { sessionId })).toMatchObject({
        type: 'response',
      })
      await restarted.resolveRuntimeSession(sessionId)
      // Both threads are addressable, not just the one the session maps to.
      for (const threadId of [firstThreadId, 'thread-second'])
        expect(
          h.dispatch(restarted, 'turn.send', { sessionId, threadId, text: 'Hello' }),
        ).toMatchObject({ type: 'response' })
      // Let both turns finalize, so no write lands after the database closes.
      await vi.waitFor(() =>
        expect(
          h.database.prepare("SELECT COUNT(*) AS count FROM turns WHERE state = 'running'").get(),
        ).toMatchObject({ count: 0 }),
      )

      // A failed load abandons the whole session rather than leaving siblings behind.
      const failed = h.fresh()
      h.runtime.ensureSession.mockRejectedValueOnce(new Error('provider gone'))
      expect(h.dispatch(failed, 'session.open', { sessionId })).toMatchObject({
        type: 'response',
      })
      await vi.waitFor(() => {
        for (const threadId of [firstThreadId, 'thread-second'])
          expect(failed.sessionForThread(threadId)).toBeUndefined()
      })
      // And the next command loads it again, as an open would (§4.7.3).
      expect(
        h.dispatch(failed, 'turn.send', { sessionId, threadId: firstThreadId, text: 'Again' }),
      ).toMatchObject({ type: 'response' })
      await vi.waitFor(() =>
        expect(
          h.database.prepare("SELECT COUNT(*) AS count FROM turns WHERE state = 'running'").get(),
        ).toMatchObject({ count: 0 }),
      )
    } finally {
      h.close()
    }
  })

  it('does not prompt for a session deleted while the provider session resolves', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      const restarted = h.fresh()
      let release!: (value: { sessionId: string; state: string }) => void
      h.runtime.ensureSession.mockClear()
      h.runtime.ensureSession.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve
        }),
      )
      expect(h.dispatch(restarted, 'session.open', { sessionId })).toMatchObject({
        type: 'response',
      })
      // Wait until the load is genuinely in flight, so deleting races the
      // provider rather than the restore's own guard.
      await vi.waitFor(() => expect(h.runtime.ensureSession).toHaveBeenCalled())
      h.runtime.prompt.mockClear()
      // The send is queued behind a provider session that has not resolved yet.
      expect(
        h.dispatch(restarted, 'turn.send', { ...h.created.thread, text: 'Queued' }),
      ).toMatchObject({ type: 'response' })
      expect(h.dispatch(restarted, 'session.delete', { sessionId })).toMatchObject({
        type: 'response',
      })
      release({ sessionId: 'provider-persisted', state: 'loaded' })
      await vi.waitFor(() => expect(h.runtime.cancel).toHaveBeenCalled())
      expect(h.runtime.prompt).not.toHaveBeenCalled()
    } finally {
      h.close()
    }
  })

  it('does not complete a turn when the workspace closes while the provider resolves', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      const restarted = h.fresh()
      let release!: (value: { sessionId: string; state: string }) => void
      h.runtime.ensureSession.mockClear()
      h.runtime.ensureSession.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve
        }),
      )
      expect(h.dispatch(restarted, 'session.open', { sessionId })).toMatchObject({
        type: 'response',
      })
      await vi.waitFor(() => expect(h.runtime.ensureSession).toHaveBeenCalled())
      h.runtime.prompt.mockClear()
      expect(
        h.dispatch(restarted, 'turn.send', { ...h.created.thread, text: 'Queued' }),
      ).toMatchObject({ type: 'response' })
      expect(restarted.closeWorkspaceSessions('/workspace/project')).toBe(1)
      h.published.length = 0
      release({ sessionId: 'provider-persisted', state: 'loaded' })
      await vi.waitFor(() => expect(h.runtime.cancel).toHaveBeenCalled())
      // The prompt never ran, so nothing may report the turn as finished.
      expect(h.runtime.prompt).not.toHaveBeenCalled()
      expect(h.published.map((event) => event.name)).not.toContain('turn.completed')
      expect(h.published.map((event) => event.name)).not.toContain('turn.failed')
    } finally {
      h.close()
    }
  })

  it('creates a session left with no identity, and stamps it before any prompt', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      // A crash between the session's creation and its stamp (S18).
      h.database.prepare('UPDATE sessions SET provider_session_id = NULL').run()
      const identityAtPrompt: unknown[] = []
      h.runtime.prompt.mockImplementation(async () => {
        identityAtPrompt.push(h.database.prepare('SELECT provider_session_id FROM sessions').get())
      })
      h.runtime.ensureSession.mockClear()
      h.runtime.ensureSession.mockResolvedValueOnce({ sessionId: 'provider-new', state: 'created' })
      const restarted = h.fresh()
      expect(h.dispatch(restarted, 'session.open', { sessionId })).toMatchObject({
        type: 'response',
      })
      expect(
        h.dispatch(restarted, 'turn.send', { ...h.created.thread, text: 'Start over' }),
      ).toMatchObject({ type: 'response' })
      await vi.waitFor(() => expect(identityAtPrompt).toHaveLength(1))
      expect(h.runtime.ensureSession).toHaveBeenCalledWith(
        expect.not.objectContaining({ sessionId: expect.anything() }),
      )
      expect(identityAtPrompt).toEqual([{ provider_session_id: 'provider-new' }])
    } finally {
      h.close()
    }
  })

  it('stamps a fresh session the runtime created for an identity the agent forgot', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      h.runtime.ensureSession.mockResolvedValueOnce({
        sessionId: 'provider-fresh',
        state: 'created',
      })
      const restarted = h.fresh()
      await restarted.resolveRuntimeSession(sessionId)
      expect(h.database.prepare('SELECT provider_session_id FROM sessions').get()).toEqual({
        provider_session_id: 'provider-fresh',
      })
      // A respawn inside a prompt reports its new session, and is stamped at once.
      restarted.onRuntimeEvent({
        providerId: 'opencode',
        threadId: h.created.thread.threadId,
        workspaceId: '/workspace/project',
        sessionId: 'provider-respawned',
        id: 'created',
        seq: 1,
        timestamp: new Date().toISOString(),
        category: 'lifecycle',
        event: 'session_created',
        data: {},
      } as never)
      expect(h.database.prepare('SELECT provider_session_id FROM sessions').get()).toEqual({
        provider_session_id: 'provider-respawned',
      })
    } finally {
      h.close()
    }
  })

  it('sends every later prompt to the re-stamped provider session, not the forgotten one', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      const restarted = h.fresh()
      await restarted.resolveRuntimeSession(sessionId)
      // A Codex thread deleted outside openmanager: the runtime replaces it
      // with a fresh one mid-life and says so.
      restarted.onRuntimeEvent({
        providerId: 'opencode',
        threadId: h.created.thread.threadId,
        workspaceId: '/workspace/project',
        sessionId: 'provider-replacement',
        id: 'created',
        seq: 1,
        timestamp: new Date().toISOString(),
        category: 'lifecycle',
        event: 'session_created',
        data: {},
      } as never)
      expect(h.database.prepare('SELECT provider_session_id FROM sessions').get()).toEqual({
        provider_session_id: 'provider-replacement',
      })
      await vi.waitFor(() =>
        expect(restarted.resolveRuntimeSession(sessionId)).resolves.toMatchObject({
          sessionId: 'provider-replacement',
        }),
      )
      h.runtime.prompt.mockClear()
      expect(
        h.dispatch(restarted, 'turn.send', { ...h.created.thread, text: 'Carry on' }),
      ).toMatchObject({ type: 'response' })
      await vi.waitFor(() => expect(h.runtime.prompt).toHaveBeenCalled())
      expect(h.runtime.prompt).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'provider-replacement' }),
      )
    } finally {
      h.close()
    }
  })

  it('keeps a session eligible after one failed start, and the next command loads it', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      const restarted = h.fresh()
      h.runtime.ensureSession.mockRejectedValueOnce(new Error('provider is starting'))
      await expect(restarted.resolveRuntimeSession(sessionId)).rejects.toThrow(
        'provider is starting',
      )
      await vi.waitFor(() =>
        expect(restarted.sessionForThread(h.created.thread.threadId)).toBeUndefined(),
      )
      await expect(restarted.resolveRuntimeSession(sessionId)).resolves.toMatchObject({
        sessionId: 'provider-persisted',
      })
    } finally {
      h.close()
    }
  })

  it('rejects resume on a provider that cannot load sessions', async () => {
    const h = setup()
    try {
      const { sessionId } = h.created.session
      await h.service.resolveRuntimeSession(sessionId)
      h.database.prepare("UPDATE sessions SET provider_id = 'unsupported'").run()
      expect(h.dispatch(h.fresh(), 'session.open', { sessionId })).toMatchObject({
        error: { code: 'capability_missing' },
      })
    } finally {
      h.close()
    }
  })
})

describe('child sessions without a database', () => {
  it('lists a child under its parent and deletes both together', async () => {
    const runtime = {
      ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-session', state: 'created' }),
      prompt: vi.fn(() => new Promise(() => undefined)),
      cancel: vi.fn().mockResolvedValue(undefined),
    }
    const events: EventEnvelope[] = []
    const service = createThreadService(
      runtime as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>,
      { rejection: () => undefined },
      (event) => events.push(event),
      undefined,
      registered,
    )
    service.setEnvironmentId('environment-1')
    const created = ProofResponseSchemas['session.create'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'create-1',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          providerId: 'opencode',
          workspaceId: '/workspace/project',
        },
      }),
    ).payload
    const { sessionId } = created.session
    await service.resolveRuntimeSession(sessionId)
    const sent = ProofResponseSchemas['turn.send'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'send-1',
        name: 'turn.send',
        payload: { ...created.thread, text: 'Delegate' },
      }),
    ).payload
    const base = {
      providerId: 'opencode' as const,
      threadId: created.thread.threadId,
      workspaceId: '/workspace/project',
      sessionId: 'provider-session',
      messageId: 'assistant-1',
      timestamp: '2026-09-15T00:00:00Z',
    }
    service.onRuntimeEvent({
      ...base,
      id: 'start',
      seq: 1,
      category: 'lifecycle',
      event: 'prompt_started',
      data: { prompt: 'Delegate', userMessageId: sent.userMessage.messageId },
    })
    service.onRuntimeEvent({
      ...base,
      id: 'subtask',
      seq: 2,
      category: 'session',
      event: 'subtask_update',
      data: { taskId: 'task-1', title: 'Explore', childSessionId: 'provider-child' },
    })

    const list = () => service.summaries()
    const child = list().find((item) => item.sessionId !== sessionId)
    expect(child).toMatchObject({
      parentSessionId: sessionId,
      workspaceId: '/workspace/project',
      title: 'Explore',
    })
    expect(events.filter((event) => event.name === 'session.created')).toHaveLength(2)

    // Without SQLite there is no cascade, so the in-memory drop has to do it.
    expect(
      service.dispatch({
        type: 'command',
        requestId: 'delete',
        name: 'session.delete',
        payload: { sessionId },
      }),
    ).toMatchObject({ type: 'response' })
    expect(list()).toEqual([])
    expect(events.filter((event) => event.name === 'session.deleted')).toMatchObject([
      { payload: { sessionId } },
    ])
  })
})

describe('turn finalization and cancellation races', () => {
  async function setup() {
    const { database } = await createDatabase()
    const published: DurableEvent[] = []
    const events = createPersistentEventService(database, (record) => published.push(record), {})
    let finish!: () => void
    let rejectCancel!: (error: Error) => void
    let finishCancel!: () => void
    const runtime = {
      ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-session', state: 'created' }),
      prompt: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve
          }),
      ),
      cancel: vi.fn(
        () =>
          new Promise<void>((resolve, reject) => {
            finishCancel = resolve
            rejectCancel = reject
          }),
      ),
    }
    const service = createThreadService(
      runtime as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>,
      { rejection: () => undefined },
      events.append,
      undefined,
      registered,
      { database, flush: events.flush, appendAtomic: events.appendAtomic },
    )
    service.setEnvironmentId('environment-1')
    const created = ProofResponseSchemas['session.create'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'create',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          workspaceId: '/workspace/project',
          providerId: 'opencode',
        },
      }),
    ).payload
    const target = { sessionId: created.session.sessionId, threadId: created.thread.threadId }
    const send = () =>
      service.dispatch({
        type: 'command',
        requestId: 'send',
        name: 'turn.send',
        payload: { ...target, text: 'hello' },
      })
    const started = ProofResponseSchemas['turn.send'].parse(send()).payload
    await vi.waitFor(() => expect(runtime.prompt).toHaveBeenCalledTimes(1))
    const base = {
      id: 'runtime-start',
      seq: 1,
      timestamp: new Date().toISOString(),
      providerId: 'opencode' as const,
      threadId: target.threadId,
      workspaceId: '/workspace/project',
      sessionId: 'provider-session',
      messageId: 'assistant-1',
    }
    service.onRuntimeEvent({
      ...base,
      category: 'lifecycle',
      event: 'prompt_started',
      data: { prompt: 'hello', userMessageId: started.userMessage.messageId },
    })
    service.onRuntimeEvent({
      ...base,
      id: 'runtime-text',
      seq: 2,
      category: 'stream',
      event: 'agent_message_chunk',
      data: { content: { type: 'text', text: 'partial reply' } },
    })
    const interrupt = () =>
      service.dispatch({
        type: 'command',
        requestId: 'interrupt',
        name: 'turn.interrupt',
        payload: { ...target, turnId: started.turn.turnId },
      })
    const terminal = () =>
      published.filter((item) =>
        ['turn.completed', 'turn.interrupted', 'turn.failed'].includes(item.event.name),
      )
    const assertDurable = (state: string) => {
      expect(
        database.prepare('SELECT state FROM turns WHERE turn_id = ?').get(started.turn.turnId),
      ).toMatchObject({ state })
      expect(
        database
          .prepare('SELECT is_final FROM messages WHERE turn_id = ?')
          .all(started.turn.turnId),
      ).toEqual([
        expect.objectContaining({ is_final: 1 }),
        expect.objectContaining({ is_final: 1 }),
      ])
      expect(terminal()).toHaveLength(1)
      const threadEvents = published.filter((item) => item.event.scope.type === 'thread')
      expect(threadEvents.map((item) => item.cursor.sequence)).toEqual([1, 2, 3])
      expect(
        database
          .prepare('SELECT head_sequence FROM event_streams WHERE thread_id = ?')
          .get(target.threadId),
      ).toMatchObject({ head_sequence: 3 })
    }
    return {
      runtime,
      service,
      base,
      send,
      interrupt,
      terminal,
      assertDurable,
      finish: () => finish(),
      finishCancel: () => finishCancel(),
      rejectCancel: () => rejectCancel(new Error('cancel failed')),
    }
  }

  it('finalizes buffered text and the durable cursor once on provider completion', async () => {
    const h = await setup()
    h.service.onRuntimeEvent({
      ...h.base,
      id: 'runtime-end',
      seq: 3,
      category: 'lifecycle',
      event: 'prompt_completed',
      data: { stopReason: 'end_turn' },
    })
    h.finish()
    await Promise.resolve()
    h.assertDurable('completed')
  })

  it('coalesces repeated interrupts and persists a terminal state without a provider callback', async () => {
    const h = await setup()
    expect(h.interrupt()).toMatchObject({ type: 'response' })
    expect(h.interrupt()).toMatchObject({ type: 'response' })
    await vi.waitFor(() => expect(h.runtime.cancel).toHaveBeenCalledTimes(1))
    h.finishCancel()
    await vi.waitFor(() => expect(h.terminal()).toHaveLength(1))
    h.finish()
    await Promise.resolve()
    h.assertDurable('interrupted')
  })

  it('settles a completed prompt even if its pending cancel later fails', async () => {
    const h = await setup()
    h.interrupt()
    await vi.waitFor(() => expect(h.runtime.cancel).toHaveBeenCalledTimes(1))
    h.finish()
    await vi.waitFor(() => expect(h.terminal()).toHaveLength(1))
    // A session-scoped cancel still in flight must never reach the next turn.
    expect(h.send()).toMatchObject({ type: 'error', error: { code: 'conflict' } })
    h.assertDurable('interrupted')
    h.rejectCancel()
    await vi.waitFor(() => expect(h.send()).toMatchObject({ type: 'response' }))
  })

  it('treats an abort-shaped provider error as interruption while stopping', async () => {
    const h = await setup()
    h.interrupt()
    await vi.waitFor(() => expect(h.runtime.cancel).toHaveBeenCalledTimes(1))
    h.service.onRuntimeEvent({
      ...h.base,
      id: 'runtime-abort',
      seq: 3,
      category: 'error',
      event: 'runtime_error',
      data: { kind: 'provider', message: 'Aborted', recoverable: false },
    })
    h.finishCancel()
    h.finish()
    await Promise.resolve()
    h.assertDurable('interrupted')
  })
})

describe('transcript runs', () => {
  it('files each text and reasoning run under its own message id', async () => {
    const runtime = {
      ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-session', state: 'created' }),
      prompt: vi.fn(() => new Promise(() => undefined)),
      cancel: vi.fn(),
    } as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>
    const events: EventEnvelope[] = []
    const service = createThreadService(
      runtime,
      { rejection: () => undefined },
      (event) => events.push(event),
      undefined,
      registered,
    )
    service.setEnvironmentId('environment-1')
    const created = ProofResponseSchemas['session.create'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'create-runs',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          providerId: 'opencode',
          workspaceId: '/workspace/project',
        },
      }),
    ).payload
    const target = { sessionId: created.session.sessionId, threadId: created.thread.threadId }
    const started = ProofResponseSchemas['turn.send'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'send-runs',
        name: 'turn.send',
        payload: { ...target, text: 'hello' },
      }),
    ).payload
    await vi.waitFor(() => expect(runtime.prompt).toHaveBeenCalledTimes(1))

    let seq = 0
    const base = () => ({
      id: `runtime-${(seq += 1)}`,
      seq,
      timestamp: new Date().toISOString(),
      providerId: 'opencode' as const,
      threadId: target.threadId,
      workspaceId: '/workspace/project',
      sessionId: 'provider-session',
      messageId: 'assistant-1',
    })
    const thought = (text: string, phase: 'delta' | 'stop' = 'delta') =>
      service.onRuntimeEvent({
        ...base(),
        category: 'stream',
        event: 'agent_thought_chunk',
        data: { phase, content: { type: 'text', text } },
      })
    const text = (value: string) =>
      service.onRuntimeEvent({
        ...base(),
        category: 'stream',
        event: 'agent_message_chunk',
        data: { content: { type: 'text', text: value } },
      })

    service.onRuntimeEvent({
      ...base(),
      category: 'lifecycle',
      event: 'prompt_started',
      data: { prompt: 'hello', userMessageId: started.userMessage.messageId },
    })
    // Thought, text, tool, text, thought (framed), thought: six runs in all.
    thought('Plan the')
    thought(' change')
    text('Looking')
    // Provider bookkeeping mid-stream is not a boundary.
    service.onRuntimeEvent({
      ...base(),
      category: 'session',
      event: 'usage_update',
      data: { used: 10, size: 100 },
    })
    text(' closer')
    service.onRuntimeEvent({
      ...base(),
      category: 'tool',
      event: 'tool_call',
      data: { toolCallId: 'call-1', title: 'Read file', kind: 'read', status: 'completed' },
    })
    text('Found it')
    thought('Check again')
    thought('', 'stop')
    thought('One more')
    // A tool closes the open thought too, and the close comes first.
    service.onRuntimeEvent({
      ...base(),
      category: 'tool',
      event: 'tool_call',
      data: { toolCallId: 'call-2', title: 'Edit file', kind: 'edit', status: 'in_progress' },
    })
    const names = events.map((event) => event.name)
    expect(names.lastIndexOf('message.reasoning')).toBeLessThan(names.lastIndexOf('tool.updated'))

    const reasoningIds = events
      .filter((event) => event.name === 'message.reasoning')
      .map((event) => (event.payload as { messageId: string }).messageId)
    const textIds = events
      .filter((event) => event.name === 'message.delta')
      .filter((event) => (event.payload as { role: string }).role === 'assistant')
      .map((event) => (event.payload as { messageId: string }).messageId)

    const reasoningPhases = events
      .filter((event) => event.name === 'message.reasoning')
      .map((event) => (event.payload as { phase: string }).phase)

    // Same run, same id; each boundary starts a new one. The first thought is
    // closed by the server where the text begins (docs/sync-foundations.md
    // §4.3.3); the framed one closed itself; the last is closed by the tool.
    expect(reasoningIds).toHaveLength(7)
    expect(reasoningPhases).toEqual(['delta', 'delta', 'stop', 'delta', 'stop', 'delta', 'stop'])
    expect(reasoningIds[6]).toBe(reasoningIds[5])
    expect(reasoningIds[0]).toBe(reasoningIds[1])
    expect(reasoningIds[2]).toBe(reasoningIds[0])
    expect(reasoningIds[3]).toBe(reasoningIds[4])
    expect(new Set(reasoningIds).size).toBe(3)
    expect(textIds).toHaveLength(3)
    expect(textIds[0]).toBe(textIds[1])
    expect(textIds[2]).not.toBe(textIds[0])
    // Runs are host ids of their own, never the provider's message id or each other's.
    const all = new Set([...reasoningIds, ...textIds])
    expect(all.size).toBe(5)
    expect(all.has('assistant-1')).toBe(false)
    expect(all.has(started.userMessage.messageId)).toBe(false)
  })
})

describe('session rows on a provider other than the workspace default', () => {
  it('lists and opens a new session on its own provider before its runtime has started', async () => {
    const { database } = await createDatabase()
    // The provider rides `session.created` itself; nothing is asked of the host.
    const published: DurableEvent[] = []
    const events = createPersistentEventService(database, (record) => published.push(record))
    const runtime = {
      // Still spawning: the row must not wait for the runtime stamp.
      ensureSession: vi.fn().mockReturnValue(new Promise(() => undefined)),
      prompt: vi.fn(),
      cancel: vi.fn(),
    }
    const service = createThreadService(
      runtime as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>,
      { rejection: () => undefined },
      events.append,
      undefined,
      (workspaceId) =>
        workspaceId === '/workspace/project'
          ? { providerId: 'opencode', providers: ['opencode', 'claude'], cwd: workspaceId }
          : undefined,
      { database, flush: events.flush, appendAtomic: events.appendAtomic },
    )
    service.setEnvironmentId('environment-1')
    const dispatch = (name: string, payload: CommandEnvelope['payload']) =>
      service.dispatch({ type: 'command', requestId: name.replaceAll('.', '-'), name, payload })
    const created = ProofResponseSchemas['session.create'].parse(
      dispatch('session.create', {
        environmentId: 'environment-1',
        workspaceId: '/workspace/project',
        providerId: 'claude',
      }),
    ).payload
    const { sessionId } = created.session

    const listed = { sessions: service.summaries() }
    expect(listed.sessions).toMatchObject([{ sessionId, providerId: 'claude' }])
    // X2: what a client hears in `session.created` is the row a listing reads.
    const announced = published.find((record) => record.event.name === 'session.created')!
    expect(announced.event.payload).toEqual({ session: listed.sessions[0] })
    const opened = ProofResponseSchemas['session.open'].parse(
      dispatch('session.open', { sessionId }),
    ).payload
    expect(opened.session).toMatchObject({ sessionId, providerId: 'claude' })
    await vi.waitFor(() =>
      expect(runtime.ensureSession).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: 'claude' }),
      ),
    )
    events.close()
  })
})

describe('session.create', () => {
  it('answers with the time it announced the session at', () => {
    const runtime = {
      ensureSession: vi.fn().mockResolvedValue({ sessionId: 'provider-1', state: 'created' }),
      prompt: vi.fn(),
      cancel: vi.fn(),
    }
    const appended: EventEnvelope[] = []
    const service = createThreadService(
      runtime as unknown as Pick<AgentRuntime, 'ensureSession' | 'prompt' | 'cancel'>,
      { rejection: () => undefined },
      (event: EventEnvelope) => {
        appended.push(event)
      },
      undefined,
      registered,
    )
    service.setEnvironmentId('environment-1')
    const created = ProofResponseSchemas['session.create'].parse(
      service.dispatch({
        type: 'command',
        requestId: 'create',
        name: 'session.create',
        payload: {
          environmentId: 'environment-1',
          providerId: 'opencode',
          workspaceId: '/workspace/project',
        },
      }),
    ).payload
    // The answer reaches the client before the event, so it carries the event's
    // time: the client lists the session where the event would put it.
    const announced = appended.find((event) => event.name === 'session.created')
    expect(announced).toBeDefined()
    expect(created.announcedAt).toBe(announced!.timestamp)
  })
})
