// Ported from T3 Code (MIT): apps/server/src/provider/antigravityAuthSupport.ts.
import { existsSync } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readlink,
  rm,
  rmdir,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { HostDeps } from '../../host.js'

/** Where Antigravity's CLI keeps its data inside the profile (`--app-data-dir`):
 * the sign-in, `settings.json`, conversations, logs. `antigravity-cli` is the
 * CLI's own default, so the ACP server and print mode (`agy -p`, which takes
 * no `--app-data-dir`) read the same sign-in and settings; verified with
 * 1.5.21 under strace. The CLI joins it beneath `--gemini-dir` even when it is
 * absolute, so it stays relative. The one constant every user of the profile
 * goes by. */
export const ANTIGRAVITY_APP_DATA_DIR = 'antigravity-cli'

/** Where OpenManager's isolated Antigravity profile lives. */
export type AntigravityProfilePaths = {
  /** A home of its own: `<root>/.gemini` is the profile, laid out as the
   * CLI lays out `~/.gemini`. A short-lived CLI process that only reads
   * `$HOME/.gemini` (print mode takes no `--gemini-dir`) can be run with
   * `HOME` (Windows: `USERPROFILE`) set to this. The ACP session process
   * never is: its tools run the user's own commands, which need the user's
   * real home (git identity, ssh, package credentials). */
  root: string
  /** The profile itself: `GEMINI_HOME` and `--gemini-dir`. */
  geminiDir: string
}

/**
 * The one profile OpenManager runs Antigravity's CLI against. Isolated from
 * the user's own `~/.gemini`, so the sign-in, hooks and MCP servers there are
 * not OpenManager's, and a sign-in made for OpenManager is kept to it.
 *
 * The single source of the paths: sessions, probes and the sign-in flow all
 * run the CLI against what this returns for the same `stateDir`.
 */
export function antigravityProfilePaths(stateDir: string): AntigravityProfilePaths {
  const root = join(resolve(stateDir), 'providers', 'antigravity')
  return { root, geminiDir: join(root, '.gemini') }
}

/** The arguments `agy acp` is run with against the profile. `--login` is
 * added by whoever runs the interactive sign-in. */
export function antigravityAcpArgs(geminiDir: string): string[] {
  return ['acp', '--gemini-dir', geminiDir, '--app-data-dir', ANTIGRAVITY_APP_DATA_DIR]
}

/** Variables taken out of the CLI's environment, upper-cased (Windows keys
 * are case-insensitive, so every spelling goes). Credentials and projects a
 * user's shell carries for Google's other tools would otherwise override the
 * profile's own sign-in; `BROWSER` would let the CLI open one. */
// Every `AGY_*`: besides the ones set below, the CLI reads others that
// change how it signs in, verified with 1.5.21: `AGY_ADC_AUTH=1` runs on the
// user's gcloud Application Default Credentials (their billing), and the
// `AGY_LLM_GATEWAY_*` family runs through a gateway with no Google sign-in.
const REMOVED_PREFIXES = ['GOOGLE_CLOUD_', 'AGY_']
const REMOVED_KEYS = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_GENAI_USE_ENTERPRISE',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'CLOUDSDK_CONFIG',
  'GEMINI_HOME',
  'BROWSER',
  'PYTHONUNBUFFERED',
  // Endpoint overrides the binary reads: the profile talks to Google's own.
  'CLOUD_CODE_URL',
  'GOOGLE_GEMINI_BASE_URL',
])

/** The variables that keep the CLI on the isolated profile, whatever the
 * base environment says. Shared by sessions, probes and the sign-in command
 * so all three find the sign-in in the same place.
 *
 * - `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`: keep the sign-in in a file in the
 *   profile (`<geminiDir>/antigravity-cli/antigravity-oauth-token`) instead
 *   of the OS keyring, which holds one entry shared by every profile and by
 *   the user's own terminal `agy`. 1.5.21 honours this one and ignores
 *   `AGY_ACP_FORCE_FILE_STORAGE`, which is still set for older CLIs.
 * - `SSH_CONNECTION`: the CLI then also believes it runs remotely, so it
 *   keeps file storage and never opens a browser (`authenticate` answers "No
 *   browser is available here" instead). A real SSH session's value is kept.
 * - `GEMINI_HOME`: the profile.
 */
