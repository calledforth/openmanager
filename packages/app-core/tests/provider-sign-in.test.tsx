// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ProviderAuthState } from '@openmanager/protocol'
import {
  EnvironmentClientError,
  createMockEnvironmentClient,
  type ProviderCatalogEntry,
} from '@openmanager/environment-client'
import { EnvironmentClientProvider } from '../src/providers/environment-client'
import { describeProviderSignIn, signInErrorText } from '../src/lib/provider-sign-in'
import { ProviderSignInCard } from '../src/components/providers/ProviderSignInCard'

const IDLE: ProviderAuthState = {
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
}
const LINK = 'https://accounts.google.com/o/oauth2/auth?response_type=code&state=s'
const WAITING: ProviderAuthState = {
  ...IDLE,
  flowId: 'flow-1',
  phase: 'waiting_for_code',
  authorizationUrl: LINK,
  redirectKind: 'code',
  message: 'Open the Google sign-in link, then paste the code from the Antigravity page here.',
  ownedByYou: true,
}

describe('describeProviderSignIn', () => {
  it('offers sign-in when not signed in, and sign-out when signed in', () => {
    expect(describeProviderSignIn(IDLE, 'Antigravity')).toMatchObject({
      headline: 'Not signed in',
      tone: 'warning',
      canStart: true,
      canSignOut: false,
      link: null,
    })
    expect(describeProviderSignIn({ ...IDLE, signedIn: true }, 'Antigravity')).toMatchObject({
      headline: 'Signed in with Google',
      tone: 'ready',
      canSignOut: true,
    })
  })

  it('gives the link and asks for the code only on the device that started it', () => {
    expect(describeProviderSignIn(WAITING, 'Antigravity')).toMatchObject({
      link: LINK,
      askForCode: true,
      codeLabel: 'Code from the Antigravity page',
      canStart: false,
      canCancel: true,
      busy: true,
    })
    const elsewhere = describeProviderSignIn(
      { ...WAITING, ownedByYou: false, authorizationUrl: null },
      'Antigravity',
    )
    expect(elsewhere).toMatchObject({
      headline: 'Signing in on another device',
      link: null,
      askForCode: false,
      canCancel: true,
    })
  })

  it('asks for the redirect address on a loopback sign-in', () => {
    expect(
      describeProviderSignIn({ ...WAITING, redirectKind: 'loopback' }, 'Antigravity').codeLabel,
    ).toBe('Address of the page Google sent you to')
  })

  it('says why a sign-in failed, and keeps a stored sign-in after a cancel', () => {
    const failed = describeProviderSignIn(
      {
        ...IDLE,
        flowId: 'flow-1',
        phase: 'failed',
        message: 'Google did not accept that code.',
        detail: 'oauth2: "invalid_grant"',
      },
      'Antigravity',
    )
    expect(failed).toMatchObject({ headline: 'Not signed in', tone: 'error', canStart: true })
    expect(failed.detail).toBe('Google did not accept that code. oauth2: "invalid_grant"')
    expect(
      describeProviderSignIn({ ...IDLE, phase: 'cancelled', signedIn: true }, 'Antigravity'),
    ).toMatchObject({ headline: 'Signed in with Google', tone: 'ready' })
  })

  it('explains a refusal for want of admin', () => {
    expect(
      signInErrorText(new EnvironmentClientError('capability_missing', 'admin needed')),
    ).toContain('Admin permission')
    expect(signInErrorText(new EnvironmentClientError('validation', 'Paste the code.'))).toBe(
      'Paste the code.',
    )
  })
})

const ANTIGRAVITY: ProviderCatalogEntry = {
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
  signIn: { kind: 'google' },
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) {
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))))
  }
}

function button(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(
    (element) => element.textContent === text,
  )
  if (!found) throw new Error(`no button "${text}" in: ${container.textContent}`)
  return found
}

describe('ProviderSignInCard', () => {
  it('signs in: start, open the link, paste the code', async () => {
    const client = createMockEnvironmentClient({ seed: { providers: [ANTIGRAVITY] } })
    client.connect()
    act(() =>
      root.render(
        <EnvironmentClientProvider client={client}>
          <ProviderSignInCard providerId="antigravity" displayName="Antigravity" />
        </EnvironmentClientProvider>,
      ),
    )
    await settle()
    expect(container.textContent).toContain('Not signed in')

    act(() => button('Sign in with Google').click())
    await settle()
    const link = container.querySelector('a')
    expect(link?.getAttribute('href')).toContain('https://accounts.google.com/')
    expect(link?.getAttribute('target')).toBe('_blank')
    expect(link?.getAttribute('rel')).toContain('noopener')

    const input = container.querySelector('input')!
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setValue.call(input, '4/0Ab-code')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => button('Continue').click())
    await settle()
    expect(container.textContent).toContain('Signed in with Google')
    expect(container.querySelector('a')).toBeNull()
    expect(client.calls.map((call) => call.command)).toEqual(
      expect.arrayContaining([
        'getProviderAuth',
        'startProviderSignIn',
        'submitProviderSignInCode',
      ]),
    )
  })

  it('renders nothing for a provider the environment cannot sign in', async () => {
    const client = createMockEnvironmentClient({
      seed: { providers: [{ ...ANTIGRAVITY, signIn: undefined }] },
    })
    client.connect()
    act(() =>
      root.render(
        <EnvironmentClientProvider client={client}>
          <ProviderSignInCard providerId="antigravity" displayName="Antigravity" />
        </EnvironmentClientProvider>,
      ),
    )
    await settle()
    expect(container.innerHTML).toBe('')
  })

  it('renders nothing without an environment', () => {
    act(() =>
      root.render(<ProviderSignInCard providerId="antigravity" displayName="Antigravity" />),
    )
    expect(container.innerHTML).toBe('')
  })
})
