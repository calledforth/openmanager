// Ported from T3 Code (MIT): apps/server/src/provider/AntigravityAuth.ts,
// antigravityAuthSupport.ts and the `codeLogin` in Drivers/AntigravityDriver.ts.

import * as acp from '@agentclientprotocol/sdk'
import { spawn as nodeSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import type { HostDeps } from '../../host.js'
import {
  ChildProcessLifecycle,
  treeKiller,
  type TerminableChild,
} from '../ChildProcessLifecycle.js'
import {
  ANTIGRAVITY_BROWSER_MARKER,
  AntigravityLineSplitter,
  antigravityLoginResponse,
  findAntigravityUrlCandidate,
  validateAntigravityUrlCandidate,
  type AntigravityAuthorizationRequest,
  type AntigravityOutputStream,
  type AntigravityRedirectKind,
} from './antigravity-login-url.js'

/** In-app Google sign-in for the Antigravity provider, without a terminal.
 *
 * `agy acp --login` is Google's own remote-friendly sign-in: it prints a
 * Google link, reads one line from stdin (the code the Antigravity page shows,
 * or that page's URL), exchanges it with Google itself and stores the result
 * in the profile. OpenManager only relays the link and the pasted code. It
 * never talks to Google, never reads the stored token, and never handles a
 * token at all; T3 Code removed its own Google calls for the same reason (a
 * terms-of-service and account-ban risk).
 *
 * Every OpenManager install signs in to its own isolated profile (the
 * `--gemini-dir` the core provider passes), so signing in or out here never
 * touches the user's own `agy` login. That isolation depends on the
 * environment built by `antigravityIsolationEnv`: without it the 1.5 CLI
 * keeps sign-ins in one OS keyring entry shared by every profile, and a
 * sign-out here would sign the user's terminal out too. The core provider must
 * spawn its ACP sessions with the same environment, or they will look in the
 * keyring and not find the sign-in made here.
 *
 * What runs is `antigravity-login-url.ts`'s parsing over a child process this
 * module owns; `antigravity-login.fixtures.ts` holds the real CLI output it
 * was built against. */

// ---------------------------------------------------------------------------
// Profile layout

/** `--app-data-dir`. The CLI joins it beneath `--gemini-dir`, even when given
 * an absolute path, so a relative name keeps everything inside the profile. */
export const ANTIGRAVITY_APP_DATA_DIR = 'antigravity-acp'

/** Where a forced-file sign-in lives, inside `<profile>/antigravity-acp/`.
 * Checked in order. `antigravity-oauth-token` is what 1.5.21 opens and its
 * ACP `logout` unlinks (observed with strace); `acp_token.json` is what T3
 * Code's tests name for earlier 1.5 runtimes. Only existence and size are ever
 * looked at: the contents are a credential and are never read. */
export const ANTIGRAVITY_TOKEN_FILE_NAMES = ['antigravity-oauth-token', 'acp_token.json'] as const

/** Cached account state the 1.5.21 ACP `logout` also removes. Not a
 * credential, but stale after a sign-out. */
const AUTH_STATE_CACHE = ['cache', 'acp-auth-state.json'] as const

export type AntigravityAuthMethod =
  | 'oauth-personal'
  | 'oauth-business'
  | 'gemini-api-key'
  | 'agent-platform'

/** The methods signed in through Google in a browser, which this module runs.
 * `gemini-api-key` and `agent-platform` take a key or Application Default
 * Credentials from provider settings instead; they are typed so callers can
 * route on them, but there is no sign-in flow to run for them here. */
export type AntigravityBrowserLoginMethod = 'oauth-personal' | 'oauth-business'

export function isAntigravityBrowserLoginMethod(
  method: AntigravityAuthMethod,
): method is AntigravityBrowserLoginMethod {
  return method === 'oauth-personal' || method === 'oauth-business'
}

/** `agy acp` arguments for a profile, shared with sign-out so both address
 * exactly the directory a session will read. */
export function antigravityAcpArgs(profileDir: string): string[] {
  return ['acp', '--gemini-dir', profileDir, '--app-data-dir', ANTIGRAVITY_APP_DATA_DIR]
}

function appDataPath(profileDir: string, ...segments: string[]): string {
  return join(profileDir, ANTIGRAVITY_APP_DATA_DIR, ...segments)
}

// ---------------------------------------------------------------------------
// Environment

/** Inherited variables that would steer the CLI away from the profile's own
 * sign-in or method, or that this module sets itself. Compared upper-cased,
 * because Windows environment keys are case-insensitive and an alias such as
 * `Gemini_Api_Key` would otherwise slip through. */
const STRIPPED_ENV_KEYS = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'GEMINI_HOME',
  'AGY_ACP_FORCE_FILE_STORAGE',
  'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  'BROWSER',
  'PYTHONUNBUFFERED',
  'ELECTRON_RUN_AS_NODE',
  // An inherited pipe whose owner exited makes Electron-as-Node print
  // Crashpad errors to stderr.
  'CHROME_CRASHPAD_PIPE_NAME',
])

/** Without a display the CLI prints the link instead of opening a browser on
 * the host, which may be a headless server nobody is sitting at. */
const DISPLAY_ENV_KEYS = new Set(['DISPLAY', 'WAYLAND_DISPLAY'])

/** The environment every Antigravity process for this profile must run with:
 * the sign-in here, the ACP sessions that use it, and sign-out.
 *
 * - `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`: 1.5.21 keeps the sign-in in a file
 *   inside the profile instead of the OS keyring when this is set to anything
 *   (checked against its own log line). The keyring entry is one per machine,
 *   not per profile.
 * - `SSH_CONNECTION`: earlier 1.5 runtimes ignore that variable and pick file
 *   storage only when they believe they run over SSH (T3 Code's workaround).
 *   An inherited real value is kept.
 * - `AGY_ACP_FORCE_FILE_STORAGE`: the name older runtimes read.
 * - `AGY_CLI_DISABLE_AUTO_UPDATE=true`: OpenManager does not manage the CLI.
 *   The interactive CLI documents "true" and keeps updating with "1".
 * - `GEMINI_HOME`: belt and braces next to `--gemini-dir`. */
