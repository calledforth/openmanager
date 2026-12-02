import { describe, expect, it } from 'vitest'
import {
  COMMAND_ACCESS,
  PROVIDER_AUTH_CHANGED_EVENT,
  ProviderAuthChangedEventSchema,
  ProviderAuthCommandSchemas,
  ProviderAuthResponseSchemas,
  ProviderBootstrapSchema,
  type ProviderAuthState,
} from '@openmanager/protocol'

const waiting: ProviderAuthState = {
  providerId: 'antigravity',
  flowId: 'flow-1',
  phase: 'waiting_for_code',
  authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?state=s&response_type=code',
  redirectKind: 'code',
  message: 'Open the Google sign-in link, then paste the code here.',
  detail: null,
  deadline: '2026-12-02T10:00:00.000Z',
  ownedByYou: true,
  signedIn: false,
}

describe('provider sign-in wire contract', () => {
  it('carries a sign-in state in responses and the change event', () => {
    expect(
      ProviderAuthResponseSchemas['provider.auth.start'].parse({
        type: 'response',
        requestId: 'r1',
        payload: { state: waiting },
      }).payload.state,
    ).toEqual(waiting)
    expect(
      ProviderAuthChangedEventSchema.parse({
        type: 'event',
        name: PROVIDER_AUTH_CHANGED_EVENT,
        payload: { state: { ...waiting, authorizationUrl: null, ownedByYou: false } },
      }).payload.state.ownedByYou,
    ).toBe(false)
  })

  it('refuses unknown fields and phases', () => {
    for (const state of [
      { ...waiting, token: 'x' },
      { ...waiting, phase: 'done' },
    ]) {
      expect(() =>
        ProviderAuthResponseSchemas['provider.auth.get'].parse({
          type: 'response',
          requestId: 'r1',
          payload: { state },
        }),
      ).toThrow()
    }
  })

  it("refuses a link that is not Google's sign-in page", () => {
    for (const authorizationUrl of [
      'file:///etc/passwd',
      'smb://host/share',
      'vscode://evil',
      'http://accounts.google.com/o/oauth2/auth',
      'https://accounts.google.com.evil.example/',
      'https://evil.example/https://accounts.google.com/',
    ]) {
      expect(
        () =>
          ProviderAuthChangedEventSchema.parse({
            type: 'event',
            name: PROVIDER_AUTH_CHANGED_EVENT,
            payload: { state: { ...waiting, authorizationUrl } },
          }),
        authorizationUrl,
      ).toThrow()
    }
  })

  it('bounds the pasted code and requires the flow it answers', () => {
    const submit = ProviderAuthCommandSchemas['provider.auth.submit']
    const base = {
      type: 'command',
      requestId: 'r1',
      name: 'provider.auth.submit',
      payload: { providerId: 'antigravity', flowId: 'flow-1', authorizationCode: '4/0Ab' },
    }
    expect(submit.parse(base).payload.authorizationCode).toBe('4/0Ab')
    for (const payload of [
      { ...base.payload, authorizationCode: '' },
      { ...base.payload, authorizationCode: 'x'.repeat(16_385) },
      { providerId: 'antigravity', authorizationCode: '4/0Ab' },
    ]) {
      expect(() => submit.parse({ ...base, payload })).toThrow()
    }
  })

  it('needs admin to change a sign-in and read to look at one', () => {
    expect(COMMAND_ACCESS['provider.auth.start']).toBe('admin')
    expect(COMMAND_ACCESS['provider.auth.submit']).toBe('admin')
    expect(COMMAND_ACCESS['provider.auth.cancel']).toBe('admin')
    expect(COMMAND_ACCESS['provider.auth.sign_out']).toBe('admin')
    expect(COMMAND_ACCESS['provider.auth.get']).toBe('read')
  })

  it('lets a provider entry say it can be signed in', () => {
    const entry = {
      id: 'antigravity',
      displayName: 'Antigravity',
      capabilities: {
        canSetModel: true,
        canSetMode: true,
        canSetConfigOption: true,
        canDeleteSession: false,
        canLoadSession: true,
        canListSessions: false,
        canCancelPrompt: true,
        canSteer: false,
        supportsPlans: true,
        supportsAvailableCommands: true,
        supportsUsage: true,
        supportsPermissionRequests: true,
        supportsAuthentication: true,
        supportsThoughtStreaming: true,
        supportsSubtasks: false,
        supportsExtensions: false,
        supportsQuestions: true,
      },
      health: {
        summary: 'error',
        available: false,
        refreshing: false,
        install: 'installed',
        auth: 'unauthenticated',
        runtime: { state: 'never_started', liveProcesses: 0, activeTurns: 0 },
        lastProbe: null,
        update: 'unknown',
      },
      limits: { supported: false, reading: null, refreshing: false, lastRefresh: null },
    }
    expect(ProviderBootstrapSchema.parse({ ...entry, signIn: { kind: 'google' } }).signIn).toEqual({
      kind: 'google',
    })
    expect(ProviderBootstrapSchema.parse(entry).signIn).toBeUndefined()
    expect(() =>
      ProviderBootstrapSchema.parse({ ...entry, signIn: { kind: 'password' } }),
    ).toThrow()
  })
})
