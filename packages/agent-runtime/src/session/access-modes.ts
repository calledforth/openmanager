import {
  ACCESS_MODE_IDS,
  DEFAULT_ACCESS_MODE,
  accessModeOptions,
  isAccessModeId,
  normalizeModeId,
  type AccessModeId,
  type ModeListing,
} from '@agentpack/contract'

/** How an ACP agent runs one access level: in which of its own modes, and
 * which of the permission requests it raises there the host answers for the
 * user. `all`: every one. `edits`: file edits (tool kinds `edit`, `delete`,
 * `move`), the rest put to the user. `none`: the agent's own mode alone
 * decides, and whatever it asks is put to the user. A question the agent
 * puts to the user is never answered for them, whatever the level. */
export type AcpAccessLevel = {
  agentMode: string
  approve: 'all' | 'edits' | 'none'
}

/** The access levels an ACP agent offers (`@agentpack/contract`'s
 * `access.ts`), each as it runs it. A level left out is not offered. A level
 * whose `agentMode` the agent does not list on a session is not offered on
 * it either (Antigravity's Auto, where its CLI has none). Every mode of the
 * agent's own, its plan mode among them, is hidden. */
export type AcpAccessModes = Partial<Record<AccessModeId, AcpAccessLevel>>

const EDIT_KINDS = new Set(['edit', 'delete', 'move'])

/** Whether a level answers a permission request for a tool of this kind. */
export function accessApproves(
  level: AcpAccessLevel | undefined,
  toolKind: string | undefined,
): boolean {
  if (!level) return false
  if (level.approve === 'all') return true
  if (level.approve === 'edits') return toolKind !== undefined && EDIT_KINDS.has(toolKind)
  return false
}

/** A host mode id (a level, or one remembered from before the levels
 * were shared) as the level it names, when it names one this agent offers. */
export function accessLevelOf(
  access: AcpAccessModes,
  modeId: string | undefined,
): AccessModeId | undefined {
  const normalized = normalizeModeId(modeId)
  return isAccessModeId(normalized) && access[normalized] ? normalized : undefined
}

/** The level a session starts in: the one asked for when this agent offers
 * it, else the default. */
export function initialAccessLevel(
  access: AcpAccessModes,
  modeId: string | undefined,
): AccessModeId {
  return accessLevelOf(access, modeId) ?? DEFAULT_ACCESS_MODE
}

/** The agent's own mode to write for a host mode: a level's `agentMode`;
 * anything else as it is. */
export function agentModeForAccess(access: AcpAccessModes, modeId: string): string {
  const level = accessLevelOf(access, modeId)
  return level ? access[level]!.agentMode : modeId
}

/** Which mode the host shows for the agent's own `agentMode`: `chosen`, the
 * level the user is on, while the agent runs that level's mode; otherwise
 * the level that runs the agent's mode with nothing answered for the user (the honest reading of a mode the agent moved to on
 * its own); and the agent's own id when no level runs it. */
export function presentedAccessMode(
  access: AcpAccessModes,
  chosen: AccessModeId | undefined,
  agentMode: string | undefined,
): string | undefined {
  if (agentMode === undefined) return chosen
  if (chosen && access[chosen]?.agentMode === agentMode) return chosen
  const running = ACCESS_MODE_IDS.filter((id) => access[id]?.agentMode === agentMode)
  return running.find((id) => access[id]!.approve === 'none') ?? running[0] ?? agentMode
}

/** The agent's mode listing as the host shows it: the levels this agent can
 * run on it, with the mode in force named in the host's terms. A listing that does not say which modes the agent has
 * (a bare `currentModeId`) keeps saying nothing about them. */
export function presentAccessModes(
  access: AcpAccessModes,
  chosen: AccessModeId | undefined,
  listing: ModeListing,
): ModeListing {
  const listed = listing.availableModes?.map((mode) => mode.id)
  const current = presentedAccessMode(access, chosen, listing.currentModeId)
  return {
    ...(listed
      ? {
          availableModes: accessModeOptions(
            ACCESS_MODE_IDS.filter((id) => access[id] && listed.includes(access[id]!.agentMode)),
          ),
        }
      : {}),
    ...(current !== undefined ? { currentModeId: current } : {}),
  }
}

/** What a probe can say before any session lists the agent's modes: the
 * levels that run on the mode the default level does, which every session
 * of the agent has, with the default in force. A session's own listing
 * replaces it. */
export function probeAccessModes(access: AcpAccessModes): ModeListing | undefined {
  const base = access[DEFAULT_ACCESS_MODE]?.agentMode
  if (base === undefined) return undefined
  return {
    availableModes: accessModeOptions(
      ACCESS_MODE_IDS.filter((id) => access[id]?.agentMode === base),
    ),
    currentModeId: DEFAULT_ACCESS_MODE,
  }
}
