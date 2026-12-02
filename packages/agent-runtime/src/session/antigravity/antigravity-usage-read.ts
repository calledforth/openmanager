import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import type { UsageLimitsResult } from '@agentpack/contract'
import { treeKiller } from '../ChildProcessLifecycle.js'
import {
  antigravityUsageResult,
  parseAntigravityPrintOutput,
  type AntigravityPrintEnvelope,
} from './antigravity-usage-limits.js'

/**
 * A full read of Antigravity's plan limits: the CLI's own `/usage` in print
 * mode, `agy -p "/usage" --output-format json --mode plan --print-timeout 30s`,
 * in a short-lived process of its own.
 *
 * The CLI answers its read-only slash commands in print mode without a turn,
 * without quota spent and without a conversation left behind (1.1.11). Before
 * that the same command line is a prompt the model answers. `--mode plan`
 * (honoured in print mode since 1.1.12) and a short `--print-timeout` bound
 * what such a run could do, and the version gate keeps it from happening:
 * a CLI older than `ANTIGRAVITY_PRINT_COMMANDS_SINCE`, a prerelease of it,
 * or one whose version is unknown is never asked. A run that answers as a
 * prompt anyway is reported (`AntigravityPromptedError`) for the caller to
 * stop asking.
 *
 * Which account it reads is the caller's to arrange through `env` and `cwd`.
 * Print mode takes no `--gemini-dir`: it reads `$HOME/.gemini`
 * (`USERPROFILE` on Windows).
 */

/** The first release with everything the read relies on: print-mode
 * slash commands (1.1.11), `--mode` honoured in print mode (1.1.12) and
 * `--print-timeout` returning what it has (1.1.28). */
export const ANTIGRAVITY_PRINT_COMMANDS_SINCE = [1, 1, 28] as const
/** Print mode starts the CLI's whole harness (seconds), then one call to
 * Google. */
export const ANTIGRAVITY_USAGE_TIMEOUT_MS = 45_000
const PRINT_TIMEOUT = '30s'
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const KILL_GRACE_MS = 2_000
/** What the CLI prints, instead of answering, when its sign-in is missing,
 * expired or revoked; it then waits 60 s for a pasted code. */
const SIGN_IN_PROMPT =
  /Authentication required|https:\/\/accounts\.google\.com\/o\/oauth2\/|paste the authorization code/i

export const ANTIGRAVITY_USAGE_ARGS = [
  '-p',
  '/usage',
  '--output-format',
  'json',
  '--mode',
  'plan',
  '--print-timeout',
  PRINT_TIMEOUT,
] as const

/** One run of the CLI: what it printed, however it ended. */
export type PrintRun = { stdout: string; exitCode: number | null }
/** How a run is made. Rejects when it could not be run, timed out, was
 * stopped, or stopped to ask for a sign-in (`AntigravitySignInError`). */
export type PrintRunner = (
  file: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv
    cwd?: string
    timeoutMs: number
    signal?: AbortSignal
    windowsVerbatimArguments?: boolean
  },
) => Promise<PrintRun>

export class AntigravitySignInError extends Error {
  readonly name = 'AntigravitySignInError'
  constructor() {
    super('Antigravity is not signed in for OpenManager.')
  }
}

/** The CLI took `/usage` as a prompt: it ran a turn, with quota. */
export class AntigravityPromptedError extends Error {
  readonly name = 'AntigravityPromptedError'
  constructor() {
    super('/usage disabled: this CLI ran it as a prompt')
  }
}

export type AntigravityUsageReadOptions = {
  /** The file, arguments and quoting the run is made with: the health
   * check's own (`versionCommand`), so a Windows `.cmd` shim is run the same
   * way. */
  command: (args: readonly string[]) => [file: string, args: string[], verbatim: boolean]
  /** The CLI's version, as `agy --version` printed it. */
  cliVersion: string | undefined
  /** The CLI's environment, pointing at the account to read. Passed as is. */
  env: NodeJS.ProcessEnv
  /** An empty folder of the provider's own, never a project. */
  cwd: string
  /** The plan the ACP wire last named (`antigravityTier`), shown with the numbers. */
  plan?: string
  timeoutMs?: number
  signal?: AbortSignal
  nowMs?: number
  /** Injected by tests; defaults to `runPrint`. */
  run?: PrintRunner
}

/** `unsupported` for a CLI that cannot answer print-mode commands; otherwise
 * the reading, or `unavailable` for an account the CLI says has no plan
 * limits. Rejects when the read did not work, which the caller reports as a
 * failed read: `AntigravitySignInError`, `AntigravityPromptedError`, a
 * timeout, or output that is not the command's. `onEnvelope` sees what the
 * run printed, however it ended, before anything is decided from it. */
