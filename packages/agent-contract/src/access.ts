import type { ModeOption } from './providers.js'

/** How much a session may do without asking: the one mode control every
 * provider shows, with the same four levels and the same labels whichever
 * agent runs underneath. Each provider maps them onto its own modes (Claude
 * Code's permission modes, Codex's sandbox and approval settings, an ACP
 * agent's session modes, with the host answering approvals where the agent
 * cannot), and lists only the levels it can run.
 *
 * Plan is not a level: an agent with a plan mode lists it beside these as
 * `plan`, and the composer shows it as its own Build/Plan toggle. */
export type AccessModeId = 'full-access' | 'auto' | 'accept-edits' | 'supervised'

/** The plan mode's id on every provider that has one. */
export const PLAN_MODE_ID = 'plan'

/** Most access first: the composer lists them in this order, and falls back
 * to the first whenever it has no better answer. */
export const ACCESS_MODE_IDS: readonly AccessModeId[] = [
  'full-access',
  'auto',
  'accept-edits',
  'supervised',
]

/** What every session runs in when nothing asked for another level: a new
 * chat with no remembered pick, a `spawn_agent` child, a restarted session
 * whose level is no longer offered. Nothing stops to ask, so an agent nobody
 * is watching never stalls on a prompt. */
export const DEFAULT_ACCESS_MODE: AccessModeId = 'full-access'

const ACCESS_MODE_DETAIL: Record<AccessModeId, { displayName: string; description: string }> = {
  'full-access': {
    displayName: 'Full access',
    description: 'Runs every command and edit without asking.',
  },
  auto: {
    displayName: 'Auto',
    description: 'A reviewer model approves or blocks each action for you.',
  },
  'accept-edits': {
    displayName: 'Accept edits',
    description: 'Edits in the project go through; anything riskier asks first.',
  },
  supervised: {
    displayName: 'Ask first',
    description: 'Asks before edits and commands.',
  },
}

const PLAN_MODE_DETAIL = {
  displayName: 'Plan',
  description: 'Reads and proposes a plan. Changes nothing.',
}

export function isAccessModeId(value: string | undefined): value is AccessModeId {
  return (ACCESS_MODE_IDS as readonly string[]).includes(value ?? '')
}

/** A level as the mode control shows it. */
export function accessModeOption(id: AccessModeId): ModeOption {
  return { id, ...ACCESS_MODE_DETAIL[id] }
}

export const PLAN_MODE_OPTION: ModeOption = { id: PLAN_MODE_ID, ...PLAN_MODE_DETAIL }

/** The listing a provider offers: the levels it can run, in the standard
 * order, and plan after them when it has one. */
export function accessModeOptions(
  levels: Iterable<AccessModeId>,
  { plan = false }: { plan?: boolean } = {},
): ModeOption[] {
  const offered = new Set(levels)
  return [
    ...ACCESS_MODE_IDS.filter((id) => offered.has(id)).map(accessModeOption),
    ...(plan ? [PLAN_MODE_OPTION] : []),
  ]
}

/** Mode ids the providers used before the levels were shared, as a session,
 * draft or workspace may still remember them. */
const LEGACY_MODE_IDS: Record<string, AccessModeId> = {
  // Claude Code
  bypassPermissions: 'full-access',
  acceptEdits: 'accept-edits',
  default: 'supervised',
  // Codex
  'auto-accept-edits': 'accept-edits',
  // Antigravity's emulated Full access
  yolo: 'full-access',
}

/** A remembered mode id in today's terms: a level, `plan`, or undefined
 * when it names neither (a mode no provider offers any more). */
export function normalizeModeId(modeId: string | undefined): string | undefined {
  if (modeId === undefined) return undefined
  if (isAccessModeId(modeId) || modeId === PLAN_MODE_ID) return modeId
  return LEGACY_MODE_IDS[modeId]
}
