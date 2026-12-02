import type {
  UsageLimitObservation,
  UsageLimitWindow,
  UsageLimitsReading,
  UsageLimitsResult,
} from '@agentpack/contract'

/**
 * Antigravity's plan limits, in the provider-neutral shape.
 *
 * Every number here comes from Google's own CLI, never from a Google endpoint
 * this process calls: T3 Code dropped exactly that (reading the CLI's OAuth
 * token to ask `v1internal` for the quota) as a terms-of-service risk, and
 * openmanager does not start it. Three sources, all the CLI's:
 *
 * - A full read is the CLI's own `/usage` answered in print mode:
 *   `agy -p "/usage" --output-format json`. Since 1.1.11 the CLI answers its
 *   read-only slash commands there "without starting an agent turn, spending
 *   quota, or leaving a conversation behind", as a JSON envelope whose
 *   `command.data` is the panel's data. See `antigravity-usage-read.ts` for
 *   the run and `providers/antigravity/usage.ts` for when it is made.
 * - The plan's name rides on the ACP wire: `authenticate` and every session
 *   setup (`session/new`, `load`, `resume`) answer with
 *   `_meta.antigravity.tier = { name, id, upgradeUri }`; `initialize`
 *   advertises it as `_meta.antigravity.tier: true`.
 * - Between reads, a turn that stops on quota says so in the session's own
 *   log (an error step) or as a `refusal` stop reason; that becomes one
 *   `usage_limits_update` (`antigravityQuotaObservation`).
 *
 * Shapes were read from the 1.5.21 binary's own type information (Go JSON
 * tags), not from a signed-in run: no Google account is available where this
 * was written. Every field is optional on the way in, and anything that does
 * not fit is dropped rather than guessed, so a renamed field shows nothing
 * instead of nonsense.
 */

/** The protocol's caps (`ProviderLimitsReadingSchema`), kept here so a big
 * answer is trimmed rather than refused whole. */
const MAX_WINDOWS = 32
const MAX_LABEL = 128
const MAX_PLAN = 64
/** Print-mode output is one JSON object; anything past this is not it. */
const MAX_PRINT_OUTPUT = 4 * 1024 * 1024

type Record_ = Record<string, unknown>

const record = (value: unknown): Record_ | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record_)
    : undefined

const text = (value: unknown, max = 1024): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.replace(/\p{Cc}+/gu, ' ').trim()
  return trimmed ? trimmed.slice(0, max) : undefined
}

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

// ---------------------------------------------------------------------------
// The plan, from the ACP wire
// ---------------------------------------------------------------------------

export type AntigravityTier = {
  /** Display text, as the CLI's banner shows it. */
  name?: string
  id?: string
  /** Where the user can upgrade; only ever an https URL. */
  upgradeUri?: string
}

/** `_meta.antigravity.tier` from an `authenticate` or session setup response
 * (`auth.TierInfo` in 1.5.21: three strings, `name`, `id`, `upgradeUri`).
 * Accepts the response itself, its `_meta`, or the tier object. Undefined
 * when there is no tier, or one with neither a name nor an id (the CLI's own
 * `IsEmpty`: it then sends none). */
export function antigravityTier(response: unknown): AntigravityTier | undefined {
  const root = record(response)
  if (!root) return undefined
  const meta = record(root._meta) ?? root
  const candidate =
    record(record(meta.antigravity)?.tier) ?? (looksLikeTier(root) ? root : undefined)
  if (!candidate) return undefined
  const name = text(candidate.name, MAX_PLAN)
  const id = text(candidate.id, MAX_LABEL)
  if (!name && !id) return undefined
  const upgradeUri = httpsUrl(candidate.upgradeUri)
  return {
    ...(name ? { name } : {}),
    ...(id ? { id } : {}),
    ...(upgradeUri ? { upgradeUri } : {}),
  }
}

const looksLikeTier = (value: Record_): boolean =>
  ('name' in value || 'id' in value) &&
  Object.keys(value).every((key) => key === 'name' || key === 'id' || key === 'upgradeUri')