export function antigravityIsolationVars(
  geminiDir: string,
  base: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  return {
    GEMINI_HOME: geminiDir,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    AGY_ACP_FORCE_FILE_STORAGE: '1',
    SSH_CONNECTION: readKey(base, 'SSH_CONNECTION') || '127.0.0.1 0 127.0.0.1 0',
  }
}

/**
 * The CLI's whole environment for a session or probe: `base` without
 * anything that would sign it in some other way (Google credentials and
 * projects a user's shell carries for Google's other tools, `BROWSER`, any
 * `AGY_ACP_*`), plus `antigravityIsolationVars`. `HOME` is never changed: the
 * agent's tools run the user's own commands, which need the user's home.
 */
export function antigravityEnvironment(
  base: Readonly<Record<string, string | undefined>>,
  options: { geminiDir: string },
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (REMOVED_KEYS.has(upper) || REMOVED_PREFIXES.some((prefix) => upper.startsWith(prefix)))
      continue
    env[key] = value
  }
  return {
    ...env,
    ...antigravityIsolationVars(options.geminiDir, base),
    // The CLI's troubleshooting docs name "true"; with "1" it still updates.
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    PYTHONUNBUFFERED: '1',
  }
}

function readKey(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const match = Object.keys(env).find((candidate) => candidate.toUpperCase() === key)
  return match === undefined ? undefined : env[match]
}

/** Where the CLI keeps the profile's Google sign-in under file token
 * storage. Its absence means the profile is not signed in; its presence
 * only that it was (the sign-in may since have expired or been revoked). */
export function antigravityTokenPath(geminiDir: string): string {
  return join(geminiDir, ANTIGRAVITY_APP_DATA_DIR, 'antigravity-oauth-token')
}

/** `settings.json` in the profile: the sign-in method only, so a native
 * logout clears that method's credentials and nothing else. Never a
 * credential. */
export const ANTIGRAVITY_PROFILE_SETTINGS = `${JSON.stringify({ auth: { type: 'oauth-personal' } })}\n`

/** The user's home as the CLI's Python side reads it
 * (`os.path.expanduser`): USERPROFILE, then HOMEDRIVE+HOMEPATH on Windows;
 * HOME elsewhere. */
export function antigravityUserHome(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  fallback: string = homedir(),
): string {
  if (platform === 'win32') {
    if (env.USERPROFILE) return env.USERPROFILE
    if (env.HOMEDRIVE && env.HOMEPATH) return `${env.HOMEDRIVE}${env.HOMEPATH}`
    return fallback
  }
  return env.HOME || fallback
}

/** Skill folders the CLI reads under `GEMINI_HOME`, linked from the user's
 * own `~/.gemini` so skills they installed for Antigravity work here too.
 * `~/.agents/skills` is not one: `.agents/skills` is per project. The
 * `antigravity-cli` here is the folder's name in the user's own `~/.gemini`,
 * the CLI's default, not `ANTIGRAVITY_APP_DATA_DIR`, though they agree. */
const SKILL_DIRECTORIES = [
  ['config', 'skills'],
  ['antigravity-cli', 'skills'],
] as const
/** Standing rules and the skills registry, from the user's `~/.gemini`. */
const USER_CONFIG_FILES = [['AGENTS.md'], ['GEMINI.md'], ['config', 'skills.json']] as const

/**
 * Create the profile if need be and bring it up to date: private (0700),
 * `settings.json` naming Google sign-in, and the user's own skills and rules
 * linked in (copied on Windows, where linking a file needs elevation).
 *
 * Idempotent and safe to run at every launch. Linking is best effort and
 * logged: a skill that cannot be linked costs that skill, never the session.
 * The profile itself must be created; failing that, the CLI cannot run.
 */
