import { buildWrappedReport, type WrappedReport } from './report'
import type {
  MachineKind,
  WrappedAnswer,
  WrappedExtras,
  WrappedMachine,
  WrappedMachines,
} from './types'

export type MachineYear = {
  readonly id: string
  readonly label: string
  readonly kind: MachineKind
  readonly answer: WrappedAnswer
}

function machinesOf(years: ReadonlyArray<MachineYear>): WrappedMachines | undefined {
  const list = years
    .map(({ id, label, kind, answer: { usage } }): WrappedMachine => ({
      id,
      label,
      kind,
      t3Usd: usage.ownUsd,
      usd: usage.usd,
      countsOtherTools: true,
      isComplete: usage.isComplete,
    }))
    .filter(({ usd }) => usd >= 1)
    .sort((a, b) => b.usd - a.usd)
  if (list.length === 0) return undefined
  return {
    list,
    t3Usd: list.reduce((total, { t3Usd }) => total + t3Usd, 0),
    usd: list.reduce((total, { usd }) => total + usd, 0),
    countsOtherTools: true,
    // Also of a machine too small to be listed.
    isComplete: years.every(({ answer }) => answer.usage.isComplete),
  }
}

/** With fewer than these there is nothing to draw. */
const LEAST_PULL_REQUESTS = 3
const LEAST_TOOL_CALLS = 100
const KINDS = new Set(['execute', 'read', 'edit', 'search', 'fetch'])

function extrasOf(years: ReadonlyArray<MachineYear>): WrappedExtras {
  const states = new Map<string, { repository: string; state: string }>()
  const calls = new Map<string, number>()
  for (const { answer } of years) {
    // The same pull request can be linked to chats on two machines. One knows it was merged.
    for (const { repository, number, state } of answer.extras.pullRequests) {
      const key = `${repository}#${number}`
      if (states.get(key)?.state !== 'merged') states.set(key, { repository, state })
    }
    for (const [kind, count] of Object.entries(answer.extras.tools)) {
      const known = KINDS.has(kind) ? kind : 'other'
      calls.set(known, (calls.get(known) ?? 0) + count)
    }
  }
  const repositories = new Map<string, string[]>()
  for (const { repository, state } of states.values()) {
    repositories.set(repository, [...(repositories.get(repository) ?? []), state])
  }
  const order = ['merged', 'open', 'draft', 'closed']
  const total = Array.from(calls.values()).reduce((sum, count) => sum + count, 0)
  return {
    ...(states.size < LEAST_PULL_REQUESTS
      ? {}
      : {
          pullRequests: {
            total: states.size,
            merged: Array.from(states.values()).filter(({ state }) => state === 'merged').length,
            repositories: Array.from(repositories, ([name, list]) => ({
              name,
              states: list.sort((a, b) => order.indexOf(a) - order.indexOf(b)),
            })).sort((a, b) => b.states.length - a.states.length),
          },
        }),
    ...(total < LEAST_TOOL_CALLS
      ? {}
      : {
          tools: {
            total,
            kinds: Array.from(calls, ([kind, count]) => ({ kind, calls: count })).sort(
              (a, b) => b.calls - a.calls,
            ),
          },
        }),
  }
}

export type WrappedYear = {
  readonly report: WrappedReport
  readonly extras: WrappedExtras
  readonly titles: Readonly<Record<string, string>>
}

/** One person's year over all their machines. */
export function combineYears(years: ReadonlyArray<MachineYear>, timeZone: string): WrappedYear {
  const report = buildWrappedReport(
    years.map(({ answer }) => answer.history),
    timeZone,
  )
  const machines = machinesOf(years)
  return {
    report: machines ? { ...report, machines } : report,
    extras: extrasOf(years),
    titles: Object.assign({}, ...years.map(({ answer }) => answer.titles)),
  }
}
