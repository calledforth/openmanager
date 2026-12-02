// Ported from T3 Code (MIT): apps/server/src/provider/antigravityAuthSupport.ts.

/** What the Antigravity CLI prints and reads during Google sign-in, parsed
 * without trusting any of it.
 *
 * Pure: no process, no filesystem. `antigravity-login.ts` feeds it the CLI's
 * output line by line and the user's pasted reply. Kept apart so every shape
 * the CLI has been seen to print is pinned by a test against recorded output
 * (`antigravity-login.fixtures.ts`), not only against a fake child.
 *
 * Nothing here returns an unvalidated URL. The sign-in link is shown to the
 * user as something to click, and a link that only *looked* like Google's
 * would be a phishing primitive on a shared host, so anything off-shape is
 * dropped rather than passed through with a warning. */

/** `agy acp --login` (1.5.x) prints the link on its own line, indented. */
export const ANTIGRAVITY_GOOGLE_AUTH_PREFIX = 'https://accounts.google.com/'

/** The ACP server's own `authenticate` path prints this before the link. The
 * `--login` flow does not today, but older runtimes and the ACP path do, and a
 * CLI update that switches wording should not strand the user without a link. */
export const ANTIGRAVITY_ACP_AUTH_PREFIX =
  'Open the following link to authenticate the ACP server: '

/** Written to stderr by the BROWSER helper (`antigravity-login.ts`) in place
 * of opening a browser on the host. */
export const ANTIGRAVITY_BROWSER_MARKER = '__OPENMANAGER_ANTIGRAVITY_AUTH_URL__'

/** Where `agy acp --login` sends Google. That page shows a code for the user
 * to paste back; its own URL carries the same code and is accepted too. */
export const ANTIGRAVITY_CODE_REDIRECT_URI = 'https://antigravity.google/oauth-callback'

/** Google's sign-in URLs run to ~1 KB; this bound is for hostile input. */
export const MAX_AUTHORIZATION_URL_LENGTH = 16_384

/** Which redirect a sign-in link uses.
 *
 * - `code`: the remote-friendly `--login` flow. Google redirects to the
 *   Antigravity page, which shows a code.
 * - `loopback`: the ACP `authenticate` flow. Google redirects to a listener the
 *   CLI opened on 127.0.0.1; on a remote host the user pastes that redirect URL
 *   back instead. */
export type AntigravityRedirectKind = 'code' | 'loopback'