export async function readAntigravityUsageLimits(
  options: AntigravityUsageReadOptions,
  onEnvelope?: (envelope: AntigravityPrintEnvelope | undefined) => void,
): Promise<UsageLimitsResult> {
  if (!answersPrintCommands(options.cliVersion)) return { outcome: 'unsupported' }
  const [file, args, verbatim] = options.command(ANTIGRAVITY_USAGE_ARGS)
  const { stdout } = await (options.run ?? runPrint)(file, args, {
    env: options.env,
    cwd: options.cwd,
    timeoutMs: options.timeoutMs ?? ANTIGRAVITY_USAGE_TIMEOUT_MS,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(verbatim ? { windowsVerbatimArguments: true } : {}),
  })
  const usage = parseAntigravityPrintOutput(stdout)
  onEnvelope?.(usage)
  if (usage?.turnRan) throw new AntigravityPromptedError()
  const result = antigravityUsageResult({
    usage,
    ...(options.plan ? { plan: options.plan } : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  })
  if (result) return result
  throw new Error(
    usage?.error
      ? `Antigravity could not read its usage: ${usage.error}`
      : 'Antigravity printed no usage it could read',
  )
}

/**
 * Run the CLI once, streaming. Stdin is closed, so nothing waits on it; the
 * run is stopped at its deadline, when `signal` aborts, or as soon as the CLI
 * asks for a sign-in instead of answering, and rejects only once everything
 * it started is gone: the whole process group on POSIX (it is spawned as a
 * group leader), the whole tree on Windows (`taskkill /T`). A non-zero exit
 * still resolves with what was printed: the CLI exits 1 or 2 with its
 * envelope on stdout.
 */
export const runPrint: PrintRunner = (file, args, options) =>
  new Promise((resolve, reject) => {
    const posix = process.platform !== 'win32'
    const spawnOptions: SpawnOptions = {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: posix,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    }
    let child: ChildProcess
    try {
      child = nodeSpawn(file, [...args], spawnOptions)
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    let stdout = ''
    let tail = ''
    let size = 0
    let stopped: Error | undefined
    let tree: Promise<void> = Promise.resolve()
    const stop = (reason: Error): void => {
      if (stopped || child.exitCode !== null || child.signalCode !== null) return
      stopped = reason
      tree = killGroup(child, posix)
    }
    const watch = (text: string): void => {
      // Only the recent text, so a prompt split across chunks still matches.
      tail = (tail + text).slice(-4_096)
      if (SIGN_IN_PROMPT.test(tail)) stop(new AntigravitySignInError())
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (text: string) => {
      size += text.length
      if (size > MAX_OUTPUT_BYTES) stop(new Error('Antigravity printed too much'))
      else stdout += text
      watch(text)
    })
    child.stderr?.on('data', watch)
    const timer = setTimeout(
      () => stop(new Error(`Antigravity did not answer /usage within ${options.timeoutMs}ms`)),
      options.timeoutMs,
    )
    timer.unref?.()
    const onAbort = (): void => stop(new Error('The usage read was stopped'))
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    child.once('error', (error) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.once('close', (exitCode) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      const reason = stopped
      if (reason) void tree.then(() => reject(reason))
      else resolve({ stdout, exitCode })
    })
  })

function killGroup(child: ChildProcess, posix: boolean): Promise<void> {
  const pid = child.pid
  if (pid === undefined) return Promise.resolve()
  if (posix) {
    try {
      // The negative pid is the group: the CLI and its language server.
      process.kill(-pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
    return Promise.resolve()
  }
  return treeKiller(KILL_GRACE_MS)(pid).then((gone) => {
    if (!gone) child.kill()
  })
}

/** What `agy --version` printed, per binary, from the health check: the
 * usage read asks no second process for it. */
const versions = new Map<string, string>()

export function rememberAntigravityVersion(command: string, stdout: string): void {
  const version = antigravityVersionOf(stdout)
  if (version) versions.set(command, version)
}

export function rememberedAntigravityVersion(command: string): string | undefined {
  return versions.get(command)
}

/** Tests only. */
export function forgetAntigravityVersions(): void {
  versions.clear()
}

/** The version `agy --version` printed: the whole output is one version,
 * `1.5.21`, optionally with a leading `v` or a prerelease/build suffix. */
export function antigravityVersionOf(stdout: string): string | undefined {
  const trimmed = stdout.trim()
  return /^v?\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,64})?(?:\+[0-9A-Za-z.-]{1,64})?$/.test(
    trimmed,
  )
    ? trimmed.replace(/^v/, '')
    : undefined
}

/** Whether this CLI answers `-p "/usage"` itself. Unknown is no; a
 * prerelease of the first release that does is older than it. */
export function answersPrintCommands(version: string | undefined): boolean {
  const parsed = antigravityVersionOf(version ?? '')
  if (!parsed) return false
  const match = /^(\d+)\.(\d+)\.(\d+)(-[^+]+)?/.exec(parsed)!
  const parts = match.slice(1, 4).map(Number)
  for (let index = 0; index < 3; index += 1) {
    const difference = parts[index]! - ANTIGRAVITY_PRINT_COMMANDS_SINCE[index]!
    if (difference !== 0) return difference > 0
  }
  return match[4] === undefined
}
