import type { PullRequestListItem } from '@openmanager/protocol'
import { providerName } from '../../components/parts/subagent-card'
import { standingOf, type Situation } from './standing'

/**
 * The list's filters. Every pull request is read once into the values it has
 * for each field; views, chips, the menus' counts and the typed search all
 * work on those.
 */

export interface Filter {
  field: FieldId
  not: boolean
  values: string[]
}
export type Sort = 'updated' | 'created' | 'size'
export type Group = 'next' | 'repo' | 'author' | 'none'
export interface Query {
  filters: Filter[]
  text: string
  sort: Sort
  group: Group
}
export interface View {
  id: string
  label: string
  query: Query
}

export type FieldId =
  | 'repo'
  | 'next'
  | 'state'
  | 'blocked'
  | 'checks'
  | 'review'
  | 'reviewer'
  | 'author'
  | 'agent'
  | 'label'
  | 'updated'
  | 'size'

export interface Field {
  id: FieldId
  label: string
  /** The values in the order they are offered; others go by name. */
  order?: readonly string[]
}

const BUCKETS = ['Needs you', 'Ready to merge', 'Waiting', 'Draft', 'Merged', 'Closed'] as const
const BUCKET: Record<Situation, (typeof BUCKETS)[number]> = {
  unread: 'Waiting',
  merged: 'Merged',
  closed: 'Closed',
  conflicts: 'Needs you',
  failing: 'Needs you',
  changes: 'Needs you',
  draft: 'Draft',
  queued: 'Waiting',
  auto: 'Waiting',
  running: 'Waiting',
  behind: 'Needs you',
  your_review: 'Needs you',
  review: 'Waiting',
  blocked: 'Needs you',
  checking: 'Waiting',
  ready: 'Ready to merge',
  open: 'Waiting',
}
const STATE = { open: 'Open', draft: 'Draft', merged: 'Merged', closed: 'Closed' } as const
const CHECKS = { failing: 'Failing', pending: 'Running', passing: 'Passing' } as const
const REVIEW = {
  approved: 'Approved',
  changes_requested: 'Changes requested',
  review_required: 'Waiting',
} as const
export const NO_AGENT = 'No agent'
const AGES = ['Last day', 'Last week', 'Over a week ago'] as const
const SIZES = ['Small, under 50 lines', 'Medium, 50 to 250', 'Large, over 250'] as const

export const FIELDS: readonly Field[] = [
  { id: 'repo', label: 'Repo' },
  { id: 'next', label: 'What’s next', order: BUCKETS },
  { id: 'state', label: 'State', order: Object.values(STATE) },
  { id: 'blocked', label: 'Blocked by' },
  { id: 'checks', label: 'Checks', order: [...Object.values(CHECKS), 'None'] },
  { id: 'review', label: 'Review' },
  { id: 'reviewer', label: 'Reviewer' },
  { id: 'author', label: 'Author' },
  { id: 'agent', label: 'Agent' },
  { id: 'label', label: 'Label' },
  { id: 'updated', label: 'Updated', order: AGES },
  { id: 'size', label: 'Size', order: SIZES },
]
export const fieldOf = (id: FieldId) => FIELDS.find((field) => field.id === id)!

/** A pull request with what every filter sees of it. */
export interface Entry {
  pr: PullRequestListItem
  key: string
  /** The repository as rows name it: without its owner, unless two share the name. */
  repo: string
  standing: ReturnType<typeof standingOf>
  values: Record<FieldId, string[]>
  words: string
}

export const keyOf = (pr: { repository: string; number: number }) =>
  `${pr.repository.toLowerCase()}#${pr.number}`

const isLive = (pr: PullRequestListItem) => pr.state === 'open' || pr.state === 'draft'