function httpsUrl(value: unknown): string | undefined {
  const raw = text(value, 2048)
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' ? url.toString() : undefined
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// A full read: print mode's `/usage` and `/credits`
// ---------------------------------------------------------------------------

/** What `agy -p "/<command>" --output-format json` printed, as far as limits
 * care (`headless` JSON result in 1.5.21). `command` is absent when the CLI
 * did not answer a command, `turnRan` when it ran the model instead. */
export type AntigravityPrintEnvelope = {
  status?: string
  error?: string
  command?: { name?: string; data: unknown }
  /** A conversation or a turn came of it: the CLI treated the command as a
   * prompt (a CLI too old to answer it in print mode). Never a reading. */
  turnRan: boolean
}

/** The envelope, or undefined when the output holds none. Tolerates log
 * lines around it: the last line that parses as an object wins. */
export function parseAntigravityPrintOutput(stdout: string): AntigravityPrintEnvelope | undefined {
  if (typeof stdout !== 'string' || !stdout) return undefined
  const bounded = stdout.length > MAX_PRINT_OUTPUT ? stdout.slice(0, MAX_PRINT_OUTPUT) : stdout
  const parsed = parseObject(bounded.trim()) ?? lastObjectLine(bounded)
  if (!parsed) return undefined
  const command = record(parsed.command)
  const data = command ? decodeData(command.data) : undefined
  const numTurns = finite(parsed.num_turns) ?? finite(Number(text(parsed.num_turns, 16))) ?? 0
  const status = text(parsed.status, 64)
  const error = text(parsed.error, 2048)
  const name = command ? text(command.name, 64) : undefined
  return {
    ...(status ? { status } : {}),
    ...(error ? { error } : {}),
    ...(command && data !== undefined ? { command: { ...(name ? { name } : {}), data } } : {}),
    turnRan:
      numTurns > 0 ||
      Boolean(text(parsed.conversation_id)) ||
      (typeof parsed.conversation_id === 'number' && parsed.conversation_id !== 0),
  }
}

function parseObject(raw: string): Record_ | undefined {
  if (!raw.startsWith('{')) return undefined
  try {
    return record(JSON.parse(raw))
  } catch {
    return undefined
  }
}

function lastObjectLine(raw: string): Record_ | undefined {
  const lines = raw.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const parsed = parseObject(lines[index]!.trim())
    if (parsed) return parsed
  }
  return undefined
}

/** `command.data` is a `json.RawMessage`: inline JSON. A string holding JSON
 * is accepted too, in case a later CLI quotes it. */
function decodeData(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? undefined
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}

/** `/usage`'s data (1.5.21: `{ description?, groups: [{ name, description?,
 * buckets: [{ id?, name, description?, window?, disabled?,
 * remaining_fraction?, remaining_amount?, reset_time? }] }] }`), or null when
 * it is well formed and lists no bucket that applies: an account without
 * plan limits. Undefined when it is not that shape at all: a read that did
 * not work, never "no plan limits".
 *
 * A bucket is a quota the plan refills: one model family's, or the plan's
 * own. It says how much is left (`remaining_fraction`, 0–1), never how much
 * is used, so the percent shown is its complement. Both numbers are
 * `omitempty` in the CLI, so a used-up bucket omits them: a bucket with
 * neither left is taken as used up. A `disabled` bucket does not apply to
 * this account and is left out. */
export function antigravityUsageReading(
  data: unknown,
  nowMs: number = Date.now(),
): UsageLimitsReading | null | undefined {
  const root = record(data)
  if (!root || !Array.isArray(root.groups)) return undefined
  const groups = root.groups as unknown[]
  if (groups.some((group) => !record(group) || !Array.isArray(record(group)!.buckets)))
    return undefined
  const named = groups.length > 1
  const windows: UsageLimitWindow[] = []
  const ids = new Set<string>()
  for (const rawGroup of groups) {
    const group = record(rawGroup)!
    const groupName = text(group.name, MAX_LABEL)
    for (const rawBucket of group.buckets as unknown[]) {
      if (windows.length >= MAX_WINDOWS) break
      const bucket = record(rawBucket)
      if (!bucket || bucket.disabled === true) continue
      const window = bucketWindow(bucket, groupName, named, ids, nowMs)
      if (window) windows.push(window)
    }
  }
  return windows.length > 0 ? { windows, extraUsage: null } : null
}