export function antigravityIsolationEnv(input: {
  baseEnv: NodeJS.ProcessEnv
  profileDir: string
}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(input.baseEnv)) {
    if (value === undefined || STRIPPED_ENV_KEYS.has(key.toUpperCase())) continue
    env[key] = value
  }
  return {
    ...env,
    SSH_CONNECTION: input.baseEnv.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0',
    GEMINI_HOME: input.profileDir,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    AGY_ACP_FORCE_FILE_STORAGE: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  }
}

/** `antigravityIsolationEnv` plus what only a sign-in process needs: no
 * display, and BROWSER pointed at a helper that writes the link to stderr in
 * case a runtime tries to open a browser anyway (Python-era runtimes did; the
 * 1.5.21 `--login` was not seen to, with or without a display). */
export function antigravityLoginEnv(input: {
  baseEnv: NodeJS.ProcessEnv
  profileDir: string
  /** From `antigravityBrowserHelperCommand`; omitted when none could be built. */
  browserCommand?: string | undefined
}): Record<string, string> {
  const env = antigravityIsolationEnv(input)
  for (const key of Object.keys(env)) {
    if (DISPLAY_ENV_KEYS.has(key.toUpperCase())) delete env[key]
  }
  return {
    ...env,
    ...(input.browserCommand ? { BROWSER: input.browserCommand } : {}),
    PYTHONUNBUFFERED: '1',
    // The helper runs this process's own runtime, which in the desktop app is
    // Electron; this makes it behave as Node. Only the sign-in child gets it:
    // in a session it would leak into tools the agent runs.
    ELECTRON_RUN_AS_NODE: '1',
  }
}

/** Exits 0 on EPIPE so a cancelled sign-in does not make the CLI fall back to
 * another browser. */
const BROWSER_HELPER_SOURCE =
  `process.stderr.on("error",()=>process.exit(0)).write(` +
  `"${ANTIGRAVITY_BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",` +
  `()=>process.exit(0))`

function quoteBrowserArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

/** A BROWSER value that runs `runtimePath -e <helper> -- %s`, or `undefined`
 * when the path cannot be expressed safely.
 *
 * Python's `webbrowser` splits BROWSER on the platform path separator before
 * it parses quotes, so a `:` (POSIX) or `;` (Windows) anywhere would cut the
 * command in two. Windows paths are written with forward slashes for the same
 * shlex-style parsing, which treats a backslash as an escape. */
export function antigravityBrowserHelperCommand(input: {
  runtimePath: string
  platform: NodeJS.Platform
}): string | undefined {
  const runtime =
    input.platform === 'win32' ? input.runtimePath.replaceAll('\\', '/') : input.runtimePath
  if (/[\r\n\0]/.test(runtime) || runtime.includes('%s')) return undefined
  const command = [runtime, '-e', BROWSER_HELPER_SOURCE, '--', '%s']
    .map(quoteBrowserArgument)
    .join(' ')
  return command.includes(input.platform === 'win32' ? ';' : ':') ? undefined : command
}

// ---------------------------------------------------------------------------
// Profile state, without spawning

export type AntigravitySignInStatus =
  | { signedIn: true; /** Name inside `<profile>/antigravity-acp/`. */ tokenFile: string }
  | { signedIn: false }

/** Whether the profile holds a stored Google sign-in, from the token file's
 * existence alone: no process, no network, contents never read.
 *
 * Cheap enough for every provider-health poll, which matters because spawning
 * the CLI is not (T3 Code measured about a minute per launch on Windows,
 * where its one-file runtime unpacks each time). It answers "has credentials",
 * not "credentials still work": a revoked or expired sign-in still has a file
 * until the CLI notices, and the ACP `session/new` error (-32000, auth
 * required) is what says so. */
export async function readAntigravitySignInStatus(
  profileDir: string,
): Promise<AntigravitySignInStatus> {
  for (const name of ANTIGRAVITY_TOKEN_FILE_NAMES) {
    try {
      const info = await stat(appDataPath(profileDir, name))
      if (info.isFile() && info.size > 0) return { signedIn: true, tokenFile: name }
    } catch {
      // Missing or unreadable: not this one.
    }
  }
  return { signedIn: false }
}

/** Record the chosen method in the profile's `settings.json` (merged into
 * whatever is there), so the ACP server that later uses this sign-in reads it
 * as that method. `--login` itself prints the same Google link either way.
 * Never holds a credential. */
export async function writeAntigravityAuthMethod(
  profileDir: string,
  method: AntigravityAuthMethod,
  gcp?: { project?: string | undefined; location?: string | undefined },
): Promise<void> {
  const directory = appDataPath(profileDir)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, 'settings.json')
  let settings: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (isRecord(parsed)) settings = parsed
  } catch {
    // Absent or unreadable: the profile is OpenManager's own, start fresh.
  }
  const auth = isRecord(settings.auth) ? settings.auth : {}
  const next: Record<string, unknown> = { ...settings, auth: { ...auth, type: method } }
  if (gcp && (gcp.project || gcp.location)) {
    const existing = isRecord(settings.gcp) ? settings.gcp : {}
    next.gcp = {
      ...existing,
      ...(gcp.project ? { project: gcp.project } : {}),
      ...(gcp.location ? { location: gcp.location } : {}),
    }
  }
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, file)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ---------------------------------------------------------------------------
// Sign-in flow types

export type AntigravityLoginPhase =
  /** Spawned; no link yet. */
  | 'starting'
  /** The link is ready; waiting for the user to paste the code. */
  | 'waiting_for_code'
  /** The code went to the CLI; waiting for it to finish with Google. */
  | 'verifying'
  | 'signed_in'
  | 'cancelled'
  | 'timeout'
  | 'failed'

