import type { UsageLimitsResult } from '@agentpack/contract'
import { execCli, type ExecFile } from '../../providers/opencode-models.js'
import {
  antigravityUsageResult,
  parseAntigravityPrintOutput,
  type AntigravityPrintEnvelope,
} from './antigravity-usage-limits.js'

/**
 * A full read of Antigravity's plan limits: the CLI's own `/usage` in print
 * mode, `agy -p "/usage" --output-format json`, in a process of its own.
 *
 * The CLI answers its read-only slash commands in print mode without a turn,
 * without quota spent and without a conversation left behind (1.1.11). Before
 * that release the same command line is a prompt the model answers, so a CLI
 * older than that, or one whose version is unknown, is never asked: that
 * would spend the user's quota to read it.
 *
 * Which account it reads is the caller's to arrange through `env`. Print mode
 * takes no `--gemini-dir`: it reads `~/.gemini` (`HOME`, `USERPROFILE` on
 * Windows), and 1.5.21 ignores `GEMINI_HOME` there. Measured 2026-12-02 on a
 * throwaway profile; what a signed-in profile needs is not verified.
 */

/** The first release that answers `-p "/usage"` instead of prompting with it. */
export const ANTIGRAVITY_PRINT_COMMANDS_SINCE = [1, 1, 11] as const
/** Print mode starts the CLI's whole harness (seconds), then one call to
 * Google. A CLI that is not signed in waits 60 s for a pasted code before it
 * gives up; this stops it first. */
export const ANTIGRAVITY_USAGE_TIMEOUT_MS = 45_000
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

export type AntigravityUsageReadOptions = {
  /** The `agy` binary, already resolved. */
  command: string
  /** The version the CLI reported (`initialize`'s `agentInfo.version`). */
  cliVersion: string | undefined
  /** The CLI's environment, as the provider builds it, pointing at the
   * account to read. Passed as is. */
  env: NodeJS.ProcessEnv
  cwd?: string
  /** The plan the ACP wire last named (`antigravityTier`), shown with the numbers. */
  plan?: string
  /** Also read `/credits` (a second CLI start) for the AI credits balance. */
  includeCredits?: boolean
  timeoutMs?: number
  signal?: AbortSignal
  /** Injected by tests; defaults to `execCli`, which kills the whole tree. */
  execFile?: ExecFile
}

/** `unsupported` for a CLI that cannot answer print-mode commands; otherwise
 * the reading, or `unavailable` for an account without plan limits. Rejects
 * when the read did not work (not signed in, a timeout, output that is not
 * the command's), which the caller reports as a failed read. */
export async function readAntigravityUsageLimits(
  options: AntigravityUsageReadOptions,
): Promise<UsageLimitsResult> {
  if (!answersPrintCommands(options.cliVersion)) return { outcome: 'unsupported' }
  const usage = await runPrintCommand('/usage', options)
  // No second CLI for credits when the first one did not work.
  const credits =
    options.includeCredits && usage?.command
      ? await runPrintCommand('/credits', options).catch(() => undefined)
      : undefined
  const result = antigravityUsageResult({
    usage,
    credits,
    ...(options.plan ? { plan: options.plan } : {}),
  })
  if (result) return result
  if (usage?.turnRan) throw new Error('Antigravity ran /usage as a prompt instead of answering it')
  throw new Error(
    usage?.error
      ? `Antigravity could not read its usage: ${usage.error}`
      : 'Antigravity printed no usage',
  )
}

async function runPrintCommand(
  slashCommand: '/usage' | '/credits',
  options: AntigravityUsageReadOptions,
): Promise<AntigravityPrintEnvelope | undefined> {
  const execFile = options.execFile ?? execCli
  // `execCli` forwards what it does not handle to `node:child_process`; the
  // environment is one of those.
  const execOptions: Parameters<ExecFile>[2] & { env: NodeJS.ProcessEnv } = {
    windowsHide: true,
    maxBuffer: MAX_OUTPUT_BYTES,
    timeout: options.timeoutMs ?? ANTIGRAVITY_USAGE_TIMEOUT_MS,
    env: options.env,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  }
  let stdout: string
  try {
    ;({ stdout } = await execFile(
      options.command,
      ['-p', slashCommand, '--output-format', 'json'],
      execOptions,
    ))
  } catch (error) {
    // A command the CLI refuses still prints its envelope, and exits 1 or 2
    // (2: an API key, which has no account quota). Without one, the run
    // itself failed.
    const printed = (error as { stdout?: unknown } | null)?.stdout
    const envelope =
      typeof printed === 'string' || Buffer.isBuffer(printed)
        ? parseAntigravityPrintOutput(String(printed))
        : undefined
    if (envelope && !options.signal?.aborted) return envelope
    throw error
  }
  return parseAntigravityPrintOutput(stdout)
}

/** Whether this CLI answers `-p "/usage"` itself. Unknown is no. */
export function answersPrintCommands(version: string | undefined): boolean {
  const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})/.exec(version?.trim() ?? '')
  if (!match) return false
  const parts = match.slice(1, 4).map(Number)
  for (let index = 0; index < 3; index += 1) {
    const difference = parts[index]! - ANTIGRAVITY_PRINT_COMMANDS_SINCE[index]!
    if (difference !== 0) return difference > 0
  }
  return true
}
