import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type {
  UsageLimitObservation,
  UsageLimitWindow,
  UsageLimitsResult,
} from '@agentpack/contract'
import { antigravityLastStep } from '../../session/antigravity/antigravity-session-log.js'
import { antigravityTurnError } from '../../session/antigravity/antigravity-turn-error.js'
import {
  ANTIGRAVITY_QUOTA_WINDOW,
  antigravityQuotaObservation,
  antigravityTier,
  type AntigravityPrintEnvelope,
  type AntigravityQuotaWindow,
} from '../../session/antigravity/antigravity-usage-limits.js'
import {
  AntigravityPromptedError,
  AntigravitySignInError,
  answersPrintCommands,
  antigravityVersionOf,
  forgetAntigravityVersions,
  readAntigravityUsageLimits,
  rememberAntigravityVersion,
  rememberedAntigravityVersion,
  runPrint,
  type PrintRunner,
} from '../../session/antigravity/antigravity-usage-read.js'
import type {
  AcpHandshakeMethod,
  AcpTurn,
  AcpTurnOutcome,
  AcpTurnStart,
  ProviderCliDeps,
} from '../index.js'
import type { ExecFile } from '../opencode-models.js'
import { versionCommand } from './models.js'
import {
  antigravityEnvironment,
  antigravityProfilePaths,
  antigravityTokenPath,
  antigravityUserHome,
} from './profile.js'

/**
 * Antigravity's plan limits, from what Google's CLI says and nothing else.
 *
 * - The plan: `_meta.antigravity.tier` on `authenticate` and session setup,
 *   remembered beside the profile (`handshake`), and shown as the account
 *   in health, the way Codex shows "ChatGPT Plus" when it has no email.
 * - A used-up quota: before and after each turn the session's own log is
 *   read once (`createAntigravityTurnTracker`); a turn that ended on the
 *   quota is reported as such, its window marked limited until the reset the
 *   error names, and remembered so a full read keeps it until then.
 * - A full read (`readAntigravityUsage`) is the CLI's own `/usage` in print
 *   mode, with the remembered quotas and plan added. Print mode takes neither
 *   `--gemini-dir` nor `--app-data-dir`: it reads `$HOME/.gemini/
 *   antigravity-cli/`, sign-in included (strace, 1.5.21,
 *   `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`). It runs with `HOME` the profile's
 *   root, in an empty folder of its own (never a project, whose skills and
 *   hooks print mode would load), and only while sessions keep their data in
 *   that same folder (`printModeSharesSignIn`). On Linux `XDG_CONFIG_HOME`
 *   stays the user's, so the CLI's `~/.config/antigravity` files are the
 *   sessions'; on Windows `APPDATA` is not changed; on macOS that folder is
 *   under `HOME` and differs for the read.
 *
 * Remembered things belong to one sign-in: the memory carries the token
 * file's identity (inode and birth time, which survive the CLI's in-place
 * refreshes but not a sign-out and sign-in) and is dropped when it no longer
 * matches or there is no token.
 *
 * A `/usage` run shares the folder with live sessions. The CLI rewrites its
 * token in place, as concurrent session processes already do. At start it
 * opens every conversation log to reconcile its summaries, taking shared
 * read locks only (strace); the CLI keeps those logs in WAL mode with a 5 s
 * busy timeout (`PRAGMA journal_mode = WAL`, `_busy_timeout=5000` in the
 * binary), so a reader does not block a session's writes. That open is the
 * CLI's own and cannot be tuned from here: a known, low risk.
 *
 * A CLI that runs `/usage` as a prompt (a turn, with quota) is never asked
 * again: the refusal is kept in the memory for that CLI version
 * (`printRefused`).
 */

/** Where print mode keeps its sign-in under file token storage, below
 * `$HOME/.gemini`: its default app data folder. */