export function readEntries(
  prs: readonly PullRequestListItem[],
  viewer: string | null,
  now: number,
): Entry[] {
  const owners = new Map<string, Set<string>>()
  for (const { repository } of prs) {
    const name = repository.split('/')[1] ?? repository
    owners.set(name, (owners.get(name) ?? new Set()).add(repository))
  }
  const branches = new Set(
    prs.filter(isLive).map((pr) => `${pr.repository.toLowerCase()} ${pr.headRef}`),
  )
  const who = (login: string) => (login === viewer ? 'You' : login)
  return prs.map((pr) => {
    const name = pr.repository.split('/')[1] ?? pr.repository
    const repo = (owners.get(name)?.size ?? 0) > 1 ? pr.repository : name
    const standing = standingOf(pr, viewer)
    const age = now - Date.parse(pr.updatedAt ?? '')
    const lines = (pr.additions ?? 0) + (pr.deletions ?? 0)
    const DAY = 86_400_000
    const values: Entry['values'] = {
      repo: [repo],
      next: [BUCKET[standing.situation]],
      state: pr.state ? [STATE[pr.state]] : [],
      blocked: isLive(pr)
        ? [
            pr.checkCounts.failing > 0 && 'Failed checks',
            pr.merge.mergeable === 'conflicts' && 'Conflicts',
            pr.reviewDecision === 'changes_requested' && 'Requested changes',
            pr.unresolvedThreads > 0 && 'Open comments',
            pr.merge.state === 'behind' && 'Behind its base',
            branches.has(`${pr.repository.toLowerCase()} ${pr.baseRef}`) && 'Another pull request',
          ].filter((value): value is string => Boolean(value))
        : [],
      checks: [pr.checks ? CHECKS[pr.checks] : 'None'],
      review: [pr.reviewDecision ? REVIEW[pr.reviewDecision] : 'Not needed'],
      reviewer: pr.reviewers.map((item) => who(item.login)),
      author: pr.author ? [who(pr.author.login)] : [],
      agent: pr.sessions.length
        ? [...new Set(pr.sessions.map((session) => providerName(session.providerId)))]
        : [NO_AGENT],
      label: pr.labels.map((label) => label.name),
      updated: Number.isNaN(age)
        ? []
        : age < DAY
          ? ['Last day', 'Last week']
          : age < 7 * DAY
            ? ['Last week']
            : ['Over a week ago'],
      size: [lines < 50 ? SIZES[0] : lines <= 250 ? SIZES[1] : SIZES[2]],
    }
    return {
      pr,
      key: keyOf(pr),
      repo,
      standing,
      values,
      words: [
        pr.title,
        `#${pr.number}`,
        pr.repository,
        pr.headRef,
        pr.author?.login,
        standing.text,
        ...pr.labels.map((label) => label.name),
        ...pr.sessions.map((session) => session.title),
      ]
        .join(' ')
        .toLowerCase(),
    }
  })
}

const LIVE: Filter = { field: 'state', not: false, values: ['Open', 'Draft'] }
export const OPEN_QUERY: Query = { filters: [LIVE], text: '', sort: 'updated', group: 'next' }
export const VIEWS: readonly View[] = [
  { id: 'open', label: 'Open', query: OPEN_QUERY },
  {
    id: 'needs',
    label: 'Needs you',
    query: {
      ...OPEN_QUERY,
      filters: [{ field: 'next', not: false, values: ['Needs you'] }],
      group: 'repo',
    },
  },
  {
    id: 'agents',
    label: 'By an agent',
    query: { ...OPEN_QUERY, filters: [LIVE, { field: 'agent', not: true, values: [NO_AGENT] }] },
  },
  {
    id: 'merged',
    label: 'Merged',
    query: {
      ...OPEN_QUERY,
      filters: [{ field: 'state', not: false, values: ['Merged'] }],
      group: 'none',
    },
  },
]

const matches = (entry: Entry, filter: Filter) => {
  if (filter.values.length === 0) return true
  const hit = entry.values[filter.field].some((value) => filter.values.includes(value))
  return filter.not ? !hit : hit
}
/** Every word must be somewhere; a half-typed `repo:` is not a word yet. */
const says = (entry: Entry, text: string) =>
  text
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word && !/^-?\w+:/.test(word))
    .every((word) => entry.words.includes(word))