export type AntigravityAuthorizationRequest = {
  authorizationUrl: string
  redirectUri: string
  state: string
  kind: AntigravityRedirectKind
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

const LOOPBACK_REDIRECT = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/
/** A bare code as the Antigravity page shows it (`4/0Ab…`). No whitespace, so
 * nothing pasted can smuggle a second line into the CLI's stdin. */
const BARE_CODE = /^[\w./~-]{1,2048}$/

/** Parse a Google sign-in link the CLI printed, or `undefined` if it is not
 * exactly the shape the CLI produces.
 *
 * Checked, beyond "is a URL": https on `accounts.google.com` and nothing that
 * merely starts with it; the OAuth path for that redirect kind; no userinfo or
 * fragment; `response_type=code`; exactly one `state`, `redirect_uri` and
 * `response_type`, so a duplicated parameter cannot make the link we show and
 * the one Google reads disagree; and a redirect that is either the Antigravity
 * page or a loopback port above 1023. */
export function parseAntigravityAuthorizationUrl(
  candidate: string,
  kind: AntigravityRedirectKind,
): AntigravityAuthorizationRequest | undefined {
  if (candidate.length > MAX_AUTHORIZATION_URL_LENGTH || /\s/.test(candidate)) return undefined
  const url = parseUrl(candidate)
  if (url === undefined) return undefined
  const params = url.searchParams
  const state = params.get('state')
  const redirectUri = params.get('redirect_uri')
  if (
    url.origin !== 'https://accounts.google.com' ||
    url.pathname !== (kind === 'loopback' ? '/o/oauth2/v2/auth' : '/o/oauth2/auth') ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    params.getAll('state').length !== 1 ||
    params.getAll('redirect_uri').length !== 1 ||
    params.getAll('response_type').length !== 1 ||
    params.get('response_type') !== 'code' ||
    state === null ||
    state.length === 0 ||
    state.length > 512 ||
    /\s/.test(state) ||
    redirectUri === null
  ) {
    return undefined
  }
  if (kind === 'code') {
    if (redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI) return undefined
  } else {
    if (!LOOPBACK_REDIRECT.test(redirectUri)) return undefined
    const port = Number(parseUrl(redirectUri)?.port)
    // A privileged port would mean something other than the CLI is listening.
    if (!Number.isInteger(port) || port < 1_024 || port > 65_535) return undefined
  }
  return { authorizationUrl: candidate, redirectUri, state, kind }
}

/** Try both redirect kinds: the BROWSER helper and the ACP prefix can carry
 * either, depending on which CLI path produced them. */
export function parseAnyAntigravityAuthorizationUrl(
  candidate: string,
): AntigravityAuthorizationRequest | undefined {
  return (
    parseAntigravityAuthorizationUrl(candidate, 'code') ??
    parseAntigravityAuthorizationUrl(candidate, 'loopback')
  )
}

/** What may be written to the CLI's stdin for this sign-in: the bare code
 * the Antigravity page shows, or the full URL of the page the user landed on
 * when that URL answers *this* sign-in (same redirect, same `state`, exactly
 * one `code`). `undefined` for anything else, including any line break.
 *
 * The state check matters more than it looks: the 1.5.21 CLI does not compare
 * `state` itself (a pasted URL with a different state goes straight to
 * Google's token endpoint), so this is the only place a reply meant for a
 * different sign-in is caught. */
export function antigravityLoginResponse(
  pending: Pick<AntigravityAuthorizationRequest, 'redirectUri' | 'state'>,
  response: string,
): string | undefined {
  const value = response.trim()
  if (BARE_CODE.test(value)) return value
  if (value.length > MAX_AUTHORIZATION_URL_LENGTH || /\s/.test(value)) return undefined
  const url = parseUrl(value)
  if (
    url === undefined ||
    `${url.origin}${url.pathname}` !== pending.redirectUri ||
    url.username !== '' ||
    url.password !== '' ||
    url.searchParams.getAll('state').length !== 1 ||
    url.searchParams.get('state') !== pending.state ||
    url.searchParams.getAll('code').length !== 1 ||
    !url.searchParams.get('code')
  ) {
    return undefined
  }
  return value
}

/** Where a candidate link was found, for the scanner below. */
export type AntigravityOutputStream = 'stdout' | 'stderr'

/** A link candidate pulled out of one output line, before validation. */
export type AntigravityUrlCandidate = {
  url: string
  /** Which redirect kind the source implies; `undefined` tries both. */
  kind: AntigravityRedirectKind | undefined
}

/** Find a sign-in link candidate in one line of CLI output.
 *
 * Three sources, matching what the CLI and our BROWSER helper print:
 * - stdout, a line that (once trimmed) starts with the Google prefix — the
 *   1.5.x `--login` prompt, recorded in the fixtures;
 * - either stream, the ACP server's "Open the following link…" line;
 * - stderr, the BROWSER helper's marker followed by a JSON string.
 *
 * Returns the raw candidate; the caller validates it. Malformed helper JSON
 * yields nothing rather than throwing. */
export function findAntigravityUrlCandidate(
  line: string,
  stream: AntigravityOutputStream,
): AntigravityUrlCandidate | undefined {
  const text = line.endsWith('\r') ? line.slice(0, -1) : line
  const trimmed = text.trim()
  if (stream === 'stdout' && trimmed.startsWith(ANTIGRAVITY_GOOGLE_AUTH_PREFIX)) {
    return { url: trimmed, kind: 'code' }
  }
  if (trimmed.startsWith(ANTIGRAVITY_ACP_AUTH_PREFIX)) {
    return { url: trimmed.slice(ANTIGRAVITY_ACP_AUTH_PREFIX.length).trim(), kind: undefined }
  }
  if (stream === 'stderr' && trimmed.startsWith(ANTIGRAVITY_BROWSER_MARKER)) {
    try {
      const decoded: unknown = JSON.parse(trimmed.slice(ANTIGRAVITY_BROWSER_MARKER.length))
      return typeof decoded === 'string' ? { url: decoded, kind: undefined } : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

/** Validate a candidate against the kind its source implies. */
export function validateAntigravityUrlCandidate(
  candidate: AntigravityUrlCandidate,
): AntigravityAuthorizationRequest | undefined {
  return candidate.kind === undefined
    ? parseAnyAntigravityAuthorizationUrl(candidate.url)
    : parseAntigravityAuthorizationUrl(candidate.url, candidate.kind)
}

/** Longest line the scanner keeps buffering. A link line is ~1 KB; anything
 * past this is not one, and an unbounded buffer is a memory hazard if the CLI
 * (or something wearing its name) streams without newlines. */
export const MAX_SCANNED_LINE_LENGTH =
  Math.max(ANTIGRAVITY_BROWSER_MARKER.length, ANTIGRAVITY_ACP_AUTH_PREFIX.length) +
  MAX_AUTHORIZATION_URL_LENGTH +
  64

/** Split a byte stream's text into lines across chunk boundaries, dropping
 * any line that grows past `MAX_SCANNED_LINE_LENGTH` (and the rest of it, up
 * to its newline) instead of buffering it. */
export class AntigravityLineSplitter {
  private pending = ''
  private discarding = false

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: string): void {
    const parts = chunk.split('\n')
    const last = parts.pop() ?? ''
    for (const part of parts) {
      if (this.discarding) {
        this.discarding = false
        this.pending = ''
        continue
      }
      const line = this.pending + part
      this.pending = ''
      if (line.length <= MAX_SCANNED_LINE_LENGTH) this.onLine(line)
    }
    if (this.discarding) return
    this.pending += last
    if (this.pending.length > MAX_SCANNED_LINE_LENGTH) {
      this.pending = ''
      this.discarding = true
    }
  }

  /** The stream ended: a final line without a newline still counts. */
  end(): void {
    if (!this.discarding && this.pending.length > 0) this.onLine(this.pending)
    this.pending = ''
    this.discarding = false
  }
}
