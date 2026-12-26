import { expect, it } from 'vitest'
import { combineYears, type MachineYear } from './combine'
import type { WrappedAnswer } from './types'

const answer = (extras: WrappedAnswer['extras'], ownUsd: number): WrappedAnswer =>
  ({
    history: { prompts: [], settled: [], turns: [], tasks: [] },
    usage: { ownUsd, usd: ownUsd * 2, isComplete: true },
    extras,
    titles: {},
  }) as unknown as WrappedAnswer

it('counts a pull request two machines know once, as merged when either saw it merged', () => {
  const pull = (number: number, state: string) => ({
    repository: 'a/b',
    number,
    state,
    at: 0,
  })
  const years = [
    {
      id: '1',
      label: 'WSL',
      kind: 'server',
      answer: answer(
        { pullRequests: [pull(1, 'open'), pull(2, 'merged')], tools: { read: 90 } },
        5,
      ),
    },
    {
      id: '2',
      label: 'Windows',
      kind: 'laptop',
      answer: answer(
        { pullRequests: [pull(1, 'merged'), pull(3, 'closed')], tools: { read: 20, think: 5 } },
        10,
      ),
    },
  ] as unknown as MachineYear[]
  const { report, extras } = combineYears(years, 'UTC')
  expect(extras.pullRequests).toEqual({
    total: 3,
    merged: 2,
    repositories: [{ name: 'a/b', states: ['merged', 'merged', 'closed'] }],
  })
  expect(extras.tools?.kinds).toEqual([
    { kind: 'read', calls: 110 },
    { kind: 'other', calls: 5 },
  ])
  expect(report.machines).toMatchObject({ usd: 30, t3Usd: 15 })
  expect(report.machines?.list.map(({ label }) => label)).toEqual(['Windows', 'WSL'])
})