function bucketWindow(
  bucket: Record_,
  groupName: string | undefined,
  /** Several groups: the label says which one. The id always does, so it
   * stays the same however many groups a read lists. */
  showGroup: boolean,
  ids: Set<string>,
  nowMs: number,
): UsageLimitWindow | undefined {
  const name = text(bucket.name, MAX_LABEL)
  const bucketId = text(bucket.id, 96)
  if (!name && !bucketId) return undefined
  const base = `bucket:${slug(bucketId ?? `${groupName ?? ''} ${name}`)}`
  let id = base.slice(0, MAX_LABEL)
  for (let n = 2; ids.has(id); n += 1) id = `${base.slice(0, MAX_LABEL - 8)}:${n}`
  ids.add(id)
  const shown = name ?? bucketId!
  const label = (
    showGroup && groupName && groupName !== shown ? `${groupName} · ${shown}` : shown
  ).slice(0, MAX_LABEL)
  const remainingAmount = amount(bucket.remaining_amount)
  // `omitempty`: no fraction is a zero one, unless an amount says some is left.
  const remaining =
    finite(bucket.remaining_fraction) ??
    (remainingAmount !== undefined && remainingAmount > 0 ? undefined : 0)
  const usedPercent =
    remaining === undefined ? null : round1(Math.min(100, Math.max(0, (1 - remaining) * 100)))
  // Nothing left is a refusal until the reset; the CLI gives no other verdict.
  const exhausted = remaining !== undefined && remaining <= 0
  return {
    id,
    label,
    group: windowGroup(text(bucket.window, 64)),
    usedPercent,
    resetsAt: resetTime(bucket.reset_time, nowMs),
    status: exhausted ? 'limited' : null,
  }
}

/** `remaining_amount` is an int64, which JSON may carry as a string. */
function amount(value: unknown): number | undefined {
  if (typeof value === 'string' && /^-?\d{1,18}$/.test(value.trim())) return Number(value)
  return finite(value)
}

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

/** The bucket's `window` is free text from Google ("5h", "weekly", a Go
 * duration...; not seen signed in). What reads as under a day is a session
 * window, a week a weekly one; anything else is `other`. */
export function windowGroup(window: string | undefined): UsageLimitWindow['group'] {
  if (!window) return 'other'
  const lower = window.toLowerCase()
  if (/\bweek|weekly\b/.test(lower)) return 'weekly'
  if (/\b(hour|hourly|session)\b/.test(lower)) return 'session'
  const ms = durationMs(lower.replace(/\s+/g, ''))
  if (ms === undefined) return 'other'
  if (ms < DAY_MS) return 'session'
  if (Math.abs(ms - 7 * DAY_MS) <= HOUR_MS) return 'weekly'
  return 'other'
}

/** An account the CLI says has no quota to show: a Gemini API key (1.3.x:
 * "`/usage`, `/quota`, and `/credits` ... explains why and points you to the
 * key's usage in AI Studio", exit code 2). */
const NO_ACCOUNT_QUOTA = /\b(api[ _-]?key|GEMINI_API_KEY|AI Studio|no account quota)\b/i

/** One full read: the `/usage` envelope and the plan the wire last named.
 * Undefined when the read did not work (not signed in, a turn instead of the
 * command, data of another shape), which the caller reports as a failed
 * read, so the last numbers stay up. `unavailable` only when the CLI says the
 * account has no quota, or lists well-formed groups with no bucket that
 * applies. */
export function antigravityUsageResult(input: {
  usage: AntigravityPrintEnvelope | undefined
  /** `antigravityTier(...).name`, when a session or sign-in said it. */
  plan?: string
  nowMs?: number
}): UsageLimitsResult | undefined {
  const { usage } = input
  if (!usage || usage.turnRan) return undefined
  if (!usage.command) {
    return usage.error && NO_ACCOUNT_QUOTA.test(usage.error)
      ? { outcome: 'unavailable' }
      : undefined
  }
  if (!isCommand(usage.command.name, ['usage', 'quota'])) return undefined
  const reading = antigravityUsageReading(usage.command.data, input.nowMs)
  if (reading === undefined) return undefined
  if (reading === null) return { outcome: 'unavailable' }
  const plan = text(input.plan, MAX_PLAN)
  return { outcome: 'ok', reading: { ...reading, ...(plan ? { plan } : {}) } }
}