export const ANTIGRAVITY_PRINT_APP_DATA_DIR = 'antigravity-cli'
/** `0`, `false`, `off` or `no` turns the print-mode `/usage` read off. On by
 * default. */
export const ANTIGRAVITY_USAGE_READ_ENV = 'OPENMANAGER_ANTIGRAVITY_USAGE_READ'
/** A quota hit that named no reset is taken to stand this long. */
const UNTIMED_QUOTA_MS = 60 * 60_000
const MEMORY_FILE = 'openmanager-usage.json'
const USAGE_CWD = 'usage-cwd'
const MAX_REMEMBERED_QUOTAS = 16
const VERSION_TIMEOUT_MS = 20_000

type RememberedQuota = { observation: UsageLimitObservation; at: number }
export type AntigravityUsageMemory = {
  plan?: string
  /** The tier id the plan came with, to tell another account by. */
  tierId?: string
  /** By window id. */
  quotas: Record<string, RememberedQuota>
  /** A CLI version that ran `/usage` as a prompt: never asked again. */
  printRefused?: { version: string; reason: string; at: number }
}

export function antigravityUsageMemoryPath(stateDir: string): string {
  return join(antigravityProfilePaths(stateDir).root, MEMORY_FILE)
}

/** The sign-in the memory belongs to: the token file's identity, or
 * undefined when there is none. */
export function signInStamp(stateDir: string): string | undefined {
  try {
    const info = statSync(antigravityTokenPath(antigravityProfilePaths(stateDir).geminiDir))
    return `${info.ino}:${Math.round(info.birthtimeMs)}`
  } catch {
    return undefined
  }
}

/** What sessions said, read defensively: anything malformed is forgotten,
 * and the plan and quotas of another sign-in (or of none) are not this one's.
 *
 * The stamp is as good as the file system's birth time. Without one (no
 * statx) Node reports the change time, which a refresh moves, so every
 * refresh forgets the memory: safe, only less useful. With a zero inode and
 * no birth time an account switch could go unseen; the tier the next
 * `authenticate` names (`antigravityHandshake`) catches a different plan. */
export function readAntigravityUsageMemory(stateDir: string): AntigravityUsageMemory {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(antigravityUsageMemoryPath(stateDir), 'utf8'))
  } catch {
    return { quotas: {} }
  }
  const root = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>
  const refused = (root.printRefused ?? {}) as Record<string, unknown>
  const printRefused =
    typeof refused.version === 'string' &&
    typeof refused.reason === 'string' &&
    typeof refused.at === 'number'
      ? { version: refused.version, reason: refused.reason, at: refused.at }
      : undefined
  const current = signInStamp(stateDir)
  if (!current || root.signIn !== current)
    return { quotas: {}, ...(printRefused ? { printRefused } : {}) }
  const plan = typeof root.plan === 'string' && root.plan.trim() ? root.plan.trim() : undefined
  const tierId =
    typeof root.tierId === 'string' && root.tierId.trim() ? root.tierId.trim() : undefined
  const quotas: Record<string, RememberedQuota> = {}
  const raw = root.quotas && typeof root.quotas === 'object' ? root.quotas : {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const entry = (value ?? {}) as { observation?: Record<string, unknown>; at?: unknown }
    const observation = entry.observation
    if (
      !observation ||
      observation.windowId !== id ||
      typeof observation.label !== 'string' ||
      !['session', 'weekly', 'other'].includes(observation.group as string) ||
      typeof entry.at !== 'number' ||
      !Number.isFinite(entry.at)
    )
      continue
    const resetsAt =
      typeof observation.resetsAt === 'string' && Number.isFinite(Date.parse(observation.resetsAt))
        ? observation.resetsAt
        : undefined
    quotas[id] = {
      observation: {
        windowId: id,
        label: observation.label,
        group: observation.group as UsageLimitWindow['group'],
        status: 'limited',
        usedPercentAtLeast: 100,
        ...(resetsAt ? { resetsAt } : {}),
      },
      at: entry.at,
    }
  }
  return {
    ...(plan ? { plan } : {}),
    ...(tierId ? { tierId } : {}),
    quotas,
    ...(printRefused ? { printRefused } : {}),
  }
}