export async function prepareAntigravityProfile(input: {
  paths: AntigravityProfilePaths
  platform?: NodeJS.Platform
  userHome?: string
  log?: HostDeps['log']
}): Promise<void> {
  const platform = input.platform ?? process.platform
  const geminiDir = resolve(input.paths.geminiDir)
  const appData = join(geminiDir, ANTIGRAVITY_APP_DATA_DIR)
  for (const directory of [resolve(input.paths.root), geminiDir, appData]) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    // `mkdir` leaves an existing directory's mode alone, and the umask can
    // narrow a new one but never widen it; set it outright.
    if (platform !== 'win32') await chmod(directory, 0o700)
  }
  const settings = join(appData, 'settings.json')
  const current = await readFile(settings, 'utf8').catch(() => undefined)
  if (current !== ANTIGRAVITY_PROFILE_SETTINGS)
    await writeFile(settings, ANTIGRAVITY_PROFILE_SETTINGS, { mode: 0o600 })
  const userGemini = join(input.userHome ?? antigravityUserHome(platform, process.env), '.gemini')
  await linkUserConfig({ geminiDir, userGemini, platform, log: input.log })
}

async function linkUserConfig(input: {
  geminiDir: string
  userGemini: string
  platform: NodeJS.Platform
  log?: HostDeps['log']
}): Promise<void> {
  const windows = input.platform === 'win32'
  const entries: Array<{ link: string; target: string; type: 'dir' | 'junction' | 'file' }> = [
    ...SKILL_DIRECTORIES.map((segments) => ({
      link: join(input.geminiDir, ...segments),
      target: join(input.userGemini, ...segments),
      // A junction links a directory on Windows without elevation.
      type: windows ? ('junction' as const) : ('dir' as const),
    })),
    ...(windows
      ? []
      : USER_CONFIG_FILES.map((segments) => ({
          link: join(input.geminiDir, ...segments),
          target: join(input.userGemini, ...segments),
          type: 'file' as const,
        }))),
  ]
  for (const entry of entries) {
    try {
      await linkOne(entry)
    } catch (error) {
      input.log?.({
        scope: 'acp',
        level: 'warn',
        message: 'Antigravity user configuration is not linked into the profile',
        data: { link: entry.link, error: error instanceof Error ? error.message : String(error) },
      })
    }
  }
  if (windows) await copyUserConfigFiles(input)
}

async function linkOne(entry: {
  link: string
  target: string
  type: 'dir' | 'junction' | 'file'
}): Promise<void> {
  const existing = await readlink(entry.link).then(
    (value) => resolve(dirname(entry.link), value),
    () => undefined,
  )
  if (!existsSync(entry.target)) {
    // Nothing to link to. A link left from when there was would dangle, and
    // the CLI fails to create its own folder over a dangling link.
    if (existing !== undefined) await rm(entry.link, { force: true })
    return
  }
  if (existing !== undefined && samePath(existing, entry.target)) return
  if (existing !== undefined) {
    await rm(entry.link, { force: true })
  } else {
    const info = await lstat(entry.link).catch(() => undefined)
    if (info) {
      // An empty folder is the CLI's placeholder from a launch before the
      // user had any; `rmdir` refuses one with content, which is the user's
      // and is never deleted. A file the profile owns is left alone too.
      if (!info.isDirectory()) return
      await rmdir(entry.link)
    }
  }
  await mkdir(dirname(entry.link), { recursive: true })
  await symlink(entry.target, entry.link, entry.type)
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
    : resolve(left) === resolve(right)
}

/** Windows: the rule files are copied, refreshed each launch. A copy the
 * profile changed since (the record holds what was last copied) is left. */
async function copyUserConfigFiles(input: {
  geminiDir: string
  userGemini: string
  log?: HostDeps['log']
}): Promise<void> {
  const recordPath = join(input.geminiDir, '.openmanager-rule-copies.json')
  let record: Record<string, string> = {}
  try {
    const parsed: unknown = JSON.parse(await readFile(recordPath, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      record = Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
  } catch {
    // No record yet, or an unreadable one: start over.
  }
  for (const segments of USER_CONFIG_FILES) {
    const key = segments.join('/')
    const copy = join(input.geminiDir, ...segments)
    const source = join(input.userGemini, ...segments)
    try {
      const current = await readFile(copy, 'utf8').catch(() => undefined)
      if (current !== undefined && current !== record[key]) {
        delete record[key]
        continue
      }
      const text = await readFile(source, 'utf8').catch(() => undefined)
      if (text === undefined) {
        if (current !== undefined) await rm(copy, { force: true })
        delete record[key]
        continue
      }
      await mkdir(dirname(copy), { recursive: true })
      await copyFile(source, copy)
      record[key] = text
    } catch (error) {
      input.log?.({
        scope: 'acp',
        level: 'warn',
        message: 'Antigravity user configuration is not copied into the profile',
        data: { copy, error: error instanceof Error ? error.message : String(error) },
      })
    }
  }
  await writeFile(recordPath, JSON.stringify(record)).catch(() => undefined)
}

/** POSIX single quotes, which nothing inside can break out of. */
function shQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'"'"'`)}'`
}

/** PowerShell single quotes. */
function psQuote(value: string): string {
  // PowerShell also ends a single-quoted string at the typographic quotes.
  return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, (quote) => quote + quote)}'`
}

