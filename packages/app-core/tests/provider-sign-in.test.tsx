// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ProviderAuthStateSchema, type ProviderAuthState } from '@openmanager/protocol'
import {
  EnvironmentClientError,
  createMockEnvironmentClient,
  type ProviderCatalogEntry,
} from '@openmanager/environment-client'
import { EnvironmentClientProvider } from '../src/providers/environment-client'
import {
  describeProviderSignIn,
  safeSignInLink,
  signInErrorText,
} from '../src/lib/provider-sign-in'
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
      canStart: false,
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

  it('says a stored sign-in the provider refuses has expired, and offers a new one', () => {
    const view = describeProviderSignIn({ ...IDLE, signedIn: true }, 'Antigravity', {
      healthAuth: 'unauthenticated',
    })
    expect(view).toMatchObject({
      headline: 'Sign-in expired',
      tone: 'error',
      canStart: true,
      canSignOut: true,
    })
    expect(
      describeProviderSignIn({ ...IDLE, signedIn: true }, 'Antigravity', {
        healthAuth: 'authenticated',
      }),
    ).toMatchObject({ headline: 'Signed in with Google', canStart: false })
  })

  it('offers no sign-in while the CLI is not installed, and says how to fix that', () => {
    const view = describeProviderSignIn(IDLE, 'Antigravity', { healthInstall: 'missing' })
    expect(view).toMatchObject({
      headline: 'Antigravity CLI not installed',
      tone: 'error',
      canStart: false,
    })
    expect(view.detail).toContain('agy')
    // A sign-in already running is still shown as it is.
    expect(
      describeProviderSignIn(WAITING, 'Antigravity', { healthInstall: 'missing' }).askForCode,
    ).toBe(true)
  })

  it('offers a retry when the state could not be read', () => {
    expect(
      describeProviderSignIn(undefined, 'Antigravity', { readError: 'Not connected.' }),
    ).toMatchObject({
      headline: 'Could not read the sign-in',
      detail: 'Not connected.',
      canRetry: true,
      canStart: false,
    })
    expect(describeProviderSignIn(undefined, 'Antigravity')).toMatchObject({
      headline: 'Checking sign-in…',
      canRetry: false,
    })
  })

  it("never offers a link that is not Google's sign-in page", () => {
    for (const authorizationUrl of [
      'file:///etc/passwd',
      'smb://host/share',
      'http://accounts.google.com/o/oauth2/auth',
      'https://accounts.google.com:8443/o/oauth2/auth',
      'https://user@accounts.google.com/o/oauth2/auth',
      'https://accounts.google.com.evil.example/',
      'not a url',
    ]) {
      const view = describeProviderSignIn({ ...WAITING, authorizationUrl }, 'Antigravity')
      expect(view.link, authorizationUrl).toBeNull()
      expect(view.askForCode).toBe(false)
    }
    expect(safeSignInLink(LINK)).toBe(LINK)
  })

  it('opens only the normalized link, and only when its text already is that link', () => {
    const cases = [
      'https://accounts.google.com/o/oauth2/auth?x=1',
      'https://ACCOUNTS.GOOGLE.COM/o',
      'HTTPS://accounts.google.com/o',
      'https://accounts.google.com./o',
      'https://accounts.google.com.evil.com/o',
      'https://xn--ccounts-0za.google.com/o',
      'https://\u0430ccounts.google.com/o',
      'https://accounts.google.com\\@evil.com/',
      'https://accounts.google.com@evil.com/',
      'https://evil.com@accounts.google.com/',
      'https://accounts.google.com%2eevil.com/',
      'https://accounts%2Egoogle.com/',
      'https:\\\\accounts.google.com/',
      'https:accounts.google.com/',
      ' https://accounts.google.com/',
      'https://accounts.google.com/\nfile:///etc/passwd',
      'https://accounts.google.com:443/o',
      'https://accounts.google.com:8443/o',
      'http://accounts.google.com/o',
      'javascript://accounts.google.com/%0aalert(1)',
      'https://accounts.google.com\t.evil.com/',
      'https://accounts.google.com/ @evil.com',
      'https://accounts.google.com/../../evil.com',
      'https://acc\tounts.google.com/',
      'https://accounts.google.com\u3002/',
      'https://accounts\uff0egoogle\uff0ecom/',
    ]
    const allowed = cases.flatMap((url) => {
      const link = safeSignInLink(url)
      return link === null ? [] : [[url, link] as const]
    })
    for (const [, link] of allowed) {
      expect(new URL(link).host).toBe('accounts.google.com')
      expect(link.startsWith('https://accounts.google.com/')).toBe(true)
      expect(
        ProviderAuthStateSchema.safeParse({ ...WAITING, authorizationUrl: link }).success,
      ).toBe(true)
    }
    expect(Object.fromEntries(allowed)).toEqual({
      'https://accounts.google.com/o/oauth2/auth?x=1':
        'https://accounts.google.com/o/oauth2/auth?x=1',
      'https://ACCOUNTS.GOOGLE.COM/o': 'https://accounts.google.com/o',
      'HTTPS://accounts.google.com/o': 'https://accounts.google.com/o',
    })
  })

  it('warns that continuing replaces a current sign-in', () => {
    expect(describeProviderSignIn({ ...WAITING, signedIn: true }, 'Antigravity').detail).toContain(
      "stops Antigravity's running chats",
    )
    expect(describeProviderSignIn(WAITING, 'Antigravity').detail).not.toContain('running chats')
  })

  it('explains a refusal for want of admin', () => {
    expect(
      signInErrorText(new EnvironmentClientError('capability_missing', 'admin needed')),
    ).toContain('Manage access')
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

function render(client: ReturnType<typeof createMockEnvironmentClient>) {
  act(() =>
    root.render(
      <EnvironmentClientProvider client={client}>
        <ProviderSignInCard providerId="antigravity" displayName="Antigravity" />
      </EnvironmentClientProvider>,
    ),
  )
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

  it('reads the state again on every reconnect: the follow ends with the connection', async () => {
    const client = createMockEnvironmentClient({ seed: { providers: [ANTIGRAVITY] } })
    client.connect()
    render(client)
    await settle()
    const reads = () => client.calls.filter((call) => call.command === 'getProviderAuth').length
    const before = reads()
    expect(before).toBe(1)
    act(() => client.setConnection({ phase: 'reconnecting' }))
    await settle()
    expect(reads()).toBe(before)
    act(() => client.setConnection({ phase: 'connected' }))
    await settle()
    expect(reads()).toBe(before + 1)
  })

  it('reads again when the sign-in it acts on is gone, and offers a new one', async () => {
    const client = createMockEnvironmentClient({ seed: { providers: [ANTIGRAVITY] } })
    client.connect()
    render(client)
    await settle()
    act(() => button('Sign in with Google').click())
    await settle()
    expect(container.querySelector('a')).not.toBeNull()
    // The server restarted: its sign-in is gone, and it says so. Reading
    // again shows a sign-in that is over.
    const commands = client.commands as unknown as Record<string, unknown>
    const realCancel = client.commands.cancelProviderSignIn
    const realGet = client.commands.getProviderAuth
    const flowId = client.getState().providerAuth!.antigravity!.flowId!
    commands.cancelProviderSignIn = async () => {
      throw new EnvironmentClientError('not_found', 'This sign-in is no longer active here.')
    }
    commands.getProviderAuth = async (providerId: string) => {
      await realCancel({ providerId, flowId })
      return realGet(providerId)
    }
    act(() => button('Cancel').click())
    await settle()
    expect(container.querySelector('a')).toBeNull()
    expect(button('Sign in with Google')).toBeDefined()
    expect(container.textContent).toContain('no longer active')
  })

  it('shows a failed first read with a way to try again', async () => {
    const client = createMockEnvironmentClient({ seed: { providers: [ANTIGRAVITY] } })
    const commands = client.commands as unknown as Record<string, unknown>
    let fail = true
    const real = client.commands.getProviderAuth
    commands.getProviderAuth = (providerId: string) =>
      fail
        ? Promise.reject(new EnvironmentClientError('unavailable', 'Not connected.'))
        : real(providerId)
    client.connect()
    render(client)
    await settle()
    expect(container.textContent).toContain('Could not read the sign-in')
    fail = false
    act(() => button('Try again').click())
    await settle()
    expect(container.textContent).toContain('Not signed in')
  })

  it('forgets a pending sign-out question once sign-out stops being offered', async () => {
    const signedInEntry = {
      ...ANTIGRAVITY,
      health: { ...ANTIGRAVITY.health, auth: 'authenticated' as const, summary: 'ready' as const },
    }
    const client = createMockEnvironmentClient({ seed: { providers: [signedInEntry] } })
    client.connect()
    render(client)
    await settle()
    act(() => button('Sign out').click())
    await settle()
    expect(button('Keep')).toBeDefined()
    // Signed out from another device: no sign-out to confirm any more.
    await act(async () => void (await client.commands.signOutProvider('antigravity')))
    await settle()
    expect(container.textContent).toContain('Not signed in')
    // Signed in again: the old question does not come back by itself.
    await act(async () => void (await client.commands.startProviderSignIn('antigravity')))
    const flowId = client.getState().providerAuth!.antigravity!.flowId!
    await act(
      async () =>
        void (await client.commands.submitProviderSignInCode({
          providerId: 'antigravity',
          flowId,
          authorizationCode: '4/0Ab',
        })),
    )
    await settle()
    expect(container.textContent).toContain('Signed in with Google')
    expect([...container.querySelectorAll('button')].map((b) => b.textContent)).not.toContain(
      'Keep',
    )
  })

  it('renders nothing without an environment', () => {
    act(() =>
      root.render(<ProviderSignInCard providerId="antigravity" displayName="Antigravity" />),
    )
    expect(container.innerHTML).toBe('')
  })
})
