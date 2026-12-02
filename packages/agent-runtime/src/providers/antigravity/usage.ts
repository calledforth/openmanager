import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type {
  UsageLimitObservation,
  UsageLimitWindow,
  UsageLimitsResult,
} from '@agentpack/contract'
import { antigravityLastStep } from '../../session/antigravity/antigravity-session-log.js'
import { readAntigravityUsageLimits } from '../../session/antigravity/antigravity-usage-read.js'
import { antigravityTurnError } from '../../session/antigravity/antigravity-turn-error.js'
import {
  ANTIGRAVITY_QUOTA_WINDOW,
  antigravityQuotaObservation,
  antigravityTier,
  type AntigravityQuotaWindow,
} from '../../session/antigravity/antigravity-usage-limits.js'
import type {
  AcpHandshakeMethod,
  AcpTurn,
  AcpTurnOutcome,
  AcpTurnStart,
  ProviderCliDeps,
} from '../index.js'
import { execCli } from '../opencode-models.js'
import { antigravityEnvironment, antigravityProfilePaths, antigravityTokenPath } from './profile.js'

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
 *   mode (`agy -p "/usage" --output-format json`), with the remembered
 *   quotas and plan added. Print mode takes neither `--gemini-dir` nor
 *   `--app-data-dir`: it reads `$HOME/.gemini/antigravity-cli/`, sign-in
 *   included (strace, 1.5.21, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`). It runs
 *   with `HOME` the profile's root, and only while sessions keep their data
 *   in that same folder (`--app-data-dir antigravity-cli`), so the token file
 *   it signs in from is theirs (`printModeSharesSignIn`). Anywhere else it
 *   is not run and the read answers from memory alone.
 *   `OPENMANAGER_ANTIGRAVITY_USAGE_READ=0` turns it off.
 *
 * A `/usage` run shares the folder with live sessions. The CLI rewrites its
 * token in place, as concurrent session processes already do. At start it
 * opens every conversation log to reconcile its summaries, read-only in
 * effect (shared locks only, seen with strace); the CLI keeps those logs in
 * WAL mode with a 5 s busy timeout (`PRAGMA journal_mode = WAL`,
 * `_busy_timeout=5000` in the binary), so a reader does not block a
 * session's writes. That open is the CLI's own and cannot be tuned from
 * here: a known, low risk. A run that leaves a conversation behind is
 * refused (`guardConversations`).
 */

/** Where print mode keeps its sign-in under file token storage, below
 * `$HOME/.gemini`: its default app data folder. */
export const ANTIGRAVITY_PRINT_APP_DATA_DIR = 'antigravity-cli'
/** Turns the print-mode `/usage` read off (`0`). On by default. */
export const ANTIGRAVITY_USAGE_READ_ENV = 'OPENMANAGER_ANTIGRAVITY_USAGE_READ'
/** A quota hit that named no reset is taken to stand this long. */
const UNTIMED_QUOTA_MS = 60 * 60_000
const MEMORY_FILE = 'openmanager-usage.json'
const MAX_REMEMBERED_QUOTAS = 16

type RememberedQuota = { observation: UsageLimitObservation; at: number }
export type AntigravityUsageMemory = {
  plan?: string
  /** By window id. */
  quotas: Record<string, RememberedQuota>
}

export function antigravityUsageMemoryPath(stateDir: string): string {
  return join(antigravityProfilePaths(stateDir).root, MEMORY_FILE)
}

/** What sessions said, read defensively: anything malformed is forgotten. */
export function readAntigravityUsageMemory(stateDir: string): AntigravityUsageMemory {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(antigravityUsageMemoryPath(stateDir), 'utf8'))
  } catch {
    return { quotas: {} }
  }
  const root = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>
  const plan = typeof root.plan === 'string' && root.plan.trim() ? root.plan.trim() : undefined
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
  return { ...(plan ? { plan } : {}), quotas }
}

/** Change what is remembered: read, changed, written whole and renamed, so
 * a reader never sees half of it. Never throws: memory is a convenience. */
function updateAntigravityUsageMemory(
  stateDir: string,
  change: (memory: AntigravityUsageMemory) => AntigravityUsageMemory | undefined,
): void {
  try {
    const next = change(readAntigravityUsageMemory(stateDir))
    if (!next) return
    const entries = Object.entries(next.quotas)
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, MAX_REMEMBERED_QUOTAS)
    const file = antigravityUsageMemoryPath(stateDir)
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(
      temporary,
      JSON.stringify({
        version: 1,
        ...(next.plan ? { plan: next.plan } : {}),
        quotas: Object.fromEntries(entries),
      }),
      { mode: 0o600 },
    )
    renameSync(temporary, file)
  } catch {
    // The next turn or sign-in says it again.
  }
}

/** The session adapter's `handshake`: the plan, remembered from any
 * response that names it, and given as the account by `authenticate`. */
export function antigravityHandshake(
  method: AcpHandshakeMethod,
  response: Record<string, unknown>,
  context: { stateDir: string },
): { accountLabel?: string } | undefined {
  const plan = antigravityTier(response)?.name
  if (!plan) return undefined
  updateAntigravityUsageMemory(context.stateDir, (memory) =>
    memory.plan === plan ? undefined : { ...memory, plan },
  )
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
  return {
    async turnStarting(turn) {
      baselines.delete(turn.sessionId)
      const step = await antigravityLastStep({
        profileDir: antigravityProfilePaths(turn.stateDir).geminiDir,
        sessionId: turn.sessionId,
      })
      if (step && !turn.signal.aborted) baselines.set(turn.sessionId, step.index)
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
      const observation =
        error?.quota?.kind === 'quota' || (!error && turn.stopReason === 'refusal')
          ? antigravityQuotaObservation({
              stopReason: 'refusal',
              ...(errorText ? { errorText } : {}),
              nowMs: at,
              window,
            })
          : undefined
      if (observation) {
        updateAntigravityUsageMemory(turn.stateDir, (memory) => ({
          ...memory,
          quotas: { ...memory.quotas, [window.windowId]: { observation, at } },
        }))
        return {
          usageLimits: [observation],
          failure: error
            ? { message: error.message, problem: error.problem }
            : {
                message: 'You have reached your Antigravity quota for this model.',
                problem: { code: 'usage_limit' },
              },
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

/**
 * The config's `usageLimits.read`: the plan and any quota still used up, as
 * sessions found them, with print mode's `/usage` numbers where that route
 * can be trusted. Not signed in rejects, so the last reading
 * stays up with its age; nothing known is an empty reading with the plan,
 * not "no plan limits", which would be wrong.
 */
export async function readAntigravityUsage(
  deps: ProviderCliDeps,
  options: AntigravityUsageReadOptions = {},
): Promise<UsageLimitsResult> {
  if (!deps.stateDir) return { outcome: 'unsupported' }
  const env = options.env ?? process.env
  const now = options.now ?? Date.now
  const exists = options.exists ?? existsSync
  const { root, geminiDir } = antigravityProfilePaths(deps.stateDir)
  if (!exists(antigravityTokenPath(geminiDir)))
    throw new Error('Antigravity is not signed in for OpenManager.')
  const memory = readAntigravityUsageMemory(deps.stateDir)
  const remembered = activeQuotaWindows(memory, now())

  if (
    env[ANTIGRAVITY_USAGE_READ_ENV] !== '0' &&
    !printModeRefused.has(geminiDir) &&
    (options.sharesSignIn ?? printModeSharesSignIn)(geminiDir)
  ) {
    const platform = options.platform ?? process.platform
    const conversations = join(geminiDir, ANTIGRAVITY_PRINT_APP_DATA_DIR, 'conversations')
    const before = conversationLogs(conversations)
    const result = await readAntigravityUsageLimits({
      command: deps.command,
      cliVersion: await cliVersion(deps),
      // Its own process only: `HOME` is the profile's root so print mode
      // reads the profile, never the user's own `~/.gemini`.
      env: {
        ...antigravityEnvironment(env, { geminiDir }),
        HOME: root,
        ...(platform === 'win32' ? { USERPROFILE: root } : {}),
      },
      ...(memory.plan ? { plan: memory.plan } : {}),
      ...(deps.cwd ? { cwd: deps.cwd } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...(deps.execFile ? { execFile: deps.execFile } : {}),
    })
    guardConversations(deps, conversations, before)
    if (result.outcome === 'ok') {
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
    if (result.outcome === 'unavailable') return result
    // `unsupported`: a CLI too old to answer; what sessions said stands.
  }

  return {
    outcome: 'ok',
    reading: {
      windows: remembered,
      extraUsage: null,
      ...(memory.plan ? { plan: memory.plan.slice(0, 64) } : {}),
    },
  }
}

/** Profiles whose `/usage` runs left conversations behind twice in a row:
 * not asked again while this process lives. Twice, because a session
 * opened at the same moment adds one too. */
const printModeRefused = new Set<string>()
const conversationsLeft = new Map<string, number>()

function conversationLogs(folder: string): Set<string> | undefined {
  try {
    return new Set(readdirSync(folder).filter((name) => name.endsWith('.db')))
  } catch {
    return undefined
  }
}

/** `/usage` answers without a conversation (1.1.11's word, and the
 * envelope's `num_turns`/`conversation_id` are checked too). A run that
 * added a conversation log anyway fails, and twice in a row turns the route
 * off, so a CLI that changed its mind cannot fill the history every minute. */
function guardConversations(
  deps: ProviderCliDeps,
  folder: string,
  before: Set<string> | undefined,
): void {
  const after = conversationLogs(folder)
  const added = [...(after ?? [])].filter((name) => !before?.has(name))
  const key = antigravityProfilePaths(deps.stateDir!).geminiDir
  if (added.length === 0) {
    conversationsLeft.delete(key)
    return
  }
  const times = (conversationsLeft.get(key) ?? 0) + 1
  conversationsLeft.set(key, times)
  if (times >= 2) printModeRefused.add(key)
  deps.log({
    scope: 'acp',
    level: 'warn',
    message: 'Antigravity /usage left a conversation behind',
    data: { added: added.length, disabled: times >= 2 },
  })
  throw new Error('Antigravity /usage left a conversation behind')
}

/** Tests only: forget refusals. */
export function resetAntigravityUsageGuards(): void {
  printModeRefused.clear()
  conversationsLeft.clear()
}

async function cliVersion(deps: ProviderCliDeps): Promise<string | undefined> {
  try {
    const { stdout } = await (deps.execFile ?? execCli)(deps.command, ['--version'], {
      windowsHide: true,
      maxBuffer: 64 * 1024,
      timeout: 20_000,
      ...(deps.signal ? { signal: deps.signal } : {}),
    })
    return /\b(\d+\.\d+\.\d+)\b/.exec(stdout)?.[1]
  } catch {
    return undefined
  }
}