export type AntigravityLoginFailureReason =
  /** The binary could not be started at all. */
  | 'spawn_failed'
  /** The CLI exited before it showed a link. */
  | 'exited_before_link'
  /** The CLI printed a Google link that failed validation. Never shown. */
  | 'invalid_link'
  /** The CLI printed a second, different link in one sign-in. */
  | 'multiple_links'
  /** Google refused the code (expired, used, or for another sign-in). */
  | 'rejected_code'
  /** The user did not approve access on Google's page. */
  | 'denied'
  | 'subscription_required'
  /** The CLI could not reach Google. */
  | 'network'
  /** The CLI said it signed in, but no sign-in was stored in the profile. */
  | 'no_token'
  /** Any other "couldn't log in" from the CLI. */
  | 'login_failed'
  /** The CLI exited in a way none of the above explains. */
  | 'exited'

export type AntigravityTimeoutStage = 'startup' | 'code' | 'exchange'

export type AntigravityLoginResult =
  | { outcome: 'signed_in'; tokenFile: string; message: string }
  | { outcome: 'cancelled'; message: string }
  | { outcome: 'timeout'; stage: AntigravityTimeoutStage; message: string }
  | {
      outcome: 'failed'
      reason: AntigravityLoginFailureReason
      message: string
      /** The CLI's own failure line, sanitized: no URLs' queries, no code,
       * nothing token-shaped, at most 300 characters. For a details view. */
      detail?: string
    }

/** What a client needs to render the flow. Safe to send to any client that
 * may manage this provider: the link carries no secret (its `state` and PKCE
 * challenge are useless without the verifier the CLI keeps), and nothing else
 * here comes from the CLI unvalidated. */
export type AntigravityLoginSnapshot = {
  loginId: string
  profileDir: string
  method: AntigravityBrowserLoginMethod
  phase: AntigravityLoginPhase
  /** Set only in `waiting_for_code`. */
  authorizationUrl: string | null
  /** `code`: paste the code from the Antigravity page (or its URL).
   * `loopback`: paste the URL the browser was redirected to. */
  redirectKind: AntigravityRedirectKind | null
  /** One user-facing sentence for the current phase. */
  message: string
  startedAt: string
  /** When the current wait gives up, ISO. Null once finished. */
  deadline: string | null
  result: AntigravityLoginResult | null
}

export type AntigravityAuthErrorCode =
  /** Another sign-in or a sign-out is running for this profile. */
  | 'busy'
  /** The flow has no link yet. */
  | 'not_waiting'
  /** A code was already sent for this flow. */
  | 'already_submitted'
  /** The pasted text is neither a code nor this sign-in's page URL. The flow
   * keeps waiting; the user can paste again. */
  | 'invalid_code'
  /** The flow has finished. */
  | 'not_active'
  | 'unsupported_method'
  /** The profile's settings or the throwaway working directory could not be
   * written. */
  | 'setup_failed'
  | 'sign_out_failed'

export class AntigravityAuthError extends Error {
  override readonly name = 'AntigravityAuthError'
  constructor(
    readonly code: AntigravityAuthErrorCode,
    message: string,
  ) {
    super(message)
  }
}

export interface AntigravityLogin {
  readonly id: string
  readonly profileDir: string
  snapshot(): AntigravityLoginSnapshot
  /** Called on every snapshot change, including the final one. Returns an
   * unsubscribe. Listener errors are swallowed. */
  subscribe(listener: (snapshot: AntigravityLoginSnapshot) => void): () => void
  /** Settles once the flow has finished *and* its process is gone. Never
   * rejects. */
  readonly result: Promise<AntigravityLoginResult>
  /** Send the pasted code or page URL to the CLI. Throws
   * `AntigravityAuthError` without changing the flow when the input is not
   * acceptable. */
  submitCode(input: string): void
  /** Stop the flow and its process tree. Resolves with the final result,
   * which is `cancelled` unless the flow had already finished. */
  cancel(): Promise<AntigravityLoginResult>
}

export type AntigravitySignOutResult = {
  /** `acp`: the CLI's own `logout` request ran, then leftovers were removed.
   * `files`: the token files were removed directly (no binary given, or the
   * ACP route failed; see `acpError`). */
  via: 'acp' | 'files'
  /** Profile-relative paths that existed and were removed by us. Files the
   * CLI's own logout removed are not listed. */
  removed: string[]
  /** Why the ACP route was not used, for logs. */
  acpError?: string
}

/** The spawned child as this module uses it; Node's `ChildProcess` satisfies
 * it, and tests substitute an in-process fake. */
export type AntigravityChildProcess = TerminableChild & {
  on(event: 'error', listener: (error: Error) => void): unknown
}

export type AntigravitySpawn = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string
    env: Record<string, string>
    /** True only for a `.cmd`/`.bat` on Windows; `command` is then the whole
     * escaped command line and `args` is empty. */
    shell: boolean
  },
) => AntigravityChildProcess

export type AntigravityAuthTimeouts = {
  /** Spawn to link. Generous: T3 Code saw a minute of runtime unpacking on
   * Windows before the CLI does anything. */
  startupMs: number
  /** Link shown to code pasted: the user is signing in to Google. */
  codeMs: number
  /** Code sent to CLI exit: one token exchange with Google. */
  exchangeMs: number
  /** Whole ACP sign-out, spawn included. */
  signOutMs: number
  /** SIGTERM to SIGKILL. */
  terminateGraceMs: number
}

export const DEFAULT_ANTIGRAVITY_AUTH_TIMEOUTS: AntigravityAuthTimeouts = {
  startupMs: 120_000,
  codeMs: 600_000,
  exchangeMs: 90_000,
  signOutMs: 90_000,
  terminateGraceMs: 2_000,
}

export type AntigravityAuthDeps = {
  spawn?: AntigravitySpawn
  log?: HostDeps['log']
  platform?: NodeJS.Platform
  /** Whole-tree kill; defaults to `taskkill /T` on Windows, none elsewhere. */
  killTree?: (pid: number) => Promise<boolean>
  /** The JavaScript runtime the BROWSER helper runs with. */
  helperRuntimePath?: string
  /** Parent of each flow's throwaway working directory. */
  tempDir?: string
  timeouts?: Partial<AntigravityAuthTimeouts>
  now?: () => number
  /** Removes one sign-in file at sign-out; a seam for tests, where a locked
   * file cannot be produced on demand. */
  removeFile?: (path: string) => Promise<void>
}

// ---------------------------------------------------------------------------
// Messages

