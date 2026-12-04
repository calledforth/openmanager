import { describe, expect, it } from 'vitest'
import { normalizeModeId } from '@agentpack/contract'
import { antigravity } from '../providers/antigravity/index.js'
import { cursor } from '../providers/cursor.js'
import { opencode } from '../providers/opencode.js'
import {
  accessApproves,
  agentModeForAccess,
  initialAccessLevel,
  presentAccessModes,
  presentedAccessMode,
  probeAccessModes,
  type AcpAccessModes,
} from './access-modes.js'

const CURSOR = cursor.access!
const AGY = antigravity.access!

describe('shared access levels', () => {
  it('reads the ids providers offered before the levels were shared', () => {
    expect(normalizeModeId('bypassPermissions')).toBe('full-access')
    expect(normalizeModeId('yolo')).toBe('full-access')
    expect(normalizeModeId('acceptEdits')).toBe('accept-edits')
    expect(normalizeModeId('auto-accept-edits')).toBe('accept-edits')
    expect(normalizeModeId('default')).toBe('supervised')
    expect(normalizeModeId('plan')).toBe('plan')
    // A mode no level means is not taken for one.
    expect(normalizeModeId('dontAsk')).toBeUndefined()
    expect(normalizeModeId('agent')).toBeUndefined()
  })

  it('starts every ACP agent in Full access unless the session asked for another level', () => {
    for (const access of [CURSOR, AGY, opencode.access!]) {
      expect(initialAccessLevel(access, undefined)).toBe('full-access')
      expect(initialAccessLevel(access, 'agent')).toBe('full-access')
      expect(initialAccessLevel(access, 'supervised')).toBe('supervised')
    }
    // Cursor has no reviewer: Auto is not one of its levels.
    expect(initialAccessLevel(CURSOR, 'auto')).toBe('full-access')
  })

  it('answers everything in Full access, edits only in Accept edits, nothing in Ask first', () => {
    expect(accessApproves(CURSOR['full-access'], 'execute')).toBe(true)
    expect(accessApproves(CURSOR['full-access'], undefined)).toBe(true)
    for (const kind of ['edit', 'delete', 'move'])
      expect(accessApproves(CURSOR['accept-edits'], kind)).toBe(true)
    for (const kind of ['execute', 'fetch', 'other', undefined])
      expect(accessApproves(CURSOR['accept-edits'], kind)).toBe(false)
    expect(accessApproves(CURSOR.supervised, 'edit')).toBe(false)
    // agy's own accept-edits decides for itself.
    expect(accessApproves(AGY['accept-edits'], 'edit')).toBe(false)
  })

  it("writes a level as the agent's own mode, and plan as itself", () => {
    expect(agentModeForAccess(AGY, 'full-access')).toBe('default')
    expect(agentModeForAccess(AGY, 'yolo')).toBe('default')
    expect(agentModeForAccess(AGY, 'accept-edits')).toBe('accept-edits')
    expect(agentModeForAccess(CURSOR, 'supervised')).toBe('agent')
    expect(agentModeForAccess(CURSOR, 'plan')).toBe('plan')
  })

  it("shows the levels in place of the agent's modes, keeping plan and dropping the rest", () => {
    const listing = {
      currentModeId: 'agent',
      availableModes: [
        { id: 'agent', displayName: 'Agent' },
        { id: 'plan', displayName: 'Plan' },
        { id: 'ask', displayName: 'Ask' },
      ],
    }
    const shown = presentAccessModes(CURSOR, 'accept-edits', listing)
    expect(shown.availableModes?.map((mode) => mode.id)).toEqual([
      'full-access',
      'accept-edits',
      'supervised',
      'plan',
    ])
    expect(shown.availableModes?.map((mode) => mode.displayName)).toEqual([
      'Full access',
      'Accept edits',
      'Ask first',
      'Plan',
    ])
    expect(shown.currentModeId).toBe('accept-edits')
  })

  it('offers a level only when the agent lists the mode it runs on', () => {
    const withoutAuto = {
      currentModeId: 'default',
      availableModes: [
        { id: 'default', displayName: 'Default' },
        { id: 'accept-edits', displayName: 'Accept edits' },
      ],
    }
    const withAuto = {
      ...withoutAuto,
      availableModes: [...withoutAuto.availableModes, { id: 'auto', displayName: 'Auto' }],
    }
    expect(
      presentAccessModes(AGY, 'full-access', withoutAuto).availableModes?.map((m) => m.id),
    ).toEqual(['full-access', 'accept-edits', 'supervised'])
    expect(
      presentAccessModes(AGY, 'full-access', withAuto).availableModes?.map((m) => m.id),
    ).toEqual(['full-access', 'auto', 'accept-edits', 'supervised'])
  })

  it('reads a mode the agent moved to on its own as the level that asks', () => {
    // On plan, plan; back on the level's own mode, the level comes back.
    expect(presentedAccessMode(AGY, 'full-access', 'plan')).toBe('plan')
    expect(presentedAccessMode(AGY, 'full-access', 'default')).toBe('full-access')
    // The user chose accept-edits; agy went to default itself: nothing is
    // answered for the user there.
    expect(presentedAccessMode(AGY, 'accept-edits', 'default')).toBe('supervised')
    // A mode no level runs is shown as it is.
    expect(presentedAccessMode(AGY, 'full-access', 'custom')).toBe('custom')
  })

  it('answers a probe with the levels the default runs beside, before any session', () => {
    const access: AcpAccessModes = AGY
    expect(probeAccessModes(access)).toEqual({
      currentModeId: 'full-access',
      availableModes: [
        expect.objectContaining({ id: 'full-access' }),
        expect.objectContaining({ id: 'supervised' }),
      ],
    })
  })
})
