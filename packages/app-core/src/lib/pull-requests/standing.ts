import type {
  PullRequestAction,
  PullRequestCheck,
  PullRequestListItem,
  PullRequestMergeMethod,
  PullRequestSummary,
  PullRequestView,
} from '@openmanager/protocol'
import { ago } from '../../components/pull-requests/pull-request-status'

/**
 * Where a pull request stands: the one thing that decides what happens to it
 * next, said the same way in the chat's column, the list and its own page.
 */

/** bad: something broke; warn: it waits for you; wait: it waits for others. */
export type Tone = 'bad' | 'warn' | 'wait' | 'good' | 'done' | 'idle'

export type Situation =
  | 'unread'
  | 'merged'
  | 'closed'
  | 'conflicts'
  | 'failing'
  | 'changes'
  | 'draft'
  | 'queued'
  | 'auto'
  | 'running'
  | 'behind'
  | 'your_review'
  | 'review'
  | 'blocked'
  /** GitHub has not said yet whether it can merge. */
  | 'checking'
  | 'ready'
  /** Open, with nothing known that says more. */
  | 'open'

export type AnyPullRequest = PullRequestSummary | PullRequestListItem | PullRequestView

const isView = (pr: AnyPullRequest): pr is PullRequestView => 'checkRuns' in pr

/** Checks that failed and that still run; null where only the rollup is known. */
export function checkTotals(pr: AnyPullRequest): {
  failing: number | null
  pending: number | null
} {
  if (isView(pr)) {
    const count = (state: PullRequestCheck['state']) =>
      pr.checkRuns.filter((check) => check.state === state).length
    return { failing: count('failure'), pending: count('pending') }
  }
  if ('checkCounts' in pr) {
    return { failing: pr.checkCounts.failing, pending: pr.checkCounts.pending }
  }
  return {
    failing: pr.checks === 'failing' ? null : 0,
    pending: pr.checks === 'pending' ? null : 0,
  }
}

/** `viewer` is the signed-in GitHub account, so its own reviews can be told apart. */
export function situationOf(pr: AnyPullRequest, viewer: string | null = null): Situation {
  if (pr.state === null) return 'unread'
  if (pr.state === 'merged' || pr.state === 'closed') return pr.state
  const merge = 'merge' in pr ? pr.merge : null
  const { failing, pending } = checkTotals(pr)
  if (merge?.mergeable === 'conflicts') return 'conflicts'
  if (failing !== 0) return 'failing'
  if (pr.reviewDecision === 'changes_requested') return 'changes'
  if (pr.state === 'draft') return 'draft'
  if (merge?.queuePosition) return 'queued'
  if (merge?.autoMerge) return 'auto'
  if (pending !== 0) return 'running'
  if (merge?.state === 'behind') return 'behind'
  if (pr.reviewDecision === 'review_required' || pr.reviewDecision === null) {
    const asked =
      'reviewers' in pr &&
      pr.reviewers.some((item) => item.state === 'requested' && item.login === viewer)
    if (asked) return 'your_review'
    if (pr.reviewDecision === 'review_required') return 'review'
  }
  if (!merge) return 'open'
  if (merge.state === 'blocked') return 'blocked'
  if (merge.state === 'unknown' || merge.mergeable === 'unknown') return 'checking'
  return 'ready'
}