/** Change what is remembered: read, changed, written whole and renamed, so
 * a reader never sees half of it, stamped with the current sign-in. Never
 * throws: memory is a convenience. */
function updateAntigravityUsageMemory(
  stateDir: string,
  change: (memory: AntigravityUsageMemory) => AntigravityUsageMemory | undefined,
): boolean {
  try {
    const next = change(readAntigravityUsageMemory(stateDir))
    if (!next) return true
    const entries = Object.entries(next.quotas)
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, MAX_REMEMBERED_QUOTAS)
    const signIn = signInStamp(stateDir)
    const file = antigravityUsageMemoryPath(stateDir)
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(
      temporary,
      JSON.stringify({
        version: 2,
        ...(signIn ? { signIn } : {}),
        ...(signIn && next.plan ? { plan: next.plan } : {}),
        ...(signIn && next.tierId ? { tierId: next.tierId } : {}),
        quotas: signIn ? Object.fromEntries(entries) : {},
        ...(next.printRefused ? { printRefused: next.printRefused } : {}),
      }),
      { mode: 0o600 },
    )
    renameSync(temporary, file)
    return true
  } catch {
    // The next turn or sign-in says it again.
    return false
  }
}

/** Session ids this process's Antigravity sessions own, and how many of
 * their turns are running: a conversation log that appears during a
 * `/usage` run is that run's only when it is neither. */
const ownedSessions = new Set<string>()
let activeTurns = 0
/** Bumped by every turn that starts: a run is quiet only if none started
 * during it, however short. */
let turnEpoch = 0
/** CLI versions that ran `/usage` as a prompt, in this process: checked
 * first, so a memory file that cannot be read back loses nothing. */
const refusedVersions = new Set<string>()

/** The session adapter's `handshake`: the plan, remembered from any
 * response that names it, and given as the account by `authenticate`. */
export function antigravityHandshake(
  method: AcpHandshakeMethod,
  response: Record<string, unknown>,
  context: { stateDir: string },
): { accountLabel?: string } | undefined {
  if (typeof response.sessionId === 'string') ownedSessions.add(response.sessionId)
  const tier = antigravityTier(response)
  const plan = tier?.name
  if (!plan) return undefined
  updateAntigravityUsageMemory(context.stateDir, (memory) => {
    if (memory.plan === plan && (memory.tierId ?? '') === (tier.id ?? '')) return undefined
    // Another tier is another plan, perhaps another account signed in over
    // this one: what was remembered for the old one does not carry over.
    const other =
      (memory.plan !== undefined && memory.plan !== plan) ||
      (memory.tierId !== undefined && tier.id !== undefined && memory.tierId !== tier.id)
    const { tierId: _previous, ...rest } = memory
    return {
      ...rest,
      plan,
      ...(tier.id ? { tierId: tier.id } : {}),
      ...(other ? { quotas: {} } : {}),
    }
  })
  return method === 'authenticate' ? { accountLabel: plan } : undefined
}

/** The window a quota hit on `model` is filed under: one per model, since a
 * quota is spent per model. */
export function antigravityModelQuotaWindow(model: AcpTurn['model']): AntigravityQuotaWindow {
  if (!model) return ANTIGRAVITY_QUOTA_WINDOW
  return {
    windowId: `model:${model.id}`.slice(0, 128),
    label: `Quota · ${model.name ?? model.id}`.slice(0, 128),
    group: 'other',
  }
}

/** What the turn tracker hands the session adapter. */
export type AntigravityTurnTracker = {
  turnStarting: (turn: AcpTurnStart) => Promise<void>
  turnOutcome: (turn: AcpTurn) => Promise<AcpTurnOutcome | undefined>
  /** The runtime's `turnEnded`, however the turn ended. */
  turnEnded: () => void
}