const MESSAGES = {
  starting: 'Starting Google sign-in.',
  waitingCode: 'Open the Google sign-in link, then paste the code from the Antigravity page here.',
  waitingLoopback:
    'Open the Google sign-in link, then paste the address of the page it redirects to here.',
  verifying: 'Waiting for Google to finish sign-in.',
  signedIn: 'Signed in with Google.',
  cancelled: 'Google sign-in was cancelled.',
  noCodeEntered: 'Google sign-in was cancelled before a code was entered.',
  codeTimeout: 'Google sign-in expired. Start sign-in again.',
  exchangeTimeout:
    "Antigravity did not finish signing in with Google. Check this machine's network connection, then start sign-in again.",
  invalidCode: "Paste the code from the Antigravity page, or that page's full address.",
} as const

function startupTimeoutMessage(ms: number): string {
  const minutes = ms / 60_000
  const span = Number.isInteger(minutes)
    ? `${minutes} minute${minutes === 1 ? '' : 's'}`
    : `${Math.round(ms / 1000)} seconds`
  return `Antigravity did not show a Google sign-in link within ${span}. Its runtime may be stuck starting on this machine.`
}

/** Map the CLI's `couldn't log in: …` line to a reason and a sentence. */
function classifyLoginFailure(detail: string): {
  reason: AntigravityLoginFailureReason
  message: string
} {
  if (/SUBSCRIPTION_REQUIRED/i.test(detail)) {
    return {
      reason: 'subscription_required',
      message: 'Google requires an eligible Antigravity subscription for this account.',
    }
  }
  if (/access_denied|denied access/i.test(detail)) {
    return { reason: 'denied', message: 'Google sign-in was not approved. Start sign-in again.' }
  }
  if (/invalid_grant|invalid_request|code_verifier|malformed auth code/i.test(detail)) {
    return {
      reason: 'rejected_code',
      message:
        'Google did not accept that code. It may have expired or belong to an earlier sign-in. Start sign-in again.',
    }
  }
  if (
    /dial tcp|no such host|i\/o timeout|connection refused|connection reset|network is unreachable|tls handshake|x509|context deadline exceeded/i.test(
      detail,
    )
  ) {
    return {
      reason: 'network',
      message:
        "Antigravity could not reach Google. Check this machine's network connection, then start sign-in again.",
    }
  }
  return {
    reason: 'login_failed',
    message: 'Antigravity could not finish Google sign-in. Start sign-in again.',
  }
}

/** Make a CLI line safe to show and log: no code the user pasted, nothing
 * shaped like a Google code or token, URLs cut to origin and path. */
export function sanitizeAntigravityDetail(text: string, secrets: readonly string[] = []): string {
  let value = text
  for (const secret of secrets) {
    if (secret.length >= 4) value = value.split(secret).join('[redacted]')
  }
  value = value
    .replace(/https?:\/\/[^\s"'<>]+/g, (match) => {
      try {
        const url = new URL(match)
        return `${url.origin}${url.pathname}`
      } catch {
        return '[url]'
      }
    })
    // Google auth codes (4/0…), access tokens (ya29.…), refresh tokens (1//…).
    .replace(/\b4\/[\w.~-]+/g, '[redacted]')
    .replace(/\bya29\.[\w.~-]+/g, '[redacted]')
    .replace(/(^|[^\w/])1\/\/[\w.~-]+/g, '$1[redacted]')
    .replace(/\b(Bearer)\s+\S+/gi, '$1 [redacted]')
    .trim()
  // Control characters (terminal escapes included) have no place in a UI line.
  value = [...value]
    .filter((char) => {
      const code = char.charCodeAt(0)
      return code === 0x09 || (code >= 0x20 && code !== 0x7f)
    })
    .join('')
  return value.length > 300 ? `${value.slice(0, 299)}…` : value
}

// ---------------------------------------------------------------------------
// Spawning

/** `cmd.exe` metacharacters, as `codex/CodexAppServerClient.ts` escapes them
 * (the cross-spawn rules). Only a `.cmd`/`.bat` shim goes through a shell;
 * `agy.exe` is spawned directly. */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g

function escapeCmdArgument(arg: string): string {
  let quoted = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')
  quoted = `"${quoted}"`
  return quoted.replace(CMD_META, '^$1').replace(CMD_META, '^$1')
}

function escapeCmdCommand(command: string): string {
  return command.replace(CMD_META, '^$1')
}

/** The command and arguments to spawn, shell-wrapped only where Windows needs
 * it. Exported for tests. */
export function antigravitySpawnCommand(
  binaryPath: string,
  args: readonly string[],
  platform: NodeJS.Platform,
): { command: string; args: string[]; shell: boolean } {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath)) {
    return {
      command: [escapeCmdCommand(binaryPath), ...args.map(escapeCmdArgument)].join(' '),
      args: [],
      shell: true,
    }
  }
  return { command: binaryPath, args: [...args], shell: false }
}

const defaultSpawn: AntigravitySpawn = (command, args, options) =>
  nodeSpawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    shell: options.shell,
    // A host without a console (the Windows service) would otherwise open an
    // empty terminal window for the child.
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

/** Resolve after `ms`, without holding the process open. */
function delay(ms: number): Promise<void> {
  return new Promise<void>((resolveDelay) => {
    setTimeout(resolveDelay, ms).unref?.()
  })
}

/** How long after `exit` the output streams get to deliver their last lines:
 * `exit` can beat the final stdout chunk, and a descendant that inherited the
 * pipe can keep it open indefinitely. */
const OUTPUT_DRAIN_MS = 1_000

function profileKey(profileDir: string, platform: NodeJS.Platform): string {
  const absolute = resolve(profileDir)
  // Case-insensitive filesystems by default: two spellings, one profile.
  return platform === 'win32' || platform === 'darwin' ? absolute.toLowerCase() : absolute
}

// ---------------------------------------------------------------------------
// Controller

type ProfileOperation =
  | { kind: 'login'; login: LoginFlow }
  | { kind: 'logout'; done: Promise<unknown> }
  /** Claimed synchronously while `startLogin` prepares, so two concurrent
   * calls cannot both pass the busy check. */
  | { kind: 'reserved' }

