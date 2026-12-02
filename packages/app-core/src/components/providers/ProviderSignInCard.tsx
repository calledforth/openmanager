import { useState, type FormEvent } from 'react'
import { ArrowSquareOutIcon } from '@phosphor-icons/react'
import { Button } from '../fluid/ui/button'
import { useEnvironmentClientOptional } from '../../providers/environment-client'
import {
  describeProviderSignIn,
  useProviderSignIn,
  type ProviderSignInTone,
} from '../../lib/provider-sign-in'
import { cn } from '../../lib/utils'

const TONE_CLASS: Record<ProviderSignInTone, string> = {
  ready: 'bg-emerald-400',
  warning: 'bg-amber-400',
  error: 'bg-red-400',
  muted: 'bg-[var(--basis-text-faint)]',
}

/**
 * Sign a provider in from settings, for a provider whose CLI runs on the
 * environment (Antigravity). Renders nothing unless the open environment can
 * run the sign-in and lists the provider as one it can sign in, so it can sit
 * under any provider row.
 *
 * The flow: Sign in → open the Google link (in this device's browser) → paste
 * the code the provider's page shows → done. The link opens in a new tab; on
 * desktop the window-open handler sends it to the system browser.
 */
export function ProviderSignInCard(props: {
  providerId: string
  displayName: string
  /** Lead the headline with the provider's name, where the card does not sit
   * under a row that already names it (the desktop menu lists it apart). */
  named?: boolean
  className?: string
}) {
  // Settings also renders with no environment connected.
  if (!useEnvironmentClientOptional()) return null
  return <ProviderSignInCardBody {...props} />
}

function ProviderSignInCardBody({
  providerId,
  displayName,
  named = false,
  className,
}: {
  providerId: string
  displayName: string
  named?: boolean
  className?: string
}) {
  const signIn = useProviderSignIn(providerId)
  const [typed, setTyped] = useState<{ flowId: string | null; code: string }>({
    flowId: null,
    code: '',
  })
  // The question "Sign out?" belongs to the moment it was asked: once the
  // sign-in changes (or sign-out stops being offered) it is not asked again
  // by itself when sign-out comes back.
  const [confirmingAt, setConfirmingAt] = useState<string | null>(null)
  // A code typed for one sign-in is never offered to the next.
  const flowId = signIn.state?.flowId ?? null
  const code = typed.flowId === flowId ? typed.code : ''
  const setCode = (next: string) => setTyped({ flowId, code: next })
  if (!signIn.available) return null
  const view = describeProviderSignIn(signIn.state, displayName, {
    healthAuth: signIn.healthAuth,
    healthInstall: signIn.healthInstall,
    readError: signIn.readError,
  })
  const moment = `${signIn.state?.flowId ?? ''}|${signIn.state?.phase ?? ''}|${String(signIn.state?.signedIn)}|${String(view.canSignOut)}`
  const confirmingSignOut = view.canSignOut && confirmingAt === moment
  const setConfirmingSignOut = (asking: boolean) => setConfirmingAt(asking ? moment : null)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const value = code.trim()
    if (!value) return
    if (await signIn.submit(value)) setCode('')
  }

  return (
    <div
      role="group"
      className={cn(
        'rounded-lg border border-[var(--basis-border-muted)] px-3 py-2.5 text-[12px]',
        className,
      )}
      aria-label={`${displayName} sign-in`}
    >
      <div className="flex items-center gap-2">
        <span
          aria-hidden
          className={cn('h-1.5 w-1.5 shrink-0 rounded-full', TONE_CLASS[view.tone])}
        />
        <div className="min-w-0 flex-1" role="status" aria-live="polite">
          <div className="text-[13px] text-foreground">
            {named ? `${displayName}: ${view.headline}` : view.headline}
          </div>
          {view.detail ? <div className="text-muted-foreground">{view.detail}</div> : null}
        </div>
        {view.canRetry ? (
          <Button type="button" size="compact" variant="tertiary" onClick={signIn.reload}>
            Try again
          </Button>
        ) : null}
        {view.canStart ? (
          <Button type="button" size="compact" disabled={signIn.pending} onClick={signIn.start}>
            Sign in with Google
          </Button>
        ) : null}
        {view.canCancel ? (
          <Button
            type="button"
            size="compact"
            variant="tertiary"
            disabled={signIn.pending}
            onClick={signIn.cancel}
          >
            Cancel
          </Button>
        ) : null}
        {view.canSignOut && !confirmingSignOut ? (
          <Button
            type="button"
            size="compact"
            variant="tertiary"
            disabled={signIn.pending}
            onClick={() => setConfirmingSignOut(true)}
          >
            Sign out
          </Button>
        ) : null}
      </div>

      {confirmingSignOut && view.canSignOut ? (
        <div className="mt-2 flex items-center gap-2">
          <span className="min-w-0 flex-1 text-muted-foreground">
            Sign {displayName} out? Its running chats stop and resume after you sign in again.
          </span>
          <Button
            type="button"
            size="compact"
            variant="tertiary"
            onClick={() => setConfirmingSignOut(false)}
          >
            Keep
          </Button>
          <Button
            type="button"
            size="compact"
            disabled={signIn.pending}
            onClick={() => {
              setConfirmingSignOut(false)
              signIn.signOut()
            }}
          >
            Sign out
          </Button>
        </div>
      ) : null}

      {view.link ? (
        <div className="mt-2 flex flex-col gap-2">
          <a
            href={view.link}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex w-fit items-center gap-1.5 text-[13px] text-foreground underline underline-offset-2"
          >
            Open Google sign-in
            <ArrowSquareOutIcon aria-hidden size={13} />
          </a>
          {view.askForCode ? (
            <form className="flex items-center gap-2" onSubmit={(event) => void submit(event)}>
              <input
                type="text"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                placeholder={view.codeLabel}
                aria-label={view.codeLabel}
                autoComplete="off"
                spellCheck={false}
                className="h-7 min-w-0 flex-1 rounded-md border border-[var(--basis-border-muted)] bg-transparent px-2 text-[12px] text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-focus-ring"
              />
              <Button type="submit" size="compact" disabled={signIn.pending || !code.trim()}>
                Continue
              </Button>
            </form>
          ) : null}
        </div>
      ) : null}

      {signIn.error ? (
        <p role="alert" className="mt-2 text-destructive">
          {signIn.error}
        </p>
      ) : null}
    </div>
  )
}