const TONE: Record<Situation, Tone> = {
  unread: 'idle',
  merged: 'idle',
  closed: 'idle',
  conflicts: 'bad',
  failing: 'bad',
  changes: 'bad',
  draft: 'idle',
  queued: 'wait',
  auto: 'wait',
  running: 'wait',
  behind: 'warn',
  your_review: 'warn',
  review: 'wait',
  blocked: 'warn',
  checking: 'wait',
  ready: 'good',
  open: 'idle',
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
/** "a", "a and b", "a, b and c", and past four "a, b, c and 4 more". */
const listed = (names: readonly string[]) => {
  const shown = names.length > 4 ? [...names.slice(0, 3), `${names.length - 3} more`] : names
  return shown.length < 2
    ? (shown[0] ?? '')
    : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`
}

/** Where it stands in two or three words, for a row. */
export function standingOf(
  pr: AnyPullRequest,
  viewer: string | null = null,
): { situation: Situation; text: string; tone: Tone } {
  const situation = situationOf(pr, viewer)
  const problem = 'problem' in pr ? pr.problem : null
  const say = (text: string, tone = TONE[situation]) => ({ situation, text, tone })
  if (problem === 'not_signed_in') return say('GitHub not signed in', 'warn')
  if (problem === 'not_found') return say('Not found on GitHub', 'warn')
  const { failing, pending } = checkTotals(pr)
  switch (situation) {
    case 'unread':
      return say(problem ? 'GitHub can’t be reached' : 'Reading from GitHub')
    case 'merged':
      return say('Merged')
    case 'closed':
      return say('Closed')
    case 'conflicts':
      return say('Conflicts')
    case 'failing':
      return say(failing ? `${plural(failing, 'check')} failed` : 'Checks failed')
    case 'changes':
      return say('Changes requested')
    case 'draft':
      return say('Draft')
    case 'queued':
      return say('In merge queue')
    case 'auto':
      return say('Auto-merge on')
    case 'running':
      return say(pending ? `${plural(pending, 'check')} running` : 'Checks running')
    case 'behind':
      return say('Behind its base')
    case 'your_review':
      return say('Needs your review')
    case 'review':
      return say('Waiting for review')
    case 'blocked':
      return say('Blocked by a rule')
    case 'checking':
      return say('Checking for conflicts')
    case 'ready':
      return say('Ready to merge')
    case 'open':
      if (pr.reviewDecision === 'approved') return say('Approved', 'good')
      return pr.checks === 'passing' ? say('Checks passed', 'good') : say('Open')
  }
}

export const MERGE_WORD: Record<PullRequestMergeMethod, string> = {
  squash: 'Squash and merge',
  merge: 'Merge',
  rebase: 'Rebase and merge',
}

/** Something a button does on GitHub. */
export interface VerdictAct {
  label: string
  action: PullRequestAction
  /** Asked before it is done: what it will do, where it can't be taken back. */
  confirm?: string
  /** The other ways to do the same, offered beside it. */
  others?: { label: string; action: PullRequestAction; confirm: string }[]
}

/** Whether it can merge, if not why, and what to do about it. */
export interface Verdict {
  situation: Situation
  tone: Tone
  title: string
  body?: string
  /** Hands it to the agent: words for its composer, never sent by themselves. */
  ask?: { label: string; text: string }
  acts: VerdictAct[]
}

export function verdictOf(pr: PullRequestView, now: number): Verdict {
  const { viewer, merge } = pr
  const situation = situationOf(pr, viewer.login)
  const base = pr.baseRef ?? 'its base'
  const name = `#${pr.number}`
  const failed = pr.checkRuns.filter((check) => check.state === 'failure')
  const running = pr.checkRuns.filter((check) => check.state === 'pending')
  const open = pr.threads.filter((thread) => thread.path !== null && !thread.resolved)
  const asked = pr.reviewers.filter((item) => item.state === 'requested').map((item) => item.login)
  const headSha = pr.headSha

  const merging = (labels: Record<PullRequestMergeMethod, string>, type: 'merge' | 'auto') => {
    const ways = merge.methods.map((method) => ({
      label: labels[method],
      action: { type: type === 'merge' ? 'merge' : 'auto_merge_on', method, headSha } as const,
      confirm:
        type === 'merge'
          ? `${MERGE_WORD[method]} ${name} into ${base}?`
          : `Merge ${name} into ${base} by itself once everything it waits for passes?`,
    }))
    const [first, ...others] = ways
    return first ? [{ ...first, ...(others.length ? { others } : {}) }] : []
  }
  /** Merge now, or join the queue where the base branch has one. */
  const mergeNow = (label?: string): VerdictAct[] => {
    if (!viewer.canMerge) return []
    if (merge.queue) {
      return [
        {
          label: 'Add to merge queue',
          action: { type: 'queue', headSha },
          confirm: `Add ${name} to the merge queue? GitHub merges it into ${base} when its turn comes.`,
        },
      ]
    }
    return merging(label ? { squash: label, merge: label, rebase: label } : MERGE_WORD, 'merge')
  }
  const allowsMerge = merge.state === 'clean' || merge.state === 'unstable'
  /** For one that something holds up, without a rule that says it must wait. */
  const anyway = (): VerdictAct[] =>
    pr.state !== 'draft' &&
    !merge.queue &&
    (allowsMerge || (merge.state === 'blocked' && viewer.canMergeAsAdmin))
      ? mergeNow('Merge anyway')
      : []
  const later = (): VerdictAct[] =>
    viewer.canAutoMerge && !merge.queue
      ? merging(
          { squash: 'Merge when ready', merge: 'Merge when ready', rebase: 'Merge when ready' },
          'auto',
        ).map(({ label, action, confirm }) => ({ label, action, confirm }))
      : []
  const ready: VerdictAct[] = viewer.canUpdate
    ? [{ label: 'Mark ready for review', action: { type: 'ready' } }]
    : []
  const leaveQueue: VerdictAct[] = viewer.canMerge
    ? [{ label: 'Leave queue', action: { type: 'dequeue' } }]
    : []
  const autoOff = (label: string): VerdictAct[] =>
    viewer.canMerge ? [{ label, action: { type: 'auto_merge_off' } }] : []
  /** What it is besides broken, which the trouble named first must not hide. */
  const besides = (): VerdictAct[] =>
    pr.state === 'draft'
      ? ready
      : merge.queuePosition
        ? leaveQueue
        : merge.autoMerge
          ? autoOff('Turn off auto-merge')
          : []
  const say = (rest: Omit<Verdict, 'situation' | 'tone' | 'acts'> & { acts?: VerdictAct[] }) => ({
    situation,
    tone: situation === 'merged' ? ('done' as const) : TONE[situation],
    acts: [],
    ...rest,
  })

  switch (situation) {
    case 'merged':
      return say({
        title: `Merged into ${base}`,
        body: [pr.mergedBy ? `By ${pr.mergedBy}` : null, ago(pr.mergedAt, now) || null]
          .filter(Boolean)
          .join(', '),
        acts: viewer.canDeleteBranch
          ? [
              {
                label: 'Delete branch',
                action: { type: 'delete_branch' },
                confirm: `Delete ${pr.headRef} on GitHub?`,
              },
            ]
          : [],
      })
    case 'closed':
      return say({
        title: 'Closed without merging',
        body: ago(pr.closedAt, now),
        acts: viewer.canReopen ? [{ label: 'Reopen', action: { type: 'reopen' } }] : [],
      })
    case 'conflicts':
      return say({
        title: `Conflicts with ${base}`,
        body: `${base} changed the same lines. They have to be put together before it can merge.`,
        ask: {
          label: 'Resolve with agent',
          text: `${name} conflicts with ${base}. Merge ${base} into ${pr.headRef ?? 'its branch'}, resolve the conflicts and push.`,
        },
        acts: besides(),
      })
    case 'failing': {
      const again = failed.some((check) => check.rerunnable)
      return say({
        title: `${plural(failed.length, 'check')} failed`,
        body: `${listed(failed.map((check) => check.name))}.`,
        ask: {
          label: 'Fix with agent',
          text: [
            `${plural(failed.length, 'check')} failed on ${name}:`,
            ...failed
              .slice(0, 10)
              .map((check) => `- ${check.name}${check.reason ? `: ${check.reason}` : ''}`),
            'Find the cause, fix it and push.',
          ].join('\n'),
        },
        acts: [
          ...(again
            ? [{ label: 'Run again', action: { type: 'rerun', checks: 'failed' } } as const]
            : []),
          ...besides(),
          ...anyway(),
        ],
      })
    }
    case 'changes': {
      const by = pr.reviewers
        .filter((item) => item.state === 'changes_requested')
        .map((item) => item.login)
      return say({
        title: 'Changes requested',
        body: [
          by.length ? `${listed(by)} asked for changes.` : null,
          open.length ? `${plural(open.length, 'comment')} still open.` : null,
        ]
          .filter(Boolean)
          .join(' '),
        ask: {
          label: 'Address with agent',
          text: `Go through the review comments on ${name}${open.length ? ` (${open.length} open)` : ''}. Fix what is right, tell me where you disagree, and push.`,
        },
        acts: [...besides(), ...anyway()],
      })
    }
    case 'draft':
      return say({
        title: 'Still a draft',
        ...(pr.stackedOn
          ? { body: `It builds on #${pr.stackedOn.number}, which merges first.` }
          : {}),
        acts: ready,
      })
    case 'queued':
      return say({
        title: `Number ${merge.queuePosition} in the merge queue`,
        body: 'GitHub merges it when its turn comes.',
        acts: leaveQueue,
      })
    case 'auto':
      return say({
        title: 'Merges by itself when ready',
        body: running.length
          ? `Waiting for ${listed(running.map((check) => check.name))}.`
          : asked.length
            ? `Waiting for ${listed(asked)} to review.`
            : 'GitHub merges it once everything it waits for passes.',
        acts: autoOff('Turn off'),
      })
    case 'running': {
      const passed = pr.checkRuns.filter((check) => check.state === 'success').length
      const waiting = later()
      return say({
        title: `${plural(running.length, 'check')} running`,
        body: `${passed} passed so far.`,
        acts: waiting.length ? waiting : anyway(),
      })
    }
    case 'behind':
      return say({
        title: merge.behindBy
          ? `${plural(merge.behindBy, 'commit')} behind ${base}`
          : `Behind ${base}`,
        body: 'It has to be up to date before it can merge.',
        acts: viewer.canUpdateBranch
          ? [{ label: 'Update branch', action: { type: 'update_branch', headSha } }]
          : [],
      })
    case 'your_review':
      return say({
        title: 'Needs your review',
        body: `${pr.author?.login ?? 'Its author'} asked you.`,
        ask: {
          label: 'Review with agent',
          text: `Review ${name} in ${pr.repository}. Tell me what it changes, what could break, and whether to approve it.`,
        },
        acts: [
          {
            label: 'Approve',
            action: { type: 'approve', headSha },
            confirm: `Approve ${name} as ${viewer.login}?`,
          },
        ],
      })
    case 'review': {
      const waiting = later()
      return say({
        title: 'Waiting for review',
        body: asked.length
          ? `${listed(asked)} ${asked.length === 1 ? 'was' : 'were'} asked.`
          : `${base} needs an approval, and nobody has been asked.`,
        acts: waiting.length ? waiting : anyway(),
      })
    }
    case 'blocked': {
      const waiting = later()
      return say({
        title: `${base}’s rules aren’t met yet`,
        body: open.length
          ? `${plural(open.length, 'comment')} still open, which may be what holds it.`
          : 'GitHub doesn’t say which one. Its page there does.',
        acts: waiting.length ? waiting : anyway(),
      })
    }
    case 'checking':
      return say({
        title: 'Checking for conflicts',
        body: `GitHub is working out whether it merges cleanly into ${base}.`,
      })
    default:
      return say({
        title: 'Ready to merge',
        ...(!viewer.canMerge
          ? { body: `${viewer.login} can’t merge in this repository.` }
          : pr.checkRunsTotal === 0
            ? { body: 'This repository runs no checks.' }
            : {}),
        acts: mergeNow(),
      })
  }
}