const SORT: Record<Sort, (pr: PullRequestListItem) => string | number> = {
  updated: (pr) => pr.updatedAt ?? '',
  created: (pr) => pr.createdAt ?? '',
  size: (pr) => (pr.additions ?? 0) + (pr.deletions ?? 0),
}

export function runQuery(
  all: readonly Entry[],
  query: Query,
): { groups: [string, Entry[]][]; flat: Entry[] } {
  const by = SORT[query.sort]
  const hits = all
    .filter((entry) => query.filters.every((f) => matches(entry, f)) && says(entry, query.text))
    .sort((a, b) => {
      const [left, right] = [by(a.pr), by(b.pr)]
      return left === right ? a.key.localeCompare(b.key) : left < right ? 1 : -1
    })
  const groups = new Map<string, Entry[]>()
  for (const entry of hits) {
    const name = query.group === 'none' ? '' : (entry.values[query.group][0] ?? 'Unknown')
    const group = groups.get(name)
    if (group) group.push(entry)
    else groups.set(name, [entry])
  }
  const order: readonly string[] = query.group === 'next' ? BUCKETS : []
  const sorted = [...groups].sort(
    ([a], [b]) => order.indexOf(a) - order.indexOf(b) || a.localeCompare(b),
  )
  return { groups: sorted, flat: sorted.flatMap(([, entries]) => entries) }
}

/** A field's values, each with how many it would show given every other filter. */
export function valuesOf(all: readonly Entry[], query: Query, id: FieldId): [string, number][] {
  const order = fieldOf(id).order ?? []
  const counts = new Map<string, number>()
  for (const entry of all) {
    const shown =
      query.filters.every((f) => f.field === id || matches(entry, f)) && says(entry, query.text)
    for (const value of entry.values[id]) {
      counts.set(value, (counts.get(value) ?? 0) + (shown ? 1 : 0))
    }
  }
  // One picked earlier stays, to be taken out again, though nothing has it now.
  for (const filter of query.filters) {
    if (filter.field === id) for (const v of filter.values) if (!counts.has(v)) counts.set(v, 0)
  }
  return [...counts].sort(([a], [b]) => order.indexOf(a) - order.indexOf(b) || a.localeCompare(b))
}

/** Adds one value to a field's filter, or takes it out. */
export function toggleValue(query: Query, field: FieldId, value: string, not = false): Query {
  const held = query.filters.find((filter) => filter.field === field)
  if (!held) return { ...query, filters: [...query.filters, { field, not, values: [value] }] }
  const values = held.values.includes(value)
    ? held.values.filter((item) => item !== value)
    : [...held.values, value]
  return {
    ...query,
    filters: query.filters.flatMap((filter) =>
      filter !== held ? [filter] : values.length ? [{ ...held, values, not: not || held.not }] : [],
    ),
  }
}

export const sameQuery = (a: Query, b: Query) =>
  a.text === b.text &&
  a.sort === b.sort &&
  a.group === b.group &&
  JSON.stringify(a.filters) === JSON.stringify(b.filters)

/** What someone typed last: `-label:bu` reads as "label is not", starting "bu". */
export function readLastWord(text: string) {
  const match = /(-?)(?:(\w+):)?(\S*)$/.exec(text)!
  return {
    before: text.slice(0, match.index).trimEnd(),
    not: match[1] === '-',
    field: match[2]?.toLowerCase() ?? null,
    word: match[3]!.toLowerCase(),
  }
}

/** Filters the words being typed may mean. */
export function suggest(all: readonly Entry[], query: Query, max = 8) {
  const { field, word } = readLastWord(query.text)
  if (!field && word.length < 2) return []
  const named = (label: string, by: string) => label.toLowerCase().startsWith(by)
  const fields = field
    ? FIELDS.filter((item) => item.id.startsWith(field) || named(item.label, field))
    : FIELDS
  return fields
    .flatMap((item) =>
      valuesOf(all, { ...query, text: '' }, item.id)
        .filter(
          ([value]) => value.toLowerCase().includes(word) || (!field && named(item.label, word)),
        )
        .map(([value, count]) => ({ field: item, value, count })),
    )
    .slice(0, max)
}