/**
 * The session adapter's `turnStarting`/`turnOutcome`, one per process: what
 * the session's log says about the turn that just ended.
 *
 * Before each prompt the log's last step is taken as the turn's baseline;
 * after it, only a last step past that baseline is the turn's own. So an
 * error an earlier turn ended on (in this process or another: a restart, a
 * resume, a cancelled turn) is never this turn's. Without a baseline (the
 * log could not be read in time) nothing is read back but the stop reason.
 *
 * A turn whose own last step is an error fails with it
 * (`antigravityTurnError`); a quota error also marks the window of the model
 * the turn was sent on limited, and remembers it. A turn that added steps
 * and ended on no error releases a quota remembered for its model. Nothing
 * is written once `signal` is aborted (the runtime's deadline, or a cancel).
 */
export function createAntigravityTurnTracker(
  options: { now?: () => number } = {},
): AntigravityTurnTracker {
  const now = options.now ?? Date.now
  const baselines = new Map<string, number>()
  let running = 0
  return {
    async turnStarting(turn) {
      ownedSessions.add(turn.sessionId)
      running += 1
      activeTurns += 1
      turnEpoch += 1
      baselines.delete(turn.sessionId)
      const step = await antigravityLastStep({
        profileDir: antigravityProfilePaths(turn.stateDir).geminiDir,
        sessionId: turn.sessionId,
      })
      if (step && !turn.signal.aborted) baselines.set(turn.sessionId, step.index)
    },

    turnEnded() {
      if (running === 0) return
      running -= 1
      activeTurns = Math.max(0, activeTurns - 1)
    },

    async turnOutcome(turn) {
      const baseline = baselines.get(turn.sessionId)
      baselines.delete(turn.sessionId)
      if (turn.stopReason === 'cancelled') return undefined
      const window = antigravityModelQuotaWindow(turn.model)
      const at = now()
      const step =
        baseline === undefined
          ? undefined
          : await antigravityLastStep({
              profileDir: antigravityProfilePaths(turn.stateDir).geminiDir,
              sessionId: turn.sessionId,
              afterIndex: baseline,
            })
      if (turn.signal.aborted) return undefined
      const errorText = step?.errorText
      const error = errorText !== undefined ? antigravityTurnError(errorText, at) : undefined
      // Only an error step says the quota ran out: a `refusal` stop reason on
      // its own may be the model declining, and ends the turn as it is.
      const observation =
        error?.quota?.kind === 'quota' && errorText
          ? antigravityQuotaObservation({ errorText, nowMs: at, window })
          : undefined
      if (observation) {
        updateAntigravityUsageMemory(turn.stateDir, (memory) => ({
          ...memory,
          quotas: { ...memory.quotas, [window.windowId]: { observation, at } },
        }))
        return {
          usageLimits: [observation],
          failure: { message: error!.message, problem: error!.problem },
        }
      }
      if (error) return { failure: { message: error.message, problem: error.problem } }
      // A turn that added steps and ended on no error ran on its model: a
      // quota remembered for it is over. A turn that added none says nothing.
      if (!step || baseline === undefined || step.index <= baseline || step.isError)
        return undefined
      if (!readAntigravityUsageMemory(turn.stateDir).quotas[window.windowId]) return undefined
      updateAntigravityUsageMemory(turn.stateDir, (memory) => {
        const quotas = { ...memory.quotas }
        delete quotas[window.windowId]
        return { ...memory, quotas }
      })
      return {
        usageLimits: [
          { windowId: window.windowId, label: window.label, group: window.group, status: 'ok' },
        ],
      }
    },
  }
}

