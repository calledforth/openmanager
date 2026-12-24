import { beforeEach, describe, expect, it } from 'vitest'
import type { PullRequestView } from '@openmanager/protocol'
import { appendAsk, leaveAsk, takeAsk } from '../src/lib/pull-requests/ask-agent'
import { listState } from '../src/lib/pull-requests/list-state'
import {
  OPEN_QUERY,
  readEntries,
  readLastWord,
  runQuery,
  suggest,
  toggleValue,
  valuesOf,
} from '../src/lib/pull-requests/query'
import { situationOf, standingOf, verdictOf } from '../src/lib/pull-requests/standing'
import {
  FAILING,
  PASSING,
  SCENARIOS,
  VIEWER,
  check,
  listItem,
  minutesAgo,
  pullRequestView,
  reviewer,
  summaryOf,
} from '../src/testing/pull-request-fixtures'

const verdict = (view: PullRequestView) => verdictOf(view, Date.now())

describe('where a pull request stands', () => {
  it('reads each kind the same from the page and the list', () => {
    const expected = {
      'Checks failing': 'failing',
      Conflicts: 'conflicts',
      'Changes requested': 'changes',
      Behind: 'behind',
      'Draft on another': 'draft',
      Running: 'running',
      'Waiting for review': 'review',
      'Your review': 'your_review',
      Queued: 'queued',
      Ready: 'ready',
      'No checks': 'ready',
      Merged: 'merged',
      Closed: 'closed',
    }
    for (const [name, situation] of Object.entries(expected)) {
      const view = SCENARIOS[name]!
      expect([name, situationOf(view, VIEWER)]).toEqual([name, situation])
      expect([name, situationOf(listItem(view), VIEWER)]).toEqual([name, situation])
    }
  })

  it('keeps a draft’s, a queued and an auto-merging one’s own button when something is broken', () => {
    const labels = (view: PullRequestView) => verdict(view).acts.map((act) => act.label)
    const broken: Parameters<typeof pullRequestView>[0][] = [
      { checkRuns: FAILING },
      { merge: { mergeable: 'conflicts' } },
      { reviewDecision: 'changes_requested' },
    ]
    for (const patch of broken) {
      const merge = { ...patch?.merge }
      const draft = labels(pullRequestView({ ...patch, state: 'draft' }))
      expect(draft).toContain('Mark ready for review')
      expect(draft).not.toContain('Merge anyway')
      const auto = { ...merge, autoMerge: 'squash' as const }
      expect(labels(pullRequestView({ ...patch, merge: auto }))).toContain('Turn off auto-merge')
      const queued = { ...merge, queue: true, queuePosition: 2 }
      expect(labels(pullRequestView({ ...patch, merge: queued }))).toContain('Leave queue')
    }
  })

  it('claims only what a chat’s summary knows', () => {
    // Nothing in it says whether it conflicts or may merge.
    expect(standingOf(summaryOf(pullRequestView())).text).toBe('Approved')
    expect(standingOf(summaryOf(pullRequestView({ checkRuns: FAILING }))).text).toBe(
      'Checks failed',
    )
    const unread = { ...summaryOf(pullRequestView()), state: null, problem: null }
    expect(standingOf(unread).text).toBe('Reading from GitHub')
    expect(standingOf({ ...unread, problem: 'not_signed_in' }).text).toBe('GitHub not signed in')
  })

  it('never offers a merge GitHub would refuse, or one to someone who can’t', () => {
    for (const name of [
      'Checks failing',
      'Conflicts',
      'Changes requested',
      'Behind',
      'Draft on another',
      'Waiting for review',
      'Merged',
      'Closed',
    ]) {
      const acts = verdict(SCENARIOS[name]!).acts.map((act) => act.action.type)
      expect([name, acts.includes('merge')]).toEqual([name, false])
    }
    expect(verdict(pullRequestView({ viewer: { canMerge: false } })).acts).toEqual([])
  })

  it('asks before it merges, and offers every way the repository allows', () => {
    const [act] = verdict(SCENARIOS.Ready!).acts
    expect(act).toMatchObject({
      label: 'Squash and merge',
      action: { type: 'merge', method: 'squash', headSha: 'a1b2c3d' },
      confirm: 'Squash and merge #418 into main?',
    })
    expect(act!.others?.map((other) => other.label)).toEqual(['Merge', 'Rebase and merge'])
    for (const view of Object.values(SCENARIOS)) {
      for (const item of verdict(view).acts) {
        if (
          ['merge', 'auto_merge_on', 'queue', 'delete_branch', 'approve'].includes(item.action.type)
        )
          expect(item.confirm).toBeTruthy()
      }
    }
  })

  it('offers what the situation calls for', () => {
    const labels = (name: string) => {
      const { ask, acts } = verdict(SCENARIOS[name]!)
      return [ask?.label, ...acts.map((act) => act.label)].filter(Boolean)
    }
    expect(labels('Checks failing')).toEqual(['Fix with agent', 'Run again'])
    expect(labels('Conflicts')).toEqual(['Resolve with agent'])
    expect(labels('Behind')).toEqual(['Update branch'])
    expect(labels('Draft on another')).toEqual(['Mark ready for review'])
    expect(labels('Running')).toEqual(['Merge when ready'])
    expect(labels('Your review')).toEqual(['Review with agent', 'Approve'])
    expect(labels('Queued')).toEqual(['Leave queue'])
    expect(labels('Merged')).toEqual(['Delete branch'])
    expect(labels('Closed')).toEqual(['Reopen'])
  })

  it('merges past a check that isn’t required only when asked to outright', () => {
    const view = pullRequestView({
      checkRuns: [...PASSING, check('Flaky', 'failure', { required: false })],
      merge: { state: 'unstable' },
    })
    expect(verdict(view).acts.map((act) => act.label)).toEqual(['Run again', 'Merge anyway'])
  })

  it('tells the agent which checks failed and why', () => {
    expect(verdict(SCENARIOS['Checks failing']!).ask!.text).toBe(
      [
        '2 checks failed on #418:',
        "- Lint: handshake.ts:14 'base' is never used",
        '- Tests (ubuntu): refresh.test.ts:61 expected 200, received 401',
        'Find the cause, fix it and push.',
      ].join('\n'),
    )
  })
})

