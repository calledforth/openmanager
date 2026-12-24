import { describe, expect, it } from 'vitest'
import {
  OPEN_QUERY,
  flipFilter,
  readEntries,
  runQuery,
  suggest,
  toggleValue,
  type Query,
} from '../src/lib/pull-requests/query'
import { SCENARIOS, listItem } from '../src/testing/pull-request-fixtures'

const label = (name: string) => ({ name, color: 'd73a4a' })
const base = SCENARIOS['Checks failing']!
const make = (number: number, over: object) => ({ ...listItem(base), number, ...over })
const all = readEntries(
  [
    make(1, { title: 'fix: cart', checks: 'failing', labels: [label('bug')] }),
    make(2, { title: 'Guide', checks: 'failing', labels: [label('docs'), label('bug')] }),
    make(3, { title: 'Totals', checks: 'passing', labels: [label('good first issue')] }),
  ],
  null,
  Date.now(),
)
const query = (over: Partial<Query>): Query => ({ ...OPEN_QUERY, filters: [], ...over })
const numbers = (q: Query) =>
  runQuery(all, q)
    .flat.map((entry) => entry.pr.number)
    .sort()
const typed = (text: string) => numbers(query({ text }))

describe('filters typed into the search', () => {
  it('apply all of them, picked from the suggestions or not', () => {
    expect(typed('checks:failing')).toEqual([1, 2])
    expect(typed('checks:failing -label:docs')).toEqual([1])
    expect(typed('checks:failing guide')).toEqual([2])
    expect(typed('label:good-first-issue')).toEqual([3])
  })

  it('narrow by the start of a value, and by nothing until there is one', () => {
    expect(typed('checks:fail')).toEqual([1, 2])
    expect(typed('checks:')).toEqual([1, 2, 3])
    expect(typed('label:nope')).toEqual([])
    expect(typed('-label:nope')).toEqual([1, 2, 3])
  })

  it('take a repository by its short name or its full one', () => {
    const { repository } = all[0]!.pr
    expect(repository).toContain('/')
    expect(typed(`repo:${repository}`)).toEqual([1, 2, 3])
    expect(typed(`-repo:${repository}`)).toEqual([])
    expect(typed(`repo:${repository.split('/')[1]}`)).toEqual([1, 2, 3])
  })

  it('find the same typed out as picked from the suggestions', () => {
    const filters = [{ field: 'label', not: false, values: ['bug'] }] as Query['filters']
    for (const [text, value, not] of [
      ['label:good-first-issue', 'good first issue', false],
      ['-label:docs', 'docs', true],
    ] as const) {
      const picked = toggleValue(query({ filters }), 'label', value, not)
      expect(numbers(query({ filters, text }))).toEqual(numbers(picked))
    }
  })

  it('leave a word that only looks like one to the titles', () => {
    expect(typed('fix: cart')).toEqual([1])
  })

  it('count in the suggestions for the next one', () => {
    const found = suggest(all, query({ text: 'checks:failing label:do' }))
    expect(found.map(({ value, count }) => [value, count])).toEqual([['docs', 1]])
    const none = suggest(all, query({ text: 'checks:passing label:do' }))
    expect(none.map(({ count }) => count)).toEqual([0])
  })
})

describe('a field’s filters', () => {
  const bug = { field: 'label', not: false, values: ['bug'] }
  const docs = { field: 'label', not: true, values: ['docs'] }

  it('hold what it is and what it is not, whichever came first', () => {
    const first = toggleValue(toggleValue(query({}), 'label', 'bug', false), 'label', 'docs', true)
    expect(first.filters).toEqual([bug, docs])
    expect(numbers(first)).toEqual([1])
    const second = toggleValue(toggleValue(query({}), 'label', 'docs', true), 'label', 'bug', false)
    expect(second.filters).toEqual([docs, bug])
    expect(numbers(second)).toEqual([1])
  })

  it('move a value between the two, take it out, and join when one is turned round', () => {
    const both = query({ filters: [bug, docs] as Query['filters'] })
    expect(toggleValue(both, 'label', 'bug', true).filters).toEqual([
      { ...docs, values: ['docs', 'bug'] },
    ])
    expect(toggleValue(both, 'label', 'docs').filters).toEqual([bug])
    // A menu that names no sense adds to the filter that is there.
    expect(
      toggleValue(query({ filters: [docs] as Query['filters'] }), 'label', 'bug').filters,
    ).toEqual([{ ...docs, values: ['docs', 'bug'] }])
    expect(flipFilter(both, both.filters[0]!).filters).toEqual([
      { ...docs, values: ['docs', 'bug'] },
    ])
  })
})