/** A missing name is accepted: only a different one is refused. */
const isCommand = (name: string | undefined, accepted: readonly string[]): boolean =>
  name === undefined || accepted.includes(name.replace(/^\//, '').toLowerCase())

// ---------------------------------------------------------------------------
// Between reads: a turn that ran out
// ---------------------------------------------------------------------------

/** What a stopped turn's error says about limits. `quota`: the plan's quota
 * for the model is used up until `resetsAt`; any 429 or `RESOURCE_EXHAUSTED`
 * that ended a turn is one, as T3 Code reads it (the CLI retries short limits
 * itself, up to four minutes, and stops at once on quota and spend caps).
 * `rate_limit`: Google's own `reason:RATE_LIMIT_EXCEEDED`, a per-minute limit
 * that is not the plan's. */
export type AntigravityQuotaFailure = {
  kind: 'quota' | 'rate_limit'
  /** ISO 8601, when the error said. */
  resetsAt?: string
  /** The status the API gave (`RESOURCE_EXHAUSTED`, `QUOTA_EXHAUSTED`). */
  code?: string
}

// Ported from T3 Code (MIT): apps/server/src/provider/acp/AntigravityTurnOutcome.ts.
/** Only the head of an error is read: the harness puts the error text first
 * and a Go stack trace after it, which can quote anything. */
const MAX_ERROR_TEXT = 16_384
const STACK_TRACE = /\n\(\d+\) attached stack trace|\s-- stack trace:|\ngoroutine \d/
const QUOTA_EXHAUSTED = /\bQUOTA_EXHAUSTED\b/
/** The CLI's own words for a used-up plan or credits: "Individual quota
 * reached. ... Resets in 4m42s." (1.5), "You have exhausted your capacity on
 * this model. Your quota will reset after 2h3m." */
const QUOTA_WORDS =
  /\b(?:individual quota reached|exhausted your (?:quota|capacity)|quota will reset|reached your (?:current )?quota|weekly quota|AI credits balance is too low)\b/i
const RESOURCE_EXHAUSTED = /\bRESOURCE_EXHAUSTED\b|\bError 429\b|\(code 429\)/
const RATE_LIMIT_EXCEEDED = /\breason:RATE_LIMIT_EXCEEDED\b/
const STATUS = /(?:Status: |(?<![A-Z_]))([A-Z][A-Z_]{2,40})(?: \(code \d{3}\)|,| Details)/
const RESET_TIMESTAMP = /\bquotaResetTimeStamp:([^\s\]]{1,64})/
const GO_DURATION = '((?:\\d{1,9}(?:\\.\\d{1,9})?(?:ns|us|µs|μs|ms|h|m|s)){1,8})'
const RESET_DELAY = new RegExp(`\\bquotaResetDelay:${GO_DURATION}(?=[\\s\\]])`)
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY = new RegExp(`\\bretryDelay:${GO_DURATION}(?=[\\s\\]])`)
// The reset said only in the message: "Resets in 4m42s.", "will reset after 2h3m.".
const RESETS_IN = new RegExp(`\\b[Rr]esets? (?:in|after) ${GO_DURATION}(?![\\w]|\\.\\d)`)
const GO_DURATION_PART = /(\d{1,9}(?:\.\d{1,9})?)(ns|us|µs|μs|ms|h|m|s)/g
const GO_DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
}
/** No quota resets further out than this; a later "reset" is not one. */
const MAX_RESET_MS = 400 * DAY_MS

/** The error's own text: bounded, and cut before the stack trace. */
export function antigravityErrorHead(errorText: string): string {
  const head = errorText.slice(0, MAX_ERROR_TEXT)
  const trace = STACK_TRACE.exec(head)
  return trace ? head.slice(0, trace.index) : head
}

/** Read an error the CLI reported (an error step's text). Undefined when it
 * is not about limits. `nowMs` anchors a relative reset ("Resets in 4m42s");
 * without it only an absolute one is kept. */
export function antigravityQuotaFailure(
  errorText: string,
  nowMs?: number,
): AntigravityQuotaFailure | undefined {
  if (typeof errorText !== 'string' || !errorText) return undefined
  const head = antigravityErrorHead(errorText)
  const quotaExhausted = QUOTA_EXHAUSTED.test(head)
  if (!quotaExhausted && !QUOTA_WORDS.test(head) && !RESOURCE_EXHAUSTED.test(head)) return undefined
  const kind = RATE_LIMIT_EXCEEDED.test(head) && !quotaExhausted ? 'rate_limit' : 'quota'
  const code = quotaExhausted ? 'QUOTA_EXHAUSTED' : STATUS.exec(head)?.[1]
  const resetsAt = resetFrom(head, kind, nowMs)
  return { kind, ...(resetsAt ? { resetsAt } : {}), ...(code ? { code } : {}) }
}

