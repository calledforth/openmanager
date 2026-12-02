import { useEffect, useState } from 'react'
import { Linking, TextInput, View } from 'react-native'
import { describeProviderSignIn, useProviderSignIn } from '@openmanager/app-core/logic'

import { usePhoneTheme } from '../theme/ThemeProvider'
import { ProviderMark } from '../ui/ProviderMark'
import { GroupNote } from './DevicesSection'
import { SettingsRow } from './SettingsRow'

/**
 * Sign a provider in from the phone, for a provider whose CLI runs on the
 * environment (Antigravity): the same flow and words as web and desktop
 * (`describeProviderSignIn`). The Google link opens in the phone's browser;
 * the code Google's page shows is pasted back here. Renders nothing for a
 * provider the environment cannot sign in this way.
 *
 * Changing a sign-in needs the Manage access permission. A phone paired without it is
 * told so when it tries, rather than offered nothing, so the owner learns
 * where to go.
 */
/** How long "Tap again to sign out" waits for the second tap. */
const SIGN_OUT_CONFIRM_MS = 5_000

export function ProviderSignInRows({
  providerId,
  displayName,
}: {
  providerId: string
  displayName: string
}) {
  const theme = usePhoneTheme()
  const signIn = useProviderSignIn(providerId)
  const [typed, setTyped] = useState<{ flowId: string | null; code: string }>({
    flowId: null,
    code: '',
  })
  const [confirmingSignOut, setConfirmingSignOut] = useState(false)
  // A second tap must follow the first soon, or the row goes back to asking.
  useEffect(() => {
    if (!confirmingSignOut) return
    const timer = setTimeout(() => setConfirmingSignOut(false), SIGN_OUT_CONFIRM_MS)
    return () => clearTimeout(timer)
  }, [confirmingSignOut])
  if (!signIn.available) return null
  // A code typed for one sign-in is never offered to the next.
  const flowId = signIn.state?.flowId ?? null
  const code = typed.flowId === flowId ? typed.code : ''
  const setCode = (next: string) => setTyped({ flowId, code: next })
  const view = describeProviderSignIn(signIn.state, displayName, {
    healthAuth: signIn.healthAuth,
    healthInstall: signIn.healthInstall,
    readError: signIn.readError,
  })
  const icon = <ProviderMark providerId={providerId} size={17} />
  const submit = async () => {
    const value = code.trim()
    if (!value) return
    if (await signIn.submit(value)) setCode('')
  }

  return (
    <>
      <SettingsRow
        icon={icon}
        // Named: these rows come after the whole provider list, so the mark
        // alone would not say which provider they sign in.
        title={`${displayName}: ${view.headline}`}
        {...(view.detail ? { sub: view.detail } : {})}
        accessibilityLabel={`${displayName} sign-in: ${view.headline}${view.detail ? `, ${view.detail}` : ''}`}
      />
      {view.canRetry ? <SettingsRow icon={null} title="Try again" onPress={signIn.reload} /> : null}
      {view.canStart ? (
        <SettingsRow
          icon={null}
          title={signIn.pending ? 'Starting…' : 'Sign in with Google'}
          onPress={signIn.pending ? undefined : signIn.start}
        />
      ) : null}
      {view.link ? (
        <SettingsRow
          icon={null}
          title="Open Google sign-in"
          sub="Sign in, then copy the code the page shows."
          onPress={() => {
            void Linking.openURL(view.link!).catch(() => undefined)
          }}
        />
      ) : null}
      {view.askForCode ? (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            marginLeft: 56,
            marginRight: 12,
            marginVertical: 6,
            paddingHorizontal: 12,
            paddingVertical: 10,
            borderRadius: 10,
            backgroundColor: theme.hover,
          }}
        >
          <TextInput
            accessibilityLabel={view.codeLabel}
            value={code}
            onChangeText={setCode}
            editable={!signIn.pending}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            returnKeyType="done"
            onSubmitEditing={() => void submit()}
            placeholder={view.codeLabel}
            placeholderTextColor={theme.faint}
            style={{
              flex: 1,
              fontFamily: 'Geist-Regular',
              fontSize: 15,
              color: theme.fg,
              paddingVertical: 0,
            }}
          />
        </View>
      ) : null}
      {view.askForCode ? (
        <SettingsRow
          icon={null}
          title={signIn.pending ? 'Sending…' : 'Continue'}
          onPress={signIn.pending || !code.trim() ? undefined : () => void submit()}
        />
      ) : null}
      {view.canCancel ? (
        <SettingsRow
          icon={null}
          title={signIn.pending ? 'Working…' : 'Cancel sign-in'}
          onPress={signIn.pending ? undefined : signIn.cancel}
        />
      ) : null}
      {view.canSignOut ? (
        <SettingsRow
          icon={null}
          danger={confirmingSignOut}
          title={confirmingSignOut ? 'Tap again to sign out' : 'Sign out'}
          {...(confirmingSignOut
            ? { sub: 'Running chats stop and resume once signed in again.' }
            : {})}
          onPress={() => {
            if (!confirmingSignOut) {
              setConfirmingSignOut(true)
              return
            }
            setConfirmingSignOut(false)
            signIn.signOut()
          }}
        />
      ) : null}
      {signIn.error ? <GroupNote words={signIn.error} tone="error" /> : null}
    </>
  )
}
