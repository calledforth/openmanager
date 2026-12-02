import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ProviderAuthState, ProviderHealth } from '@openmanager/protocol'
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
  /** The link to open, for the client that started the sign-in. Only ever
   * Google's sign-in page (`safeSignInLink`). */
  link: string | null
  /** Ask for the code: this client started the sign-in and it waits for it. */
  askForCode: boolean
  /** What the code field is for. */
  codeLabel: string
  /** Offer "Sign in with Google". */
  canStart: boolean
  canCancel: boolean
  canSignOut: boolean
  /** The state could not be read; offer to read it again. */
  canRetry: boolean
  /** A sign-in or sign-out is running somewhere. */
  busy: boolean
}

/** Google's sign-in page, the only place a sign-in link may lead. */
const GOOGLE_SIGN_IN_PREFIX = 'https://accounts.google.com/'

/** The link, normalized, when it is Google's sign-in page over https; else
 * null. The protocol already refuses anything else; this is the second check,
 * at the place the link is opened, where a desktop hands it to the operating
 * system. A link whose text is not already its own normalized form (spaces,
 * backslashes, an explicit port, a line break the parser would drop) is
 * refused rather than repaired: what opens is exactly what was checked. */
export function safeSignInLink(url: string | null | undefined): string | null {
  if (!url) return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const href = parsed.href
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'accounts.google.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    !href.startsWith(GOOGLE_SIGN_IN_PREFIX) ||
    url.toLowerCase() !== href.toLowerCase()
  ) {
    return null
  }
  return href
}

export function describeProviderSignIn(
  state: ProviderAuthState | undefined,
  displayName: string,
  context: {
    /** The provider's health `auth`: a stored sign-in the provider refuses
     * (revoked, expired) reads as expired, not signed in. */
    healthAuth?: ProviderHealth['auth'] | undefined
    /** Why the state could not be read, when it could not. */
    readError?: string | null | undefined
    /** The provider's health `install`: with no CLI there is nothing to sign
     * in with, so Sign in is not offered. */
    healthInstall?: ProviderHealth['install'] | undefined
  } = {},
): ProviderSignInView {
  const base = {
    link: null,
    askForCode: false,
    codeLabel:
      state?.redirectKind === 'loopback'
        ? 'Address of the page Google sent you to'
        : `Code from the ${displayName} page`,
    canStart: false,
    canCancel: false,
    canSignOut: false,
    canRetry: false,
    busy: false,
  }
  const detail = (text: string | null | undefined) => (text ? { detail: text } : {})
  if (!state) {
    return context.readError
      ? {
          ...base,
          headline: 'Could not read the sign-in',
          detail: context.readError,
          tone: 'error',
          canRetry: true,
        }
      : { ...base, headline: 'Checking sign-in…', tone: 'muted' }
  }
  if (context.healthInstall === 'missing' && !isRunning(state)) {
    return {
      ...base,
      headline: `${displayName} CLI not installed`,
      detail: `Install it (\`agy\`) on the machine running OpenManager, then sign in.`,
      tone: 'error',
      canSignOut: state.signedIn === true,
    }
  }
  const expired = state.signedIn === true && context.healthAuth === 'unauthenticated'
  /** At rest: whatever the last flow did, what the profile holds now. */
  const atRest = (extra: string | null): ProviderSignInView => {
    if (expired) {
      return {
        ...base,
        headline: 'Sign-in expired',
        detail: `${displayName} no longer accepts this Google sign-in. Sign in again.`,
        tone: 'error',
        canStart: true,
        canSignOut: true,
      }
    }
    if (state.signedIn) {
      return {
        ...base,
        headline: 'Signed in with Google',
        ...detail(extra),
        tone: 'ready',
        canSignOut: true,
      }
    }
    return {
      ...base,
      headline: 'Not signed in',
      detail: extra ?? `Sign in with the Google account you use for ${displayName}.`,
      tone: state.phase === 'failed' || state.phase === 'timeout' ? 'error' : 'warning',
      canStart: true,
    }
  }
  switch (state.phase) {
    case 'starting':
      return {
        ...base,
        headline: state.ownedByYou ? 'Starting Google sign-in…' : 'Signing in on another device',
        ...detail(state.message),
        tone: 'muted',
        canCancel: true,
        busy: true,
      }
    case 'waiting_for_code': {
      const link = state.ownedByYou ? safeSignInLink(state.authorizationUrl) : null
      const replacing =
        state.ownedByYou && state.signedIn
          ? ` Continuing replaces the current sign-in and stops ${displayName}'s running chats.`
          : ''
      return {
        ...base,
        headline: state.ownedByYou ? 'Waiting for your code' : 'Signing in on another device',
        ...detail(state.message ? `${state.message}${replacing}` : null),
        tone: 'warning',
        link,
        askForCode: link !== null,
        canCancel: true,
        busy: true,
      }
    }
    case 'verifying':
      return {
        ...base,
        headline: 'Finishing sign-in with Google…',
        ...detail(state.message),
        tone: 'muted',
        canCancel: true,
        busy: true,
      }
    case 'signed_in':
      return atRest(null)
    case 'cancelled':
    case 'timeout':
    case 'failed':
      return atRest([state.message, state.detail].filter(Boolean).join(' ') || null)
    case 'idle':
      return atRest(state.message)
  }
}