/** Quotas remembered as used up that have not reset yet. */
export function activeQuotaWindows(
  memory: AntigravityUsageMemory,
  nowMs: number,
): UsageLimitWindow[] {
  const windows: UsageLimitWindow[] = []
  for (const { observation, at } of Object.values(memory.quotas)) {
    const resetsAt = observation.resetsAt ? Date.parse(observation.resetsAt) : undefined
    const standing = resetsAt !== undefined ? resetsAt > nowMs : nowMs - at < UNTIMED_QUOTA_MS
    if (!standing) continue
    windows.push({
      id: observation.windowId,
      label: observation.label,
      group: observation.group,
      usedPercent: 100,
      resetsAt: observation.resetsAt ?? null,
      status: 'limited',
    })
  }
  return windows.slice(0, 32)
}

export type AntigravityUsageReadOptions = {
  /** The host's environment the CLI's own is built from. */
  env?: Readonly<Record<string, string | undefined>>
  platform?: NodeJS.Platform
  now?: () => number
  exists?: (path: string) => boolean
  /** Injected by tests; defaults to `printModeSharesSignIn`. */
  sharesSignIn?: (geminiDir: string) => boolean
  /** Injected by tests; defaults to `runPrint`, or `deps.execFile` when set. */
  run?: PrintRunner
}

/** Whether print mode would sign in with the very file sessions use: only
 * while sessions keep their data in print mode's own folder
 * (`ANTIGRAVITY_APP_DATA_DIR` = `antigravity-cli`). */
export function printModeSharesSignIn(geminiDir: string): boolean {
  return (
    join(geminiDir, ANTIGRAVITY_PRINT_APP_DATA_DIR, 'antigravity-oauth-token') ===
    antigravityTokenPath(geminiDir)
  )
}

/** Whether the environment turned the `/usage` read off. */
export function antigravityUsageReadOff(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return /^(?:0|false|off|no)$/i.test(env[ANTIGRAVITY_USAGE_READ_ENV]?.trim() ?? '')
}

/**
 * The config's `usageLimits.read`: the CLI's own `/usage`, with the plan and
 * any quota still used up as sessions found them; what sessions found alone
 * when `/usage` cannot be asked (a CLI too old, one that ran it as a prompt
 * before, print mode not sharing the sign-in).
 *
 * Not signed in rejects, so the last reading stays up with its age. Turned
 * off (`ANTIGRAVITY_USAGE_READ_ENV`), it is `unsupported`: no limits shown
 * at all, rather than an empty reading that looks fresh.
 */