describe('the pull request list’s filters', () => {
  const views = [
    pullRequestView({ number: 1, title: 'Rotate tokens', checkRuns: FAILING }),
    pullRequestView({
      number: 2,
      title: 'Checkout actions',
      repository: 'calledforth/atlas-web',
      updatedAt: minutesAgo(1),
      labels: [{ name: 'perf', color: 'fbca04' }],
      sessions: [{ sessionId: 's', title: 'Checkout', providerId: 'codex' }],
    }),
    pullRequestView({ number: 3, title: 'Old names', state: 'merged' }),
    pullRequestView({
      number: 4,
      title: 'High contrast',
      author: { login: 'rajku', avatarUrl: null },
      reviewDecision: 'review_required',
      reviewers: [reviewer(VIEWER, 'requested')],
      merge: { state: 'blocked' },
    }),
  ]
  const entries = readEntries(views.map(listItem), VIEWER, Date.now())
  const numbers = (query = OPEN_QUERY) => runQuery(entries, query).flat.map(({ pr }) => pr.number)

  it('starts with what is open, by what is next, the last touched first', () => {
    expect(
      runQuery(entries, OPEN_QUERY).groups.map(([name, items]) => [name, items.length]),
    ).toEqual([
      ['Needs you', 2],
      ['Ready to merge', 1],
    ])
  })

  it('combines fields, and values within one', () => {
    const repo = toggleValue(OPEN_QUERY, 'repo', 'openmanager')
    expect(numbers(repo).sort()).toEqual([1, 4])
    expect(numbers(toggleValue(repo, 'author', 'You'))).toEqual([1])
    expect(numbers(toggleValue(repo, 'repo', 'atlas-web')).sort()).toEqual([1, 2, 4])
    expect(numbers(toggleValue(OPEN_QUERY, 'agent', 'No agent', true))).toEqual([2])
    // Taking the last value out takes the filter out.
    expect(toggleValue(repo, 'repo', 'openmanager').filters).toEqual(OPEN_QUERY.filters)
  })

  it('searches titles, numbers, branches and chats, and ignores a half-typed filter', () => {
    expect(numbers({ ...OPEN_QUERY, text: 'checkout' })).toEqual([2])
    expect(numbers({ ...OPEN_QUERY, text: '#4 contrast' })).toEqual([4])
    expect(numbers({ ...OPEN_QUERY, text: 'repo:' })).toHaveLength(3)
  })

  it('counts each value given the other filters', () => {
    const query = toggleValue(OPEN_QUERY, 'repo', 'atlas-web')
    expect(valuesOf(entries, query, 'repo')).toEqual([
      ['atlas-web', 1],
      ['openmanager', 2],
    ])
    expect(valuesOf(entries, query, 'checks').find(([value]) => value === 'Failing')).toEqual([
      'Failing',
      0,
    ])
  })

  it('offers filters from what is typed, negated ones too', () => {
    expect(readLastWord('tokens -label:pe')).toEqual({
      before: 'tokens',
      not: true,
      field: 'label',
      word: 'pe',
    })
    const found = suggest(entries, { ...OPEN_QUERY, text: 'label:pe' })
    expect(found.map(({ field, value }) => [field.id, value])).toEqual([['label', 'perf']])
  })

  it('names a repository with its owner only where two share the name', () => {
    const twin = pullRequestView({ number: 9, repository: 'someone/openmanager' })
    const repos = readEntries([...views, twin].map(listItem), VIEWER, Date.now()).map((e) => e.repo)
    expect(repos).toEqual([
      'calledforth/openmanager',
      'atlas-web',
      'calledforth/openmanager',
      'calledforth/openmanager',
      'someone/openmanager',
    ])
  })
})

describe('saved views', () => {
  beforeEach(() => listState.reset())
  it('keeps a view of the person’s own and takes it away again', () => {
    listState.setQuery(toggleValue(OPEN_QUERY, 'repo', 'atlas-web'))
    listState.saveView('Atlas')
    const { saved, viewId } = listState.get()
    expect(saved).toMatchObject([{ id: viewId, label: 'Atlas' }])
    listState.removeView(viewId)
    expect(listState.get()).toMatchObject({ saved: [], viewId: 'open', query: OPEN_QUERY })
  })
})

describe('words for the agent', () => {
  it('go under what is written, once, and only to the chat they are for', () => {
    expect(appendAsk('', 'Fix it.')).toBe('Fix it.')
    expect(appendAsk('First this.\n', 'Fix it.')).toBe('First this.\n\nFix it.')
    expect(appendAsk('First this.\n\nFix it.', 'Fix it.')).toBe('First this.\n\nFix it.')
    leaveAsk({ sessionId: 'a', text: 'Fix it.' })
    expect(takeAsk('b')).toBeNull()
    expect(takeAsk('a')).toEqual({ sessionId: 'a', text: 'Fix it.' })
    expect(takeAsk('a')).toBeNull()
  })
})
