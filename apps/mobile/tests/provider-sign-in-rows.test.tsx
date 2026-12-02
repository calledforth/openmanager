// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createMockEnvironmentClient,
  type ProviderCatalogEntry,
} from '@openmanager/environment-client'
import { EnvironmentClientProvider } from '@openmanager/app-core/logic'

// The phone's sign-in rows on react-native-web, driven by the mock
// environment: the same flow as the web card, as rows.
vi.mock('react-native', async () => {
  // @ts-expect-error -- react-native-web ships no types; it stands in for react-native here.
  return (await import('react-native-web')) as Record<string, unknown>
})
vi.mock('../src/theme/ThemeProvider', () => {
  const theme = new Proxy({} as Record<string, unknown>, { get: () => '#888888' })
  return { usePhoneTheme: () => theme }
})
vi.mock('../src/ui/ProviderMark', () => ({ ProviderMark: () => <i data-mark /> }))
vi.mock('../src/settings/SettingsRow', () => ({
  SettingsRow: ({
    title,
    sub,
    onPress,
  }: {
    title: string
    sub?: ReactNode
    onPress?: () => void
  }) => (
    <button type="button" data-row disabled={!onPress} onClick={onPress}>
      {title}
      {sub ? ` — ${String(sub)}` : ''}
    </button>
  ),
}))
vi.mock('../src/settings/DevicesSection', () => ({
  GroupNote: ({ words }: { words: string }) => <p data-note>{words}</p>,
}))

const { ProviderSignInRows } = await import('../src/settings/ProviderSignInRows')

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
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const settle = async () => {
  for (let index = 0; index < 5; index += 1) {
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))))
  }
}
const rows = () => [...container.querySelectorAll('[data-row]')].map((row) => row.textContent ?? '')
const row = (title: string): HTMLButtonElement => {
  const found = [...container.querySelectorAll<HTMLButtonElement>('[data-row]')].find((element) =>
    (element.textContent ?? '').startsWith(title),
  )
  if (!found) throw new Error(`no row "${title}" in: ${rows().join(' | ')}`)
  return found
}

async function mount() {
  const client = createMockEnvironmentClient({ seed: { providers: [ANTIGRAVITY] } })
  client.connect()
  await act(async () =>
    root.render(
      <EnvironmentClientProvider client={client}>
        <ProviderSignInRows providerId="antigravity" displayName="Antigravity" />
      </EnvironmentClientProvider>,
    ),
  )
  await settle()
  return client
}

describe('ProviderSignInRows', () => {
  it('signs in: start, open the link, paste the code', async () => {
    const client = await mount()
    expect(rows()[0]).toContain('Not signed in')
    act(() => row('Sign in with Google').click())
    await settle()
    expect(rows()).toContainEqual(expect.stringContaining('Open Google sign-in'))
    const input = container.querySelector('input')!
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setValue.call(input, '4/0Ab-code')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => row('Continue').click())
    await settle()
    expect(rows()[0]).toContain('Signed in with Google')
    expect(container.querySelector('input')).toBeNull()
    expect(client.calls.map((call) => call.command)).toContain('submitProviderSignInCode')
  })

  it('asks twice before signing out, and forgets the first tap after a while', async () => {
    const client = await mount()
    act(() => row('Sign in with Google').click())
    await settle()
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
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    act(() => row('Sign out').click())
    expect(rows()).toContainEqual(expect.stringContaining('Tap again to sign out'))
    await act(async () => void vi.advanceTimersByTime(5_000))
    expect(rows()).not.toContainEqual(expect.stringContaining('Tap again'))
    vi.useRealTimers()
    act(() => row('Sign out').click())
    act(() => row('Tap again to sign out').click())
    await settle()
    expect(rows()[0]).toContain('Not signed in')
  })
})