/** Owns every Antigravity sign-in and sign-out on this host, one at a time
 * per profile. The server should hold exactly one: the per-profile lock lives
 * here. */
export class AntigravityAuthController {
  private readonly operations = new Map<string, ProfileOperation>()
  private readonly spawn: AntigravitySpawn
  private readonly log: HostDeps['log']
  private readonly platform: NodeJS.Platform
  private readonly killTree: ((pid: number) => Promise<boolean>) | undefined
  private readonly helperRuntimePath: string
  private readonly tempDir: string
  private readonly timeouts: AntigravityAuthTimeouts
  private readonly now: () => number
  private readonly removeFile: (path: string) => Promise<void>

  constructor(deps: AntigravityAuthDeps = {}) {
    this.spawn = deps.spawn ?? defaultSpawn
    this.log = deps.log ?? (() => undefined)
    this.platform = deps.platform ?? process.platform
    this.timeouts = { ...DEFAULT_ANTIGRAVITY_AUTH_TIMEOUTS, ...deps.timeouts }
    this.killTree =
      deps.killTree ??
      (this.platform === 'win32' ? treeKiller(this.timeouts.terminateGraceMs) : undefined)
    this.helperRuntimePath = deps.helperRuntimePath ?? process.execPath
    this.tempDir = deps.tempDir ?? tmpdir()
    this.now = deps.now ?? Date.now
    // Never recursive: these are files, and a directory under one of these
    // names is not ours to delete.
    this.removeFile = deps.removeFile ?? ((path) => rm(path, { force: true }))
  }

  /** The running sign-in for a profile, so a client that reconnects can pick
   * up the same link instead of starting over. */
  activeLogin(profileDir: string): AntigravityLogin | undefined {
    const operation = this.operations.get(profileKey(profileDir, this.platform))
    return operation?.kind === 'login' ? operation.login : undefined
  }

  /** Whether the profile holds a sign-in; see `readAntigravitySignInStatus`. */
  status(profileDir: string): Promise<AntigravitySignInStatus> {
    return readAntigravitySignInStatus(profileDir)
  }

