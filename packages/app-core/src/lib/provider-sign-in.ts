import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ProviderAuthState } from '@openmanager/protocol'
import { isEnvironmentClientError, type EnvironmentState } from '@openmanager/environment-client'
import {
  useConnectionState,
  useEnvironmentClient,
  useEnvironmentState,
} from '../providers/environment-client'

/**
 * Signing a provider in from a client (protocol `provider.auth.*`), for a
 * provider whose CLI runs on the environment and cannot open a browser there.
 * Antigravity today: its `agy acp --login` prints a Google link, the user
 * opens it on whatever device they hold, and pastes back the code Google's
 * page shows.
 *
 * DOM-free, so the phone uses the same words and rules as web and desktop.
 * Only the client that started a sign-in is given its link; every other
 * client reads "in progress on another device".
 */

/** Advertised by an environment that can run a sign-in. */
export const PROVIDER_SIGN_IN_CAPABILITY = 'provider.auth.start'

export type ProviderSignInTone = 'ready' | 'warning' | 'error' | 'muted'

/** What the sign-in card shows and offers. Kept apart from React so the copy
 * is decided in one place and tested without rendering. */
export type ProviderSignInView = {
  /** One line: signed in, not signed in, waiting for the code… */
  headline: string
  /** A second line, when the environment said something specific. */
  detail?: string
  tone: ProviderSignInTone
  /** The link to open, for the client that started the sign-in. */
  link: string | null
  /** Ask for the code: this client started the sign-in and it waits for it. */
  askForCode: boolean
  /** What the code field is for. */
  codeLabel: string
  canStart: boolean
  canCancel: boolean
  canSignOut: boolean
  /** A sign-in or sign-out is running somewhere. */
  busy: boolean
}

export function describeProviderSignIn(
  state: ProviderAuthState | undefined,
  displayName: string,
): ProviderSignInView {
  const base = {
    link: null,
    askForCode: false,
    codeLabel:
      state?.redirectKind === 'loopback'
        ? 'Address of the page Google sent you to'
        : `Code from the ${displayName} page`,
    canStart: true,
    canCancel: false,
    canSignOut: state?.signedIn === true,
    busy: false,
  }
  const detail = (text: string | null | undefined) => (text ? { detail: text } : {})
  if (!state) {
    return { ...base, headline: 'Checking sign-in…', tone: 'muted', canStart: false }
  }
  switch (state.phase) {
    case 'starting':
      return {
        ...base,
        headline: state.ownedByYou ? 'Starting Google sign-in…' : 'Signing in on another device',
        ...detail(state.message),
        tone: 'muted',
        canStart: false,
        canCancel: true,
        canSignOut: false,
        busy: true,
      }
    case 'waiting_for_code':
      return {
        ...base,
        headline: state.ownedByYou ? 'Waiting for your code' : 'Signing in on another device',
        ...detail(state.message),
        tone: 'warning',
        link: state.ownedByYou ? state.authorizationUrl : null,
        askForCode: state.ownedByYou && state.authorizationUrl !== null,
        canStart: false,
        canCancel: true,
        canSignOut: false,
        busy: true,
      }
    case 'verifying':
      return {
        ...base,
        headline: 'Finishing sign-in with Google…',
        ...detail(state.message),
        tone: 'muted',
        canStart: false,
        canCancel: true,
        canSignOut: false,
        busy: true,
      }
    case 'signed_in':
      return { ...base, headline: 'Signed in with Google', tone: 'ready', canSignOut: true }
    case 'cancelled':
    case 'timeout':
    case 'failed':
      return {
        ...base,
        headline: state.signedIn ? 'Signed in with Google' : 'Not signed in',
        ...detail([state.message, state.detail].filter(Boolean).join(' ') || null),
        tone: state.phase === 'cancelled' ? (state.signedIn ? 'ready' : 'warning') : 'error',
      }
    case 'idle':
      return state.signedIn
        ? { ...base, headline: 'Signed in with Google', ...detail(state.message), tone: 'ready' }
        : {
            ...base,
            headline: 'Not signed in',
            detail: `Sign in with the Google account you use for ${displayName}.`,
            tone: 'warning',
          }
  }
}

/** The words for a refused command: a phone paired without `admin` is the
 * common case, and it deserves more than "capability missing". */
export function signInErrorText(error: unknown): string {
  if (isEnvironmentClientError(error)) {
    if (error.code === 'capability_missing') {
      return 'This device cannot change sign-ins. Pair it with the Admin permission, or sign in from the computer the environment runs on.'
    }
    return error.message
  }
  return error instanceof Error ? error.message : 'Something went wrong. Try again.'
}

export type ProviderSignInControls = {
  /** The environment can run sign-ins and this provider is one it can sign in. */
  available: boolean
  state: ProviderAuthState | undefined
  /** A command this client sent is waiting for its answer. */
  pending: boolean
  /** Why the last command was refused, for the user. */
  error: string | null
  start: () => void
  /** Resolves true when the environment took the code. */
  submit: (code: string) => Promise<boolean>
  cancel: () => void
  signOut: () => void
}

const selectAuth = (providerId: string) => (state: EnvironmentState) =>
  state.providerAuth?.[providerId]

const selectSignIn = (providerId: string) => (state: EnvironmentState) =>
  state.providers[providerId]?.signIn !== undefined

/** Drive one provider's sign-in through the open environment. Reads the state
 * once on mount, which also has the environment send later changes here. */
export function useProviderSignIn(providerId: string): ProviderSignInControls {
  const client = useEnvironmentClient()
  const capabilities = useConnectionState().capabilities
  const offered = useEnvironmentState(useMemo(() => selectSignIn(providerId), [providerId]))
  const state = useEnvironmentState(useMemo(() => selectAuth(providerId), [providerId]))
  const available = offered && capabilities.includes(PROVIDER_SIGN_IN_CAPABILITY)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!available) return
    void client.commands.getProviderAuth(providerId).catch(() => undefined)
  }, [available, client, providerId])

  const run = useCallback(async (task: () => Promise<unknown>): Promise<boolean> => {
    setPending(true)
    setError(null)
    try {
      await task()
      return true
    } catch (caught) {
      setError(signInErrorText(caught))
      return false
    } finally {
      setPending(false)
    }
  }, [])

  const start = useCallback(() => {
    void run(() => client.commands.startProviderSignIn(providerId))
  }, [client, providerId, run])
  const submit = useCallback(
    (code: string) => {
      const flowId = state?.flowId
      if (!flowId) return Promise.resolve(false)
      return run(() =>
        client.commands.submitProviderSignInCode({
          providerId,
          flowId,
          authorizationCode: code,
        }),
      )
    },
    [client, providerId, run, state?.flowId],
  )
  const cancel = useCallback(() => {
    const flowId = state?.flowId
    if (!flowId) return
    void run(() => client.commands.cancelProviderSignIn({ providerId, flowId }))
  }, [client, providerId, run, state?.flowId])
  const signOut = useCallback(() => {
    void run(() => client.commands.signOutProvider(providerId))
  }, [client, providerId, run])

  return { available, state, pending, error, start, submit, cancel, signOut }
}