export async function readAntigravityUsage(
  deps: ProviderCliDeps,
  options: AntigravityUsageReadOptions = {},
): Promise<UsageLimitsResult> {
  if (!deps.stateDir) return { outcome: 'unsupported' }
  const stateDir = deps.stateDir
  const env = options.env ?? process.env
  if (antigravityUsageReadOff(env)) return { outcome: 'unsupported' }
  const now = options.now ?? Date.now
  const exists = options.exists ?? existsSync
  const platform = options.platform ?? process.platform
  const { root, geminiDir } = antigravityProfilePaths(stateDir)
  if (!exists(antigravityTokenPath(geminiDir)))
    throw new Error('Antigravity is not signed in for OpenManager.')
  const fromMemory = (): UsageLimitsResult => {
    const memory = readAntigravityUsageMemory(stateDir)
    return {
      outcome: 'ok',
      reading: {
        windows: activeQuotaWindows(memory, now()),
        extraUsage: null,
        ...(memory.plan ? { plan: memory.plan.slice(0, 64) } : {}),
      },
    }
  }
  if (!(options.sharesSignIn ?? printModeSharesSignIn)(geminiDir)) return fromMemory()
  // A Windows `.cmd`/`.bat` shim runs through `cmd.exe`, which cannot carry
  // the `--settings` JSON's quotes intact (`windowsShellArg` refuses them).
  // Without that override `/usage` could reach the model as a prompt, so
  // such an install has no full read: quietly, not a failure every refresh.
  if (platform === 'win32' && versionCommand(deps.command, platform, env)[2])
    return { outcome: 'unsupported' }

  const run = options.run ?? (deps.execFile ? runnerFromExecFile(deps.execFile) : runPrint)
  const command = (args: readonly string[]) => versionCommand(deps.command, platform, env, args)
  const version =
    rememberedAntigravityVersion(deps.command) ?? (await cliVersion(deps, run, command, env))
  const memory = readAntigravityUsageMemory(stateDir)
  if (version && refusedVersions.has(version)) return fromMemory()
  if (version && memory.printRefused?.version === version) {
    refusedVersions.add(version)
    deps.log({
      scope: 'acp',
      level: 'info',
      message: `Antigravity /usage disabled: ${memory.printRefused.reason}`,
      data: { version },
    })
    return fromMemory()
  }
  if (!answersPrintCommands(version)) return fromMemory()
  // A refusal must be able to stick: with a memory that cannot be written,
  // a CLI that took `/usage` as a prompt would be asked on every refresh.
  if (!updateAntigravityUsageMemory(stateDir, (current) => current)) {
    deps.log({
      scope: 'acp',
      level: 'warn',
      message: 'Antigravity /usage not run: its memory file cannot be written',
      data: { file: antigravityUsageMemoryPath(stateDir) },
    })
    return fromMemory()
  }

  const cwd = join(root, USAGE_CWD)
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  const conversations = join(geminiDir, ANTIGRAVITY_PRINT_APP_DATA_DIR, 'conversations')
  const before = conversationLogs(conversations)
  const quiet = activeTurns === 0
  const epoch = turnEpoch
  const startedAt = now()
  let envelope: AntigravityPrintEnvelope | undefined
  let failure: unknown
  let result: UsageLimitsResult | undefined
  try {
    result = await readAntigravityUsageLimits(
      {
        command,
        cliVersion: version,
        env: printEnvironment(env, { root, geminiDir, platform }),
        cwd,
        ...(memory.plan ? { plan: memory.plan } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
        nowMs: startedAt,
        run,
      },
      (printed) => (envelope = printed),
    )
  } catch (error) {
    failure = error
  } finally {
    // Whatever the run came to: a turn means the CLI took the command as a
    // prompt. A run that never answered and left a conversation log no
    // session of ours owns, while none of our turns ran, did the same.
    const prompted = failure instanceof AntigravityPromptedError
    const added =
      !prompted &&
      !envelope &&
      quiet &&
      activeTurns === 0 &&
      turnEpoch === epoch &&
      !(failure instanceof AntigravitySignInError)
        ? newConversations(conversations, before)
        : []
    if (prompted || added.length > 0) {
      const reason = prompted
        ? 'this CLI ran it as a prompt'
        : 'a run left a conversation behind, as a prompt does'
      refusedVersions.add(version ?? 'unknown')
      // Only the CLI's own word (a turn in its envelope) is kept across
      // restarts. A conversation log that appeared may be a detached
      // subagent's, so it stops `/usage` for this process only.
      if (prompted)
        updateAntigravityUsageMemory(stateDir, (current) => ({
          ...current,
          printRefused: { version: version ?? 'unknown', reason, at: now() },
        }))
      deps.log({
        scope: 'acp',
        level: 'warn',
        message: `Antigravity /usage disabled: ${reason}`,
        data: { version, ...(added.length ? { conversations: added.length } : {}) },
      })
    }
  }
  if (failure) throw failure instanceof Error ? failure : new Error(String(failure))
  if (!result || result.outcome === 'unsupported') return fromMemory()
  if (result.outcome === 'unavailable') return result
  // A read that shows quota left everywhere is newer than any quota a turn
  // hit before it.
  if (result.reading.windows.every((window) => window.status !== 'limited'))
    updateAntigravityUsageMemory(stateDir, (current) => {
      const quotas = Object.fromEntries(
        Object.entries(current.quotas).filter(([, quota]) => quota.at >= startedAt),
      )
      return Object.keys(quotas).length === Object.keys(current.quotas).length
        ? undefined
        : { ...current, quotas }
    })
  const remembered = activeQuotaWindows(readAntigravityUsageMemory(stateDir), now())
  const ids = new Set(result.reading.windows.map((window) => window.id))
  return {
    outcome: 'ok',
    reading: {
      ...result.reading,
      windows: [
        ...result.reading.windows,
        ...remembered.filter((window) => !ids.has(window.id)),
      ].slice(0, 32),
    },
  }
}

/** The print run's environment: the sessions' own, but with `HOME`
 * (`USERPROFILE` on Windows) the profile's root, so print mode reads the
 * profile and never the user's own `~/.gemini`. The CLI's `~/.config`
 * files stay the user's, as sessions see them (`XDG_CONFIG_HOME` on Linux;
 * Windows keeps `APPDATA`). */
function printEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  paths: { root: string; geminiDir: string; platform: NodeJS.Platform },
): NodeJS.ProcessEnv {
  const userHome = antigravityUserHome(paths.platform, env)
  return {
    ...antigravityEnvironment(env, { geminiDir: paths.geminiDir }),
    HOME: paths.root,
    ...(paths.platform === 'win32' ? { USERPROFILE: paths.root } : {}),
    ...(paths.platform === 'linux'
      ? { XDG_CONFIG_HOME: env.XDG_CONFIG_HOME || join(userHome, '.config') }
      : {}),
  }
}

