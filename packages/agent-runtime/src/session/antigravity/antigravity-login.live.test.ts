import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AntigravityAuthController,
  readAntigravitySignInStatus,
  type AntigravityLoginSnapshot,
} from './antigravity-login.js'

/** The real Antigravity CLI. Opt in with
 * `OPENMANAGER_LIVE_ANTIGRAVITY_BIN=/path/to/agy`. Needs no Google account
 * and completes no sign-in: it stops at the link, then signs a fresh,
 * never-signed-in profile out over ACP. Uses a throwaway profile, never the
 * user's own `~/.gemini`. */
const binaryPath = process.env.OPENMANAGER_LIVE_ANTIGRAVITY_BIN

describe.skipIf(!binaryPath)('Antigravity sign-in, live', () => {
  it(
    'shows a validated Google link, then cancels and signs out',
    { timeout: 300_000 },
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'om-agy-live-'))
      const profileDir = join(root, 'profile')
      const auth = new AntigravityAuthController()
      try {
        const login = await auth.startLogin({ profileDir, binaryPath: binaryPath! })
        const waiting = await new Promise<AntigravityLoginSnapshot>((resolve, reject) => {
          const check = (snapshot: AntigravityLoginSnapshot): void => {
            if (snapshot.phase === 'waiting_for_code') resolve(snapshot)
            else if (snapshot.result) reject(new Error(JSON.stringify(snapshot.result)))
          }
          login.subscribe(check)
          check(login.snapshot())
        })
        expect(waiting.redirectKind).toBe('code')
        const url = new URL(waiting.authorizationUrl!)
        expect(url.origin).toBe('https://accounts.google.com')
        expect(url.searchParams.get('redirect_uri')).toBe(
          'https://antigravity.google/oauth-callback',
        )

        expect(await login.cancel()).toMatchObject({ outcome: 'cancelled' })
        expect(await readAntigravitySignInStatus(profileDir)).toEqual({ signedIn: false })

        const signedOut = await auth.signOut({ profileDir, binaryPath: binaryPath! })
        expect(signedOut).toEqual({ via: 'acp', removed: [] })
      } finally {
        await auth.dispose()
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})