function isRunning(state: ProviderAuthState): boolean {
  return (
    state.phase === 'starting' || state.phase === 'waiting_for_code' || state.phase === 'verifying'
  )
}

/** The words for a refused command: a phone paired without `admin` (shown
 * to people as "Manage access") is the common case, and it deserves more
 * than "capability missing". */
export function signInErrorText(error: unknown): string {
  if (isEnvironmentClientError(error)) {
    if (error.code === 'capability_missing') {
      return 'This device cannot change sign-ins. Pair it again with Manage access ticked, or sign in from the computer the environment runs on.'
    }
    return error.message
  }
  return error instanceof Error ? error.message : 'Something went wrong. Try again.'
}

export type ProviderSignInControls = {
  /** The environment can run sign-ins and this provider is one it can sign in. */
  available: boolean
  state: ProviderAuthState | undefined
  /** The provider's health `auth`, for `describeProviderSignIn`. */
  healthAuth: ProviderHealth['auth'] | undefined
  /** The provider's health `install`, for `describeProviderSignIn`. */
  healthInstall: ProviderHealth['install'] | undefined
  /** A command this client sent is waiting for its answer. */
  pending: boolean
  /** Why the last command was refused, for the user. */
  error: string | null
  /** Why reading the state failed, while it has never been read. */
  readError: string | null
  /** Read the state again. */
  reload: () => void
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

const selectHealthAuth = (providerId: string) => (state: EnvironmentState) =>
  state.providers[providerId]?.health.auth

const selectHealthInstall = (providerId: string) => (state: EnvironmentState) =>
  state.providers[providerId]?.health.install

/** Drive one provider's sign-in through the open environment.
 *
 * The state is read on every (re)connect, not only on mount: reading is what
 * has the environment send later changes to this connection, and that ends
 * with the connection. A phone sent to the browser for the Google page is
 * usually reconnected by the time the user is back; without a fresh read it
 * would never hear how its sign-in ended. A command answered `not_found` (a
 * sign-in that ended, or a server that restarted, meanwhile) reads it again
 * too, so the card shows what is true instead of a dead link. */
export function useProviderSignIn(providerId: string): ProviderSignInControls {
  const client = useEnvironmentClient()
  const connection = useConnectionState()
  const connected = connection.phase === 'connected'
  const offered = useEnvironmentState(useMemo(() => selectSignIn(providerId), [providerId]))
  const state = useEnvironmentState(useMemo(() => selectAuth(providerId), [providerId]))
  const healthAuth = useEnvironmentState(useMemo(() => selectHealthAuth(providerId), [providerId]))
  const healthInstall = useEnvironmentState(
    useMemo(() => selectHealthInstall(providerId), [providerId]),
  )
  const available = offered && connection.capabilities.includes(PROVIDER_SIGN_IN_CAPABILITY)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const reads = useRef(0)

  const reload = useCallback(() => {
    const read = ++reads.current
    client.commands.getProviderAuth(providerId).then(
      () => {
        if (read === reads.current) setReadError(null)
      },
      (caught: unknown) => {
        if (read === reads.current) setReadError(signInErrorText(caught))
      },
    )
  }, [client, providerId])

  useEffect(() => {
    if (available && connected) reload()
  }, [available, connected, reload])

  const run = useCallback(
    async (task: () => Promise<unknown>): Promise<boolean> => {
      setPending(true)
      setError(null)
      try {
        await task()
        return true
      } catch (caught) {
        setError(signInErrorText(caught))
        // The sign-in this client was acting on is gone: show what is.
        if (isEnvironmentClientError(caught) && caught.code === 'not_found') reload()
        return false
      } finally {
        setPending(false)
      }
    },
    [reload],
  )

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

  return {
    available,
    state,
    healthAuth,
    healthInstall,
    pending,
    error,
    readError: state ? null : readError,
    reload,
    start,
    submit,
    cancel,
    signOut,
  }
}