/**
 * The exact command that signs the profile in, for a terminal on the machine
 * the environment runs on: the CLI's own `--login`, against the same profile
 * and with the same environment a session gets, so the sign-in lands where
 * sessions look for it. Shown until the app can run the sign-in itself.
 */
export function antigravityLoginCommand(input: {
  command: string
  geminiDir: string
  platform: NodeJS.Platform
}): string {
  const args = [...antigravityAcpArgs(input.geminiDir), '--login']
  const vars = Object.entries({
    ...antigravityIsolationVars(input.geminiDir),
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  })
  // What a session runs without (`antigravityEnvironment`) is cleared for the
  // login too, so the shell's own Google credentials and agy settings
  // (`GEMINI_API_KEY`, `AGY_ADC_AUTH`, ...) cannot sign the profile in
  // another way than a session would read it.
  const removed = [...REMOVED_KEYS].filter((key) => !vars.some(([name]) => name === key))
  const prefixes = REMOVED_PREFIXES.map((prefix) => prefix.replace(/_$/, '')).join('|')
  if (input.platform === 'win32') {
    // PowerShell has no per-command environment: each variable's value is
    // saved, cleared or set for the login, and put back after (a real SSH
    // session's `SSH_CONNECTION` included), so the window is left as it was.
    const names = [...removed, ...vars.map(([key]) => key)].map(psQuote).join(',')
    const assignments = vars.map(([key, value]) => `$env:${key}=${psQuote(value)}`).join('; ')
    return (
      `$omSaved = @{}; ` +
      `foreach ($k in @(${names}) + @(Get-ChildItem env: | Where-Object { $_.Name -match '^(${prefixes})_' } | ForEach-Object { $_.Name })) ` +
      `{ if (-not $omSaved.ContainsKey($k)) { $omSaved[$k] = [Environment]::GetEnvironmentVariable($k); [Environment]::SetEnvironmentVariable($k, $null) } }; ` +
      `${assignments}; try { & ${psQuote(input.command)} ${args.map(psQuote).join(' ')} } ` +
      `finally { foreach ($k in $omSaved.Keys) { [Environment]::SetEnvironmentVariable($k, $omSaved[$k]) } }`
    )
  }
  // A subshell, so the terminal keeps its variables: the removed ones unset
  // (by name, and every `AGY_*`/`GOOGLE_CLOUD_*` the shell exports), then
  // the profile's set for the one command.
  const assignments = vars.map(([key, value]) => `${key}=${shQuote(value)}`).join(' ')
  return (
    `(unset ${removed.join(' ')}; ` +
    `for v in $(env | awk -F= '/^(${prefixes})_/ { print $1 }'); do unset "$v"; done; ` +
    `${assignments} exec ${shQuote(input.command)} ${args.map(shQuote).join(' ')})`
  )
}

/** What the user is told when the profile is not signed in (a failed turn's
 * `detail`): the in-app sign-in first, then the terminal command for where
 * the app cannot run it (a device paired without Admin, the desktop's legacy
 * Convex backend). */
export function antigravityLoginInstruction(input: {
  command: string
  geminiDir: string
  platform: NodeJS.Platform
}): string {
  return (
    `Antigravity is not signed in for OpenManager. ${ANTIGRAVITY_SIGN_IN_HINT} ` +
    'Or, in a terminal on the machine running OpenManager, run: ' +
    `${antigravityLoginCommand(input)} — then retry.`
  )
}

/** Where the in-app sign-in lives. */
export const ANTIGRAVITY_SIGN_IN_HINT =
  'Sign in from Settings → Providers → Antigravity → Sign in with Google.'