/** The CLI's version when the health check has not said it yet: one
 * `agy --version`, run the health check's way. */
async function cliVersion(
  deps: ProviderCliDeps,
  run: PrintRunner,
  command: (args: readonly string[]) => [string, string[], boolean],
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const [file, args, verbatim] = command(['--version'])
  try {
    const { stdout } = await run(file, args, {
      env: env as NodeJS.ProcessEnv,
      timeoutMs: VERSION_TIMEOUT_MS,
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...(verbatim ? { windowsVerbatimArguments: true } : {}),
    })
    rememberAntigravityVersion(deps.command, stdout)
    return antigravityVersionOf(stdout)
  } catch {
    return undefined
  }
}

/** A `PrintRunner` over an `ExecFile` (a host's or a test's): a non-zero
 * exit with output resolves with it, as `runPrint` does. */
function runnerFromExecFile(execFile: ExecFile): PrintRunner {
  return async (file, args, options) => {
    const execOptions: Parameters<ExecFile>[2] & {
      env: NodeJS.ProcessEnv
      windowsVerbatimArguments?: boolean
    } = {
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      timeout: options.timeoutMs,
      env: options.env,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    }
    try {
      const { stdout } = await execFile(file, args, execOptions)
      return { stdout, exitCode: 0 }
    } catch (error) {
      const failed = (error ?? {}) as { stdout?: unknown; code?: unknown }
      const printed = failed.stdout
      if ((typeof printed === 'string' || Buffer.isBuffer(printed)) && !options.signal?.aborted)
        return {
          stdout: String(printed),
          exitCode: typeof failed.code === 'number' ? failed.code : 1,
        }
      throw error
    }
  }
}

function conversationLogs(folder: string): Set<string> | undefined {
  try {
    return new Set(readdirSync(folder).filter((name) => name.endsWith('.db')))
  } catch {
    return undefined
  }
}

/** Conversation logs that appeared since `before`, other than our sessions'. */
function newConversations(folder: string, before: Set<string> | undefined): string[] {
  const after = conversationLogs(folder)
  return [...(after ?? [])].filter(
    (name) => !before?.has(name) && !ownedSessions.has(name.replace(/\.db$/, '')),
  )
}

/** Tests only: forget sessions and turns this process knows of. */
export function resetAntigravityUsageGuards(): void {
  ownedSessions.clear()
  activeTurns = 0
  turnEpoch = 0
  refusedVersions.clear()
  forgetAntigravityVersions()
}