function resetFrom(
  head: string,
  kind: AntigravityQuotaFailure['kind'],
  nowMs: number | undefined,
): string | undefined {
  const stamp = RESET_TIMESTAMP.exec(head)?.[1]
  const absolute = stamp ? resetTime(stamp, nowMs) : null
  if (absolute) return absolute
  if (nowMs === undefined || !Number.isFinite(nowMs)) return undefined
  // A retry delay is the API's "try again in", which for a quota is not its
  // reset: it is used only when nothing better was said.
  const delay =
    RESET_DELAY.exec(head)?.[1] ??
    RESETS_IN.exec(head)?.[1] ??
    (kind === 'rate_limit' || !stamp ? RETRY_DELAY.exec(head)?.[1] : undefined)
  const ms = delay ? durationMs(delay) : undefined
  if (ms === undefined || ms <= 0 || ms > MAX_RESET_MS) return undefined
  return new Date(nowMs + ms).toISOString()
}

/** A Go duration ("4m42s", "3600s", "1h0m0s") or a short form the
 * `/usage` window may use ("5h", "7d"). Undefined when it is neither. */
export function durationMs(value: string): number | undefined {
  const days = /^(\d{1,4})d$/.exec(value)
  if (days) return Number(days[1]) * DAY_MS
  let total = 0
  let consumed = 0
  for (const [whole, amount, unit] of value.matchAll(GO_DURATION_PART)) {
    total += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0)
    consumed += whole.length
  }
  return consumed === value.length && consumed > 0 && Number.isFinite(total) ? total : undefined
}

export type AntigravityQuotaWindow = Pick<UsageLimitObservation, 'windowId' | 'label' | 'group'>

/** The window a turn's quota error is filed under when nothing names a better
 * one. A quota error names neither its bucket nor its length, so it cannot
 * land on a `/usage` window by itself; it stands until the next full read
 * replaces the windows. */
export const ANTIGRAVITY_QUOTA_WINDOW: AntigravityQuotaWindow = {
  windowId: 'quota',
  label: 'Model quota',
  group: 'other',
}

/** A `usage_limits_update` for a turn that stopped on the plan's quota, or
 * undefined. The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to
 * `refusal`, so `refusal` alone is enough; the error's text adds the reset.
 * A short rate limit says nothing about the plan and yields nothing. */
export function antigravityQuotaObservation(input: {
  stopReason?: string
  errorText?: string
  nowMs?: number
  /** Where to file it, e.g. the `/usage` bucket of the model the turn ran on. */
  window?: AntigravityQuotaWindow
}): UsageLimitObservation | undefined {
  const failure = input.errorText
    ? antigravityQuotaFailure(input.errorText, input.nowMs)
    : undefined
  const refused = input.stopReason === 'refusal'
  if (!refused && failure?.kind !== 'quota') return undefined
  const window = input.window ?? ANTIGRAVITY_QUOTA_WINDOW
  return {
    windowId: window.windowId,
    label: window.label,
    group: window.group,
    status: 'limited',
    usedPercentAtLeast: 100,
    ...(failure?.resetsAt ? { resetsAt: failure.resetsAt } : {}),
  }
}

// ---------------------------------------------------------------------------

/** A date-time with no zone is UTC, as Google's APIs and the CLI's `--json`
 * output write them; `Date.parse` would read it as local time. */
const ZONELESS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/

/** A reset time, kept only when it is one: within a day back and
 * `MAX_RESET_MS` ahead. Go's zero time (`0001-01-01T00:00:00Z`) and anything
 * else out of range is no reset, never a reading the protocol refuses whole. */
function resetTime(value: unknown, nowMs: number | undefined): string | null {
  const iso = isoTimestamp(value)
  if (!iso) return null
  const at = Date.parse(iso)
  if (nowMs === undefined) return at >= Date.UTC(2000, 0, 1) ? iso : null
  return at >= nowMs - DAY_MS && at <= nowMs + MAX_RESET_MS ? iso : null
}

function isoTimestamp(value: unknown): string | null {
  const raw = text(value, 64)
  if (!raw) return null
  const time = Date.parse(ZONELESS.test(raw) ? `${raw}Z` : raw)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 96) || 'quota'
  )
}

const round1 = (value: number): number => Math.round(value * 10) / 10