  /** Start `agy acp --login` for a profile. Resolves once the process is
   * spawned; the link arrives later through `subscribe`/`snapshot`.
   *
   * Throws `AntigravityAuthError('busy')` while another sign-in or a sign-out
   * runs for the same profile, and `unsupported_method` for a method that is
   * not a Google browser sign-in. Callers should stop the profile's running
   * ACP sessions first: the CLI replaces the stored sign-in under them. */
  async startLogin(input: {
    profileDir: string
    /** The resolved `agy`/`antigravity` executable. Trusted configuration
     * only, never a client-supplied value. */
    binaryPath: string
    method?: AntigravityBrowserLoginMethod
    baseEnv?: NodeJS.ProcessEnv
    /** For `oauth-business`, written to `settings.json` with the method. */
    gcp?: { project?: string | undefined; location?: string | undefined }
  }): Promise<AntigravityLogin> {
    const method = input.method ?? 'oauth-personal'
    if (!isAntigravityBrowserLoginMethod(method)) {
      throw new AntigravityAuthError(
        'unsupported_method',
        'This Antigravity sign-in method does not use a Google sign-in link.',
      )
    }
    const profileDir = resolve(input.profileDir)
    const key = profileKey(profileDir, this.platform)
    // "Start again" straight after a cancel or failure: wait out the old
    // process instead of answering busy.
    const previous = this.operations.get(key)
    if (previous?.kind === 'login' && previous.login.isFinished) await previous.login.result
    this.claim(key)
    let cwd: string | undefined
    try {
      await writeAntigravityAuthMethod(profileDir, method, input.gcp)
      cwd = await mkdtemp(join(this.tempDir, 'openmanager-antigravity-login-'))
    } catch (error) {
      this.operations.delete(key)
      if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => undefined)
      this.log({
        scope: 'agent-runtime',
        level: 'warn',
        message: 'Antigravity sign-in setup failed',
        data: { error: errorCode(error) },
      })
      throw new AntigravityAuthError(
        'setup_failed',
        'Could not prepare the Antigravity profile for sign-in.',
      )
    }
    const browserCommand = antigravityBrowserHelperCommand({
      runtimePath: this.helperRuntimePath,
      platform: this.platform,
    })
    const env = antigravityLoginEnv({
      baseEnv: input.baseEnv ?? process.env,
      profileDir,
      browserCommand,
    })
    const login = new LoginFlow({
      id: randomUUID(),
      profileDir,
      method,
      cwd,
      env,
      binaryPath: input.binaryPath,
      spawn: this.spawn,
      platform: this.platform,
      killTree: this.killTree,
      log: this.log,
      timeouts: this.timeouts,
      now: this.now,
    })
    this.operations.set(key, { kind: 'login', login })
    void login.result.then(() => {
      const current = this.operations.get(key)
      if (current?.kind === 'login' && current.login === login) this.operations.delete(key)
    })
    login.begin()
    return login
  }

  /** Sign the profile out. Cancels a running sign-in for it first.
   *
   * With a binary, runs the CLI's own ACP `logout` (what T3 Code does, and
   * what clears anything else the CLI keeps), then removes any token file
   * still there. Without one, or when the ACP route fails, removes the token
   * files directly; 1.5.21's logout was observed to do exactly that. Throws
   * `AntigravityAuthError('sign_out_failed')` only when a sign-in is still
   * stored afterwards. Callers should stop the profile's ACP sessions first:
   * on Windows a running session can hold the file open. */
  async signOut(input: {
    profileDir: string
    binaryPath?: string
    baseEnv?: NodeJS.ProcessEnv
  }): Promise<AntigravitySignOutResult> {
    const profileDir = resolve(input.profileDir)
    const key = profileKey(profileDir, this.platform)
    const existing = this.operations.get(key)
    if (existing?.kind === 'login') {
      await existing.login.cancel()
    }
    this.claim(key)
    const work = this.runSignOut(profileDir, input)
    this.operations.set(key, { kind: 'logout', done: work })
    try {
      return await work
    } finally {
      const current = this.operations.get(key)
      if (current?.kind === 'logout' && current.done === work) this.operations.delete(key)
    }
  }

  /** Cancel every running sign-in. For host shutdown. */
  async dispose(): Promise<void> {
    const logins = [...this.operations.values()].flatMap((operation) =>
      operation.kind === 'login' ? [operation.login] : [],
    )
    await Promise.all(logins.map((login) => login.cancel()))
  }

  private claim(key: string): void {
    const existing = this.operations.get(key)
    // A finished sign-in whose cleanup callback has not run yet is not busy.
    if (existing?.kind === 'login' && existing.login.isSettled) this.operations.delete(key)
    if (this.operations.has(key)) {
      throw new AntigravityAuthError(
        'busy',
        'Antigravity sign-in or sign-out is already in progress for this profile.',
      )
    }
    this.operations.set(key, { kind: 'reserved' })
  }

  private async runSignOut(
    profileDir: string,
    input: { binaryPath?: string; baseEnv?: NodeJS.ProcessEnv },
  ): Promise<AntigravitySignOutResult> {
    let acpError: string | undefined
    if (input.binaryPath) {
      try {
        await this.acpLogout(profileDir, input.binaryPath, input.baseEnv ?? process.env)
      } catch (error) {
        acpError = error instanceof Error ? error.message : String(error)
        this.log({
          scope: 'agent-runtime',
          level: 'warn',
          message: 'Antigravity ACP logout failed; removing the stored sign-in directly',
          data: { error: sanitizeAntigravityDetail(acpError) },
        })
      }
    } else {
      acpError = 'No Antigravity binary was given.'
    }
    const removed: string[] = []
    const targets = [
      ...ANTIGRAVITY_TOKEN_FILE_NAMES.map((name) => [ANTIGRAVITY_APP_DATA_DIR, name]),
      [ANTIGRAVITY_APP_DATA_DIR, ...AUTH_STATE_CACHE],
    ]
    for (const segments of targets) {
      const file = join(profileDir, ...segments)
      try {
        if (!(await stat(file)).isFile()) continue
      } catch {
        continue
      }
      try {
        await this.removeFile(file)
        removed.push(segments.join('/'))
      } catch (error) {
        this.log({
          scope: 'agent-runtime',
          level: 'warn',
          message: 'Could not remove an Antigravity sign-in file',
          data: { file: segments.join('/'), error: errorCode(error) },
        })
      }
    }
    if ((await readAntigravitySignInStatus(profileDir)).signedIn) {
      throw new AntigravityAuthError(
        'sign_out_failed',
        'Antigravity sign-out failed: the sign-in is still stored. Stop running Antigravity sessions and try again.',
      )
    }
    return acpError === undefined ? { via: 'acp', removed } : { via: 'files', removed, acpError }
  }

  /** `agy acp` → `initialize` → `logout`, then stop the process. Throws when
   * the runtime does not advertise `agentCapabilities.auth.logout`. */
  private async acpLogout(
    profileDir: string,
    binaryPath: string,
    baseEnv: NodeJS.ProcessEnv,
  ): Promise<void> {
    const cwd = await mkdtemp(join(this.tempDir, 'openmanager-antigravity-logout-'))
    const spec = antigravitySpawnCommand(binaryPath, antigravityAcpArgs(profileDir), this.platform)
    let lifecycle: ChildProcessLifecycle | undefined
    let timer: NodeJS.Timeout | undefined
    try {
      const child = this.spawn(spec.command, spec.args, {
        cwd,
        // No display and no BROWSER helper wanted: logout opens nothing.
        env: antigravityLoginEnv({ baseEnv, profileDir }),
        shell: spec.shell,
      })
      lifecycle = new ChildProcessLifecycle(child, {
        graceMs: this.timeouts.terminateGraceMs,
        log: this.log,
        scope: 'agent-runtime',
        label: 'Antigravity sign-out',
        ...(this.killTree ? { killTree: this.killTree } : {}),
      })
      child.stdin.on('error', () => undefined)
      // Drain stderr so a chatty runtime cannot fill the pipe and stall.
      child.stderr.resume()
      const failed = new Promise<never>((_, reject) => {
        child.on('error', (error) =>
          reject(new Error(`Could not start Antigravity (${errorCode(error)}).`)),
        )
        void lifecycle!.exited.then((exit) =>
          reject(
            new Error(
              `Antigravity exited during sign-out (${exit.signal ?? `code ${exit.exitCode}`}).`,
            ),
          ),
        )
        timer = setTimeout(
          () => reject(new Error('Antigravity sign-out timed out.')),
          this.timeouts.signOutMs,
        )
        timer.unref?.()
      })
      // The exit this method's own `terminate` causes rejects it too, with
      // nobody left listening.
      failed.catch(() => undefined)
      const connection = new acp.ClientSideConnection(
        () => ({
          requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
          sessionUpdate: async () => undefined,
        }),
        acp.ndJsonStream(
          Writable.toWeb(child.stdin),
          Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
        ),
      )
      const initialized = await Promise.race([
        connection.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} }),
        failed,
      ])
      const capabilities: unknown = initialized.agentCapabilities
      const auth = isRecord(capabilities) ? capabilities.auth : undefined
      if (!isRecord(auth) || !isRecord(auth.logout)) {
        throw new Error('This Antigravity version does not support sign-out over ACP.')
      }
      await Promise.race([connection.logout({}), failed])
    } finally {
      if (timer) clearTimeout(timer)
      if (lifecycle) await lifecycle.terminate({ reason: 'disposed' }).catch(() => undefined)
      await rm(cwd, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

function errorCode(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string') return error.code
  return error instanceof Error ? error.name : 'unknown'
}

// ---------------------------------------------------------------------------
// One sign-in

type LoginFlowOptions = {
  id: string
  profileDir: string
  method: AntigravityBrowserLoginMethod
  cwd: string
  env: Record<string, string>
  binaryPath: string
  spawn: AntigravitySpawn
  platform: NodeJS.Platform
  killTree: ((pid: number) => Promise<boolean>) | undefined
  log: HostDeps['log']
  timeouts: AntigravityAuthTimeouts
  now: () => number
}

class LoginFlow implements AntigravityLogin {
  readonly id: string
  readonly profileDir: string
  readonly result: Promise<AntigravityLoginResult>
  private resolveResult!: (result: AntigravityLoginResult) => void
  private state: AntigravityLoginSnapshot
  private readonly listeners = new Set<(snapshot: AntigravityLoginSnapshot) => void>()
  private child: AntigravityChildProcess | undefined
  private lifecycle: ChildProcessLifecycle | undefined
  private pending: AntigravityAuthorizationRequest | undefined
  private submitted: string | undefined
  private timer: NodeJS.Timeout | undefined
  /** The first terminal result decided; later causes (the exit a cancel
   * provokes) do not override it. */
  private finalResult: AntigravityLoginResult | undefined
  private finishing: Promise<AntigravityLoginResult> | undefined
  /** The CLI's last status line worth classifying. */
  private failureLine: string | undefined
  private noCodeEntered = false
  private settled = false
  private stdoutDrained: Promise<void> = Promise.resolve()
  private stderrDrained: Promise<void> = Promise.resolve()

  constructor(private readonly options: LoginFlowOptions) {
    this.id = options.id
    this.profileDir = options.profileDir
    this.result = new Promise((resolveResult) => {
      this.resolveResult = resolveResult
    })
    this.state = {
      loginId: options.id,
      profileDir: options.profileDir,
      method: options.method,
      phase: 'starting',
      authorizationUrl: null,
      redirectKind: null,
      message: MESSAGES.starting,
      startedAt: new Date(options.now()).toISOString(),
      deadline: null,
      result: null,
    }
  }

  snapshot(): AntigravityLoginSnapshot {
    return { ...this.state }
  }

  subscribe(listener: (snapshot: AntigravityLoginSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Spawn and wire the child. Separate from the constructor so the
   * controller has registered the flow before any event can finish it. */
  begin(): void {
    const { options } = this
    const spec = antigravitySpawnCommand(
      options.binaryPath,
      [...antigravityAcpArgs(options.profileDir), '--login'],
      options.platform,
    )
    let child: AntigravityChildProcess
    try {
      child = options.spawn(spec.command, spec.args, {
        cwd: options.cwd,
        env: options.env,
        shell: spec.shell,
      })
    } catch (error) {
      void this.finish({
        outcome: 'failed',
        reason: 'spawn_failed',
        message: `Could not start Antigravity (${errorCode(error)}). Check the Antigravity CLI installation.`,
      })
      return
    }
    this.child = child
    this.lifecycle = new ChildProcessLifecycle(child, {
      graceMs: options.timeouts.terminateGraceMs,
      log: options.log,
      scope: 'agent-runtime',
      label: 'Antigravity sign-in',
      ...(options.killTree ? { killTree: options.killTree } : {}),
    })
    // A write after the CLI exited is EPIPE; the exit already tells the story.
    child.stdin.on('error', () => undefined)
    child.on('error', (error) => {
      // Before a pid this is a failed spawn (ENOENT, EACCES), and Node sends
      // no `exit` for it. After, it is a failed kill; the ladder handles that.
      if (child.pid !== undefined) return
      void this.finish({
        outcome: 'failed',
        reason: 'spawn_failed',
        message: `Could not start Antigravity (${errorCode(error)}). Check the Antigravity CLI installation.`,
      })
    })
    this.stdoutDrained = this.scan(child.stdout, 'stdout')
    this.stderrDrained = this.scan(child.stderr, 'stderr')
    void this.lifecycle.exited.then((exit) => this.onExit(exit.exitCode, exit.signal))
    this.setTimer(options.timeouts.startupMs, () => ({
      outcome: 'timeout',
      stage: 'startup',
      message: startupTimeoutMessage(options.timeouts.startupMs),
    }))
    this.emit()
  }

  submitCode(input: string): void {
    if (this.finalResult) {
      throw new AntigravityAuthError('not_active', 'This sign-in is no longer active.')
    }
    if (this.submitted !== undefined) {
      throw new AntigravityAuthError(
        'already_submitted',
        'The sign-in code was already sent. Wait for Google to finish.',
      )
    }
    if (!this.pending || !this.child) {
      throw new AntigravityAuthError(
        'not_waiting',
        'Wait for the Google sign-in link before you paste a code.',
      )
    }
    const response = antigravityLoginResponse(this.pending, input)
    if (response === undefined) {
      throw new AntigravityAuthError('invalid_code', MESSAGES.invalidCode)
    }
    this.submitted = response
    // One line, then EOF: if the CLI ever asked again it would read EOF and
    // exit rather than wait forever on a pipe nobody writes to.
    this.child.stdin.end(`${response}\n`)
    this.options.log({
      scope: 'agent-runtime',
      level: 'info',
      message: 'Antigravity sign-in code sent to the CLI',
      data: { loginId: this.id },
    })
    this.update({
      phase: 'verifying',
      authorizationUrl: null,
      message: MESSAGES.verifying,
    })
    this.setTimer(this.options.timeouts.exchangeMs, () => ({
      outcome: 'timeout',
      stage: 'exchange',
      message: MESSAGES.exchangeTimeout,
    }))
  }

  cancel(): Promise<AntigravityLoginResult> {
    return this.finish({ outcome: 'cancelled', message: MESSAGES.cancelled })
  }

  private scan(stream: NodeJS.ReadableStream, name: AntigravityOutputStream): Promise<void> {
    const splitter = new AntigravityLineSplitter((line) => this.onLine(line, name))
    stream.setEncoding?.('utf8')
    stream.on('data', (chunk: string | Buffer) => splitter.push(String(chunk)))
    const ended = new Promise<void>((resolveEnded) => {
      const done = (): void => {
        splitter.end()
        resolveEnded()
      }
      stream.once('end', done)
      stream.once('close', done)
    })
    return ended
  }

  private onLine(line: string, stream: AntigravityOutputStream): void {
    if (this.finalResult) return
    const text = line.trim()
    if (text.startsWith("couldn't log in")) {
      this.failureLine = text
      return
    }
    if (text.startsWith('login cancelled')) {
      this.noCodeEntered = true
      return
    }
    const candidate = findAntigravityUrlCandidate(line, stream)
    if (!candidate) return
    const request = validateAntigravityUrlCandidate(candidate)
    if (!request) {
      this.options.log({
        scope: 'agent-runtime',
        level: 'warn',
        message: 'Antigravity printed a sign-in link that failed validation; not shown',
        data: { loginId: this.id, stream },
      })
      // The CLI's own prompt line is the link; a bad one there means nothing
      // usable is coming. A helper or ACP line is a secondary source.
      if (candidate.kind === 'code' && stream === 'stdout') {
        void this.finish({
          outcome: 'failed',
          reason: 'invalid_link',
          message: 'Antigravity returned an invalid Google sign-in link. Start sign-in again.',
        })
      }
      return
    }
    this.onAuthorizationRequest(request)
  }

  private onAuthorizationRequest(request: AntigravityAuthorizationRequest): void {
    if (this.pending) {
      if (this.pending.authorizationUrl === request.authorizationUrl) return
      void this.finish({
        outcome: 'failed',
        reason: 'multiple_links',
        message: 'Antigravity started more than one Google sign-in. Start sign-in again.',
      })
      return
    }
    this.pending = request
    this.options.log({
      scope: 'agent-runtime',
      level: 'info',
      message: 'Antigravity sign-in link received',
      data: { loginId: this.id, redirectKind: request.kind },
    })
    this.update({
      phase: 'waiting_for_code',
      authorizationUrl: request.authorizationUrl,
      redirectKind: request.kind,
      message: request.kind === 'code' ? MESSAGES.waitingCode : MESSAGES.waitingLoopback,
    })
    this.setTimer(this.options.timeouts.codeMs, () => ({
      outcome: 'timeout',
      stage: 'code',
      message: MESSAGES.codeTimeout,
    }))
  }

  private async onExit(exitCode: number | null, signal: NodeJS.Signals | null): Promise<void> {
    if (this.finalResult) return
    // The failure line may be in the last chunk.
    await Promise.race([
      Promise.all([this.stdoutDrained, this.stderrDrained]),
      delay(OUTPUT_DRAIN_MS),
    ])
    if (this.finalResult) return
    void this.finish(await this.classifyExit(exitCode, signal))
  }

  private async classifyExit(
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<AntigravityLoginResult> {
    const how = signal ? `signal ${signal}` : `exit code ${exitCode}`
    if (exitCode === 0) {
      const status = await readAntigravitySignInStatus(this.profileDir)
      if (status.signedIn) {
        return { outcome: 'signed_in', tokenFile: status.tokenFile, message: MESSAGES.signedIn }
      }
      return {
        outcome: 'failed',
        reason: 'no_token',
        message:
          'Antigravity finished, but no sign-in was saved to its profile. This Antigravity version may store sign-ins elsewhere; update it and try again.',
      }
    }
    if (this.noCodeEntered) {
      return { outcome: 'cancelled', message: MESSAGES.noCodeEntered }
    }
    if (this.failureLine) {
      const detail = sanitizeAntigravityDetail(
        this.failureLine,
        this.submitted ? [this.submitted] : [],
      )
      return { outcome: 'failed', ...classifyLoginFailure(this.failureLine), detail }
    }
    if (!this.pending) {
      return {
        outcome: 'failed',
        reason: 'exited_before_link',
        message: `Antigravity stopped before it showed a Google sign-in link (${how}). Check that the Antigravity CLI runs on this machine.`,
      }
    }
    return {
      outcome: 'failed',
      reason: 'exited',
      message: `Antigravity stopped during sign-in (${how}). Start sign-in again.`,
    }
  }

  private setTimer(ms: number, result: () => AntigravityLoginResult): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.finish(result())
    }, ms)
    this.timer.unref?.()
    this.update({ deadline: new Date(this.options.now() + ms).toISOString() })
  }

  /** Decide the result once, stop the process tree, remove the throwaway
   * working directory, and only then settle `result`: the profile's lock is
   * released on that, and a new sign-in must not overlap a dying CLI. */
  private finish(result: AntigravityLoginResult): Promise<AntigravityLoginResult> {
    if (this.finishing) return this.finishing
    this.finalResult = result
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.pending = undefined
    const phase: AntigravityLoginPhase =
      result.outcome === 'signed_in'
        ? 'signed_in'
        : result.outcome === 'cancelled'
          ? 'cancelled'
          : result.outcome === 'timeout'
            ? 'timeout'
            : 'failed'
    this.options.log({
      scope: 'agent-runtime',
      level: result.outcome === 'failed' || result.outcome === 'timeout' ? 'warn' : 'info',
      message: 'Antigravity sign-in finished',
      data: {
        loginId: this.id,
        outcome: result.outcome,
        ...(result.outcome === 'failed' ? { reason: result.reason } : {}),
        ...(result.outcome === 'timeout' ? { stage: result.stage } : {}),
        ...(result.outcome === 'failed' && result.detail ? { detail: result.detail } : {}),
      },
    })
    // Shown at once, so a client is never left offering a dead link; the
    // lock follows only once the process is gone.
    this.update({ phase, authorizationUrl: null, message: result.message, deadline: null, result })
    this.listeners.clear()
    this.finishing = (async () => {
      if (this.lifecycle) {
        await this.lifecycle.terminate({ reason: 'disposed' }).catch(() => undefined)
      }
      await rm(this.options.cwd, { recursive: true, force: true }).catch(() => undefined)
      this.settled = true
      this.resolveResult(result)
      return result
    })()
    return this.finishing
  }

  /** The result is final and the process is gone. */
  get isSettled(): boolean {
    return this.settled
  }

  /** The result is final; the process may still be stopping. */
  get isFinished(): boolean {
    return this.finalResult !== undefined
  }

  private update(patch: Partial<AntigravityLoginSnapshot>): void {
    this.state = { ...this.state, ...patch }
    this.emit()
  }

  private emit(): void {
    const snapshot = this.snapshot()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // A broken subscriber must not break the flow.
      }
    }
  }
}
